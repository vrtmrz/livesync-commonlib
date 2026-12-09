import type { DocumentID } from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { isFileMetadata, readMetadataChunkIds, type MetadataRevisionFields } from "@lib/common/utils.doc.ts";
import { isDeletedEntry } from "@lib/common/utils.doc.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import {
    readGCMetadataRows,
    type GCRetainedRefContribution,
    type GCRetainedRefRequest,
} from "@lib/replication/GC/retainedRefs.ts";
import { readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { documentReadBatches, readBatchedDocumentRows } from "@lib/pouchdb/batchedReads.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";

type Leaf = PouchDB.Core.ExistingDocument<MetadataRevisionFields> & {
    _revisions?: { start: number; ids: string[] };
};

async function readDocumentLeaves(database: PouchDB.Database, id: string): Promise<Leaf[]> {
    try {
        const result = await database.get<MetadataRevisionFields>(id, { open_revs: "all", revs: true });
        const leaves: Leaf[] = [];
        for (const row of result) {
            if (!("ok" in row)) {
                throw new GCStateError("Could not read a Metadata leaf during Coordinated GC.");
            }
            leaves.push(row.ok);
        }
        return leaves;
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return [];
        }
        throw error;
    }
}

function ancestry(leaf: Leaf): string[] {
    const revisions = leaf._revisions;
    if (!Number.isSafeInteger(revisions?.start) || !Array.isArray(revisions?.ids)) {
        return [leaf._rev];
    }
    const path = revisions.ids.slice(0, revisions.start).map((hash, index) => `${revisions.start - index}-${hash}`);
    return path[0] === leaf._rev ? path : [leaf._rev];
}

async function readMergeBaseChildren(local: PouchDB.Database, remote: PouchDB.Database, id: string, rev: string) {
    for (const database of [local, remote]) {
        try {
            const base = await database.get<MetadataRevisionFields>(id, { rev });
            const children = readMetadataChunkIds({ ...base, deleted: false });
            if (children) {
                return children;
            }
        } catch {
            // Compaction or a read failure can leave this common parent available on only one side.
        }
    }
    return [];
}

function addMetadataChunkIds(document: MetadataRevisionFields, chunks: Set<DocumentID>): void {
    if (!isFileMetadata(document) || isDeletedEntry(document)) {
        return;
    }
    const children = readMetadataChunkIds(document);
    if (!children) {
        throw new GCStateError("Invalid Metadata children during Coordinated GC.");
    }
    for (const child of children) {
        chunks.add(child);
    }
}

function extendHistory(head: string, parents: ReadonlyMap<string, string | undefined>): string[] {
    const path = [head];
    for (let next = parents.get(head); next; next = parents.get(next)) {
        path.push(next);
    }
    return path;
}

/** Select the nearest common revisions recorded for divergent leaves. */
function selectMergeBases(histories: readonly string[][]): Set<string> {
    const parents = new Map<string, string | undefined>();
    for (const history of histories) {
        for (let i = 1; i < history.length; i++) {
            const child = history[i - 1];
            const parent = history[i];
            const previous = parents.get(child);
            parents.set(child, !parents.has(child) || previous === parent ? parent : undefined);
        }
    }
    const paths = [...new Set(histories.map(([head]) => head))].map((head) => extendHistory(head, parents));
    const bases = new Set<string>();
    for (const [index, path] of paths.entries()) {
        for (const other of paths.slice(index + 1)) {
            const base = path.find((rev) => other.includes(rev));
            if (base && base !== path[0] && base !== other[0]) {
                bases.add(base);
            }
        }
    }
    return bases;
}

type LeafRevisions = readonly { rev: string }[];
type Winner = Leaf & PouchDB.Core.AllDocsMeta;
type UnsentLocalGCRefs = GCRetainedRefContribution & { chunkIds: readonly DocumentID[] };
const CHANGES_PAGE_SIZE = 100;

/** Read a bounded changes feed, retaining only IDs and revision lists that can belong to Metadata. */
async function readChangedLeafRevisions(local: PouchDB.Database, since: string | number) {
    const candidates = new Map<string, LeafRevisions>();
    let cursor = since;
    let hasMore = true;
    while (hasMore) {
        const page = await local.changes({ since: cursor, style: "all_docs", limit: CHANGES_PAGE_SIZE });
        for (const { id, changes } of page.results) {
            if (!isChunk(id)) {
                candidates.set(id, changes);
            }
        }
        hasMore = page.results.length >= CHANGES_PAGE_SIZE;
        if (hasMore && String(page.last_seq) === String(cursor)) {
            throw new GCStateError("Could not advance the Coordinated GC protection scan.");
        }
        cursor = page.last_seq;
    }
    return candidates;
}

/** Enumerate unsent documents and conflicts that still need their leaf bodies checked. */
async function readProtectionCandidates(
    local: PouchDB.Database,
    since: string | number,
    remoteConflictIds: ReadonlySet<string>
): Promise<Map<string, LeafRevisions>> {
    const candidates = await readChangedLeafRevisions(local, since);
    const rows = await readGCMetadataRows(local);
    for (const { id, doc } of rows) {
        if (doc?._conflicts?.length && !candidates.has(id)) {
            candidates.set(id, [{ rev: doc._rev }, ...doc._conflicts.map((rev) => ({ rev }))]);
        }
    }
    for (const id of remoteConflictIds) {
        if (!candidates.has(id)) {
            candidates.set(id, []);
        }
    }
    return candidates;
}

