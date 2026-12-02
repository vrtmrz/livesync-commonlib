import type PouchDB from "pouchdb-core";
import { arrayToChunkedArray } from "octagonal-wheels/collection";
import { normaliseAcceptUnencryptedContent } from "@lib/common/models/setting.encryption.ts";
import {
    DEFAULT_SETTINGS,
    EntryTypes,
    IDPrefixes,
    type DocumentID,
    type EntryDoc,
    type EntryLeaf,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import type { HashManager } from "@lib/managers/HashManager/HashManager.ts";
import { matchesRevisionIdentity, parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import type { GcDeletion } from "./gcGeneration.ts";

type RemoteChunks = Pick<PouchDB.Database<EntryDoc>, "allDocs" | "bulkDocs" | "bulkGet">;
type ChunkVerifier = (id: DocumentID, data: string) => Promise<boolean>;
type ChunkRepairSources = {
    readLocalChunk: (id: DocumentID) => Promise<EntryLeaf | false | undefined>;
    verifyChunk: ChunkVerifier;
    requestRepair?: (deletion: GcDeletion) => Promise<void>;
    checkActive?: () => void;
};

type ConfirmedDeletion = { id: DocumentID; rev: string };
type CurrentChunk = { kind: "live"; data: string } | { kind: "deleted" };
export type GcCurrentChunk = CurrentChunk;
type ConflictedChunk = { id: DocumentID; data: string; revisions: Set<string> };

const CHUNK_READ_BATCH_SIZE = 100;
const CHUNK_WRITE_BATCH_BYTES = DEFAULT_SETTINGS.sendChunksBulkMaxSize * 1024 * 1024;

export function createGcChunkVerifier(settings: RemoteDBSettings, hashManager: HashManager): ChunkVerifier {
    return async (id, data) => {
        if (id.startsWith(IDPrefixes.EncryptedChunk)) {
            // RemoteService treats the legacy "false" passphrase sentinel as unencrypted transport.
            if (!settings.encrypt || settings.passphrase === "false") {
                return false;
            }
            await hashManager.initialise();
            if (id === `${IDPrefixes.EncryptedChunk}${await hashManager.computeHashWithEncryption(data)}`) {
                return true;
            }
            // Existing encrypted Chunks can retain the configured legacy hash after independent ID derivation is enabled.
            return (
                hashManager.usesIndependentIdKey() &&
                id === `${IDPrefixes.EncryptedChunk}${await hashManager.manager.computeHashWithEncryption(data)}`
            );
        }
        if (
            !id.startsWith(IDPrefixes.Chunk) ||
            (settings.encrypt && !normaliseAcceptUnencryptedContent(settings.acceptUnencryptedContent))
        ) {
            return false;
        }
        await hashManager.initialise();
        return id === `${IDPrefixes.Chunk}${await hashManager.computeHashWithoutEncryption(data)}`;
    };
}

function isLiveChunk(doc: EntryDoc | false | null | undefined, id: DocumentID): doc is EntryLeaf {
    return (
        !!doc &&
        doc._id === id &&
        doc.type === EntryTypes.CHUNK &&
        typeof doc.data === "string" &&
        (doc._deleted === undefined || doc._deleted === false) &&
        (doc.isCorrupted === undefined || doc.isCorrupted === false)
    );
}

function hasNoLiveConflicts(conflicts: unknown): boolean {
    return conflicts === undefined || (Array.isArray(conflicts) && conflicts.length === 0);
}

async function readIdenticalLiveSiblings(
    remote: RemoteChunks,
    conflicted: ReadonlyMap<string, ConflictedChunk>,
    checkActive: ChunkRepairSources["checkActive"]
): Promise<ConflictedChunk[]> {
    const docs = [...conflicted.values()].flatMap(({ id, revisions }) => [...revisions].map((rev) => ({ id, rev })));
    checkActive?.();
    const { results } = await remote.bulkGet({ docs });
    checkActive?.();

    const valid = new Set(conflicted.keys());
    for (const result of results) {
        const chunk = conflicted.get(result.id);
        if (!chunk) {
            return [];
        }
        if (result.docs.length === 0) {
            valid.delete(result.id);
        }
        for (const row of result.docs) {
            if (
                !("ok" in row) ||
                !isLiveChunk(row.ok, chunk.id) ||
                !row.ok._rev ||
                !chunk.revisions.delete(row.ok._rev) ||
                row.ok.data !== chunk.data
            ) {
                valid.delete(result.id);
                break;
            }
        }
    }
    return [...conflicted.values()].filter(({ id, revisions }) => valid.has(id) && revisions.size === 0);
}

async function readCurrentChunks(
    remote: RemoteChunks,
    deletions: readonly ConfirmedDeletion[],
    { verifyChunk, checkActive }: Pick<ChunkRepairSources, "verifyChunk" | "checkActive">
): Promise<Map<DocumentID, CurrentChunk>> {
    checkActive?.();
    const { rows } = await remote.allDocs({
        keys: deletions.map(({ id }) => id),
        include_docs: true,
        conflicts: true,
    });
    checkActive?.();
    if (rows.length !== deletions.length) {
        return new Map();
    }
    const current = new Map<DocumentID, CurrentChunk>();
    const conflicted = new Map<string, ConflictedChunk>();
    await Promise.all(
        deletions.map(async ({ id, rev }, index) => {
            const row = rows[index];
            if (!row || row.key !== id || "error" in row || row.id !== id || !parseRevisionIdentifier(row.value?.rev)) {
                return;
            }
            if (row.value.deleted === true && row.value.rev === rev && row.doc == null) {
                current.set(id, { kind: "deleted" });
                return;
            }
            if (
                (row.value.deleted === undefined || row.value.deleted === false) &&
                row.value.rev !== rev &&
                matchesRevisionIdentity(row.doc, { id, rev: row.value.rev }) &&
                isLiveChunk(row.doc, id) &&
                (await verifyChunk(id, row.doc.data))
            ) {
                const { _conflicts, data } = row.doc;
                if (hasNoLiveConflicts(_conflicts)) {
                    current.set(id, { kind: "live", data });
                } else if (Array.isArray(_conflicts)) {
                    const revisions = new Set(_conflicts);
                    if (
                        revisions.size === _conflicts.length &&
                        !revisions.has(row.value.rev) &&
                        !revisions.has(rev) &&
                        _conflicts.every(parseRevisionIdentifier)
                    ) {
                        conflicted.set(id, { id, data, revisions });
                    }
                }
            }
        })
    );
    // An ordinary push can add a live sibling after a GC repair. Both bodies must agree.
    if (conflicted.size > 0) {
        for (const { id, data } of await readIdenticalLiveSiblings(remote, conflicted, checkActive)) {
            current.set(id, { kind: "live", data });
        }
    }
    checkActive?.();
    return current;
}

/** Read a bounded set of current Chunks, retrying rows whose initial result is unclear. */
export async function readCurrentGcChunks(
    remote: RemoteChunks,
    deletions: readonly GcDeletion[],
    sources: Pick<ChunkRepairSources, "verifyChunk" | "checkActive">
): Promise<Map<DocumentID, GcCurrentChunk>> {
    const confirmed = deletions.map(({ id, rev }) => ({ id: id as DocumentID, rev }));
    const current = await readCurrentChunks(remote, confirmed, sources);
    const unclear = confirmed.filter(({ id }) => !current.has(id));
    if (unclear.length > 0) {
        const reread = await readCurrentChunks(remote, unclear, sources);
        for (const { id } of unclear) {
            const state = reread.get(id);
            if (state === undefined) {
                throw new Error(`Could not verify current remote Chunk ${id}`);
            }
            current.set(id, state);
        }
    }
    return current;
}

function* chunkWriteBatches(chunks: EntryLeaf[]): Generator<EntryLeaf[]> {
    const encoder = new TextEncoder();
    let batch: EntryLeaf[] = [];
    let bytes = 0;
    for (const chunk of chunks) {
        const size = encoder.encode(JSON.stringify(chunk)).byteLength;
        if (batch.length > 0 && bytes + size > CHUNK_WRITE_BATCH_BYTES) {
            yield batch;
            batch = [];
            bytes = 0;
        }
        batch.push(chunk);
        bytes += size;
    }
    if (batch.length > 0) {
        yield batch;
    }
}

async function restoreChunks(
    remote: RemoteChunks,
    deletions: readonly ConfirmedDeletion[],
    sources: ChunkRepairSources
): Promise<void> {
    const docs: EntryLeaf[] = [];
    let pending: DocumentID | undefined;
    const deletionById = new Map(deletions.map((deletion) => [deletion.id, deletion]));
    for (const deletion of deletions) {
        const { id } = deletion;
        sources.checkActive?.();
        const chunk = await sources.readLocalChunk(id);
        sources.checkActive?.();
        if (
            !isLiveChunk(chunk, id) ||
            !hasNoLiveConflicts(chunk._conflicts) ||
            !(await sources.verifyChunk(id, chunk.data))
        ) {
            if (!sources.requestRepair) {
                throw new Error(`Could not verify local bytes for Chunk ${id}`);
            }
            await sources.requestRepair(deletion);
            pending ??= id;
            continue;
        }
        // The CouchDB new-edit path recreates the deleted document without a supplied revision.
        // Copy only the decoded Chunk fields so the configured remote transform encodes the new edit.
        docs.push({ _id: id, type: EntryTypes.CHUNK, data: chunk.data });
    }
    for (const batch of chunkWriteBatches(docs)) {
        sources.checkActive?.();
        const readback = batch.map((doc) => deletionById.get(doc._id)!);
        const originalBytes = new Map(batch.map((doc) => [doc._id, doc.data]));
        let writeError: unknown;
        try {
            await remote.bulkDocs(batch, { new_edits: true });
        } catch (error) {
            writeError = error;
        }
        // Either our write or a concurrent peer can make the Chunk live, including after a lost response.
        const current = await readCurrentChunks(remote, readback, sources);
        for (const { _id: id } of batch) {
            const state = current.get(id);
            if (state?.kind !== "live" || state.data !== originalBytes.get(id)) {
                throw writeError ?? new Error(`Could not verify restored Chunk ${id}`);
            }
        }
    }
    if (pending) {
        throw new Error(`Waiting for the collector to restore Chunk ${pending}`);
    }
}

/**
 * Requires a current verified live winner for every confirmed deletion referenced by the outgoing Metadata.
 * The remote database must apply the Vault's compression and encryption transforms.
 */
export async function reconcileGcChunks(
    remote: RemoteChunks,
    deletionRevs: ReadonlyMap<string, string>,
    referencedChunkIds: Iterable<string>,
    sources: ChunkRepairSources
): Promise<void> {
    const needed: ConfirmedDeletion[] = [];
    for (const id of new Set(referencedChunkIds)) {
        const rev = deletionRevs.get(id);
        if (rev === undefined) {
            continue;
        }
        if (
            !id.startsWith(IDPrefixes.Chunk) ||
            id.length === IDPrefixes.Chunk.length ||
            !parseRevisionIdentifier(rev)
        ) {
            throw new Error(`Invalid confirmed deletion for Chunk ${id}`);
        }
        needed.push({ id: id as DocumentID, rev });
    }
    for (const batch of arrayToChunkedArray(needed, CHUNK_READ_BATCH_SIZE)) {
        const current = await readCurrentGcChunks(remote, batch, sources);
        await restoreChunks(
            remote,
            batch.filter(({ id }) => current.get(id)?.kind === "deleted"),
            sources
        );
    }
}