/** Protect current leaves first, then retain any readable parents for automatic merges. */
async function collectCandidateChunkIds(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    id: string,
    revisions: LeafRevisions,
    remoteConflict: boolean,
    chunks: Set<DocumentID>
) {
    const localLeaves = await readDocumentLeaves(local, id);
    const current = new Set(localLeaves.map((leaf) => leaf._rev));
    if (revisions.some(({ rev }) => !current.has(rev))) {
        throw new GCStateError("Metadata leaves changed during the Coordinated GC protection scan.");
    }
    if (!remoteConflict && !localLeaves.some(isFileMetadata)) {
        return;
    }
    const currentLeaves = [...localLeaves, ...(await readDocumentLeaves(remote, id))];
    for (const leaf of currentLeaves) {
        addMetadataChunkIds(leaf, chunks);
    }
    for (const rev of selectMergeBases(currentLeaves.map(ancestry))) {
        for (const child of await readMergeBaseChildren(local, remote, id, rev)) {
            chunks.add(child);
        }
    }
}

function isLiveUncontestedWinner(winner: Winner | undefined): winner is Winner {
    return winner !== undefined && !isDeletedEntry(winner) && !winner._conflicts?.length;
}

/** Use the winner alone only when it covers every changed leaf. */
function coversChangedLeaves(winner: Winner | undefined, revisions: LeafRevisions): winner is Winner {
    return isLiveUncontestedWinner(winner) && revisions.length === 1 && revisions[0].rev === winner._rev;
}

/** Protect a verified shared leaf or skip an uncontested document that cannot reference Chunks. */
function collectWinnerChunkIds(
    localWinner: Winner | undefined,
    remoteWinner: Winner | undefined,
    revisions: LeafRevisions,
    remoteConflict: boolean,
    chunks: Set<DocumentID>
): boolean {
    if (!coversChangedLeaves(localWinner, revisions)) {
        return false;
    }
    if (!remoteConflict && !isFileMetadata(localWinner)) {
        return true;
    }
    if (!isLiveUncontestedWinner(remoteWinner) || localWinner._rev !== remoteWinner._rev) {
        return false;
    }
    addMetadataChunkIds(localWinner, chunks);
    addMetadataChunkIds(remoteWinner, chunks);
    return true;
}

async function readCandidateWinners(database: PouchDB.Database, ids: readonly string[]): Promise<Map<string, Winner>> {
    const rows = await readBatchedDocumentRows<MetadataRevisionFields>(database, ids, { conflicts: true });
    const winners = new Map<string, Winner>();
    for (const row of rows) {
        if (!("error" in row) && !row.value.deleted && row.doc) {
            winners.set(row.id, row.doc);
        }
    }
    return winners;
}

async function protectCandidateBatches(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    candidates: ReadonlyMap<string, LeafRevisions>,
    remoteConflictIds: ReadonlySet<string>,
    chunks: Set<DocumentID>
) {
    for (const batch of documentReadBatches([...candidates])) {
        const ids = batch.map(([id]) => id);
        const [localWinners, remoteWinners] = await Promise.all([
            readCandidateWinners(local, ids),
            readCandidateWinners(remote, ids),
        ]);
        for (const [id, revisions] of batch) {
            const localWinner = localWinners.get(id);
            const remoteWinner = remoteWinners.get(id);
            const remoteConflict = remoteConflictIds.has(id);
            if (!collectWinnerChunkIds(localWinner, remoteWinner, revisions, remoteConflict, chunks)) {
                await collectCandidateChunkIds(local, remote, id, revisions, remoteConflict, chunks);
            }
        }
    }
}

/** Current leaves are required; readable common parents are retained on a best-effort basis. */
export async function collectUnsentGCChunkRefs(request: GCRetainedRefRequest): Promise<UnsentLocalGCRefs> {
    const { local, remote, remoteId } = request;
    const position = await readLocalGCPosition(local);
    if (position && (position.remoteId !== remoteId || position.databaseId !== (await physicalDatabaseId(local)))) {
        throw new GCStateError("The Coordinated GC protection scan belongs to another database.");
    }
    const chunks = new Set<DocumentID>();
    const remoteConflictIds = new Set(request.remoteConflictIds);
    const candidates = await readProtectionCandidates(local, position?.lastConfirmedPushSeq ?? 0, remoteConflictIds);
    await protectCandidateBatches(local, remote, candidates, remoteConflictIds, chunks);
    return { source: "unsent-local", requirement: "required", coverage: "complete", chunkIds: [...chunks] };
}

/** Register unsent Metadata and readable merge bases as GC retention roots. */
export function useGCUnsentChunkRefs(contributors: ReturnType<typeof createGCRetainedRefContributors>): void {
    contributors.collectGCRetainedRefs.addHandler(collectUnsentGCChunkRefs);
}
