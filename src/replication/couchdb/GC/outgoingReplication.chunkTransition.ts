import { isReadableChunkForId } from "@lib/common/typeUtils.chunk.ts";
import type PouchDB from "pouchdb-core";
import { EntryTypes, IDPrefixes, type DocumentID, type EntryDoc, type EntryLeaf } from "@lib/common/types.ts";
import {
    matchesRevisionIdentity,
    parseRevisionIdentifier,
    readRevisionAncestry,
} from "@lib/pouchdb/revisionIdentity.ts";
import { getUnencryptedContentRejection } from "../../UnencryptedContentRejectedError.ts";
import { readCurrentGcChunks, reconcileGcChunks } from "./chunkRepair.ts";
import type { GcDeletion } from "./generation.ts";

type Db = PouchDB.Database<EntryDoc>;
type ReadLocal = <T>(operation: (pouch: Db) => Promise<T>) => Promise<T>;
type ExactRevision = { id: string; rev: string };
type ChunkRevision = EntryDoc & PouchDB.Core.GetMeta;
type LiveChunkRevision = EntryLeaf & PouchDB.Core.GetMeta;
type RevisionBody = { doc: ChunkRevision; ancestry: readonly string[] };
type ChunkSources = Parameters<typeof readCurrentGcChunks>[2] & { checkActive(): void };
type DeletionImport = GcDeletion & { local?: LiveChunkRevision };
type ImportRequest = DeletionImport | { id: string; data: string };

const CHUNK_BATCH_SIZE = 100;

function requireChunkState(condition: unknown, id: string): asserts condition {
    if (!condition) {
        throw new Error(`Could not verify Chunk ${id} for CouchDB garbage collection catch-up.`);
    }
}

async function readChunkRevisions(
    db: Pick<Db, "bulkGet">,
    requests: ExactRevision[],
    readEncryptedRevision?: (request: ExactRevision) => Promise<ChunkRevision>
) {
    const bodies = new Map<string, RevisionBody>();
    if (requests.length === 0) {
        return bodies;
    }
    const pending = new Map(requests.map(({ id, rev }) => [id, rev]));
    const { results } = await db.bulkGet({ docs: requests, revs: true });
    for (const { id, docs } of results) {
        const [row] = docs;
        const requestedRev = pending.get(id);
        requireChunkState(requestedRev && docs.length === 1 && row, id);
        let doc: ChunkRevision;
        if ("ok" in row) {
            doc = row.ok;
        } else {
            const rejection = "error" in row ? getUnencryptedContentRejection(row.error) : undefined;
            const missing = "missing" in row && row.missing === requestedRev;
            requireChunkState(
                readEncryptedRevision &&
                    id.startsWith(IDPrefixes.EncryptedChunk) &&
                    (missing || (rejection?.documentId === id && rejection.contentKind === "chunk")),
                id
            );
            doc = await readEncryptedRevision({ id, rev: requestedRev });
        }
        const rev = parseRevisionIdentifier(doc._rev);
        const ancestry = rev && readRevisionAncestry(doc._revisions, rev);
        requireChunkState(matchesRevisionIdentity(doc, { id, rev: requestedRev }) && ancestry, id);
        bodies.set(id, { doc, ancestry });
        pending.delete(id);
    }
    requireChunkState(pending.size === 0, requests.find(({ id }) => pending.has(id))?.id ?? "");
    return bodies;
}

/** Reconcile each result ID to a live body or a tombstone from which a later local save makes a new revision. */
export async function settleGcChunkRevisions(
    local: Db,
    readLocal: ReadLocal,
    remote: Db,
    deletions: readonly GcDeletion[],
    requiredIds: ReadonlySet<string>,
    sources: ChunkSources
): Promise<void> {
    for (let offset = 0; offset < deletions.length; offset += CHUNK_BATCH_SIZE) {
        const batch = deletions.slice(offset, offset + CHUNK_BATCH_SIZE);
        const current = await readCurrentGcChunks(remote, batch, sources);
        sources.checkActive();
        const keys = batch.map(({ id }) => id);
        const { rows } = await readLocal((pouch) => pouch.allDocs({ keys, include_docs: true, conflicts: true }));
        sources.checkActive();
        const imports: ImportRequest[] = [];
        const conflicted: (GcDeletion & { data: string })[] = [];
        for (const [index, { id, rev }] of batch.entries()) {
            const state = current.get(id as DocumentID);
            const row = rows[index];
            requireChunkState(state && row?.key === id, id);
            const localRev = "error" in row ? undefined : row.value.rev;
            const doc = "error" in row ? undefined : row.doc;
            const liveBody = "error" in row || row.value.deleted === true ? undefined : doc;
            requireChunkState(
                "error" in row
                    ? row.error === "not_found"
                    : row.id === id &&
                          parseRevisionIdentifier(localRev) &&
                          (row.value.deleted === true
                              ? doc == null
                              : matchesRevisionIdentity(liveBody, { id, rev: row.value.rev })),
                id
            );
            let live: LiveChunkRevision | undefined;
            if (liveBody) {
                requireChunkState(
                    isReadableChunkForId(liveBody, id) &&
                        (liveBody._conflicts === undefined || Array.isArray(liveBody._conflicts)),
                    id
                );
                live = liveBody;
                if (live._conflicts?.length) {
                    conflicted.push({ id, rev, data: live.data });
                }
            }
            if (state.kind === "live") {
                if (live) {
                    requireChunkState(live.data === state.data, id);
                } else {
                    imports.push({ id, data: state.data });
                }
                continue;
            }
            requireChunkState(!requiredIds.has(id), id);
            if (live) {
                requireChunkState(await sources.verifyChunk(id as DocumentID, live.data), id);
            }
            imports.push({ id, rev, local: live });
        }
        if (conflicted.length > 0) {
            const verified = await readLocal((pouch) => readCurrentGcChunks(pouch, conflicted, sources));
            for (const { id, data } of conflicted) {
                const state = verified.get(id as DocumentID);
                requireChunkState(state?.kind === "live" && state.data === data, id);
            }
        }
        if (imports.length > 0) {
            await settleChunkImports(local, readLocal, remote, imports, sources);
        }
    }
}

async function readImportSources(remote: Db, imports: ImportRequest[], checkActive: () => void) {
    const liveIds = imports.flatMap((request) => ("rev" in request ? [] : [request.id]));
    const liveRevs = new Map<string, string>();
    if (liveIds.length > 0) {
        checkActive();
        const { rows } = await remote.allDocs({ keys: liveIds });
        checkActive();
        for (const [index, id] of liveIds.entries()) {
            const row = rows[index];
            requireChunkState(
                row?.key === id &&
                    "id" in row &&
                    row.id === id &&
                    row.value.deleted !== true &&
                    parseRevisionIdentifier(row.value.rev),
                id
            );
            liveRevs.set(id, row.value.rev);
        }
    }
    checkActive();
    const bodies = await readChunkRevisions(
        remote,
        imports.map((request) => ({ id: request.id, rev: "rev" in request ? request.rev : liveRevs.get(request.id)! })),
        async ({ id, rev }) => {
            // PouchDB's bulk shim can apply the outgoing transform twice. An exact get on the
            // same connection still enforces its decryption and plaintext policy.
            checkActive();
            const doc = await remote.get(id, { rev, revs: true });
            checkActive();
            return doc;
        }
    );
    checkActive();
    return bodies;
}

function isAncestor(priorRev: string, tombstone: RevisionBody): boolean {
    const previous = parseRevisionIdentifier(priorRev)!;
    const { generation } = parseRevisionIdentifier(tombstone.doc._rev)!;
    return previous.generation < generation && tombstone.ancestry[generation - previous.generation] === previous.hash;
}

async function restoreDivergentChunks(remote: Db, divergent: Map<string, DeletionImport>, sources: ChunkSources) {
    const deletions = [...divergent.values()];
    if (deletions.length === 0) {
        return;
    }
    const deletionRevs = new Map(deletions.map(({ id, rev }) => [id, rev]));
    await reconcileGcChunks(remote, deletionRevs, divergent.keys(), {
        ...sources,
        readLocalChunk: async (id) => {
            const verified = divergent.get(id)?.local;
            return verified && { _id: id, type: EntryTypes.CHUNK, data: verified.data };
        },
    });
    const current = await readCurrentGcChunks(remote, deletions, sources);
    for (const { id, local } of deletions) {
        const state = current.get(id as DocumentID);
        requireChunkState(state?.kind === "live" && state.data === local?.data, id);
    }
}

async function settleChunkImports(
    local: Db,
    readLocal: ReadLocal,
    remote: Db,
    imports: ImportRequest[],
    sources: ChunkSources
) {
    const bodies = await readImportSources(remote, imports, sources.checkActive);
    const ready: ImportRequest[] = [];
    const divergent = new Map<string, DeletionImport>();
    for (const request of imports) {
        const { id } = request;
        const body = bodies.get(id)!;
        if ("rev" in request) {
            requireChunkState(body.doc._deleted === true && body.ancestry.length > 1, id);
            const live = request.local;
            if (live && (live._conflicts?.length || !isAncestor(live._rev, body))) {
                divergent.set(id, request);
                continue;
            }
        } else {
            requireChunkState(isReadableChunkForId(body.doc, id) && body.doc.data === request.data, id);
        }
        ready.push(request);
    }
    await restoreDivergentChunks(remote, divergent, sources);
    if (ready.length > 0) {
        await importChunkRevisions(local, readLocal, ready, bodies, sources.checkActive);
    }
}

async function importChunkRevisions(
    local: Db,
    readLocal: ReadLocal,
    imports: ImportRequest[],
    bodies: ReadonlyMap<string, RevisionBody>,
    checkActive: () => void
): Promise<void> {
    const docs = imports.map(({ id }) => bodies.get(id)!.doc);
    checkActive();
    const responses = await local.bulkDocs(docs, { new_edits: false });
    checkActive();
    const requestedRevs = new Map(docs.map(({ _id, _rev }) => [String(_id), _rev]));
    const accepted = new Set<string>();
    for (const response of responses) {
        requireChunkState(
            "ok" in response &&
                response.ok &&
                !accepted.has(response.id) &&
                requestedRevs.has(response.id) &&
                requestedRevs.get(response.id) === response.rev,
            response.id ?? ""
        );
        accepted.add(response.id);
    }

    // PouchDB may return an empty successful new_edits:false response. Verify the stored trees and winners.
    const requests = imports.map(({ id }) => ({ id, rev: bodies.get(id)!.doc._rev }));
    const readback = await readLocal((pouch) => readChunkRevisions(pouch, requests));
    checkActive();
    for (const request of imports) {
        const body = bodies.get(request.id)!;
        const stored = readback.get(request.id)!;
        requireChunkState(
            stored.ancestry.length >= Math.min(body.ancestry.length, 2) &&
                stored.ancestry.every(
                    (hash, index) => index >= body.ancestry.length || hash === body.ancestry[index]
                ) &&
                ("rev" in request
                    ? stored.doc._deleted === true && stored.ancestry.length > 1
                    : isReadableChunkForId(stored.doc, request.id) && stored.doc.data === request.data),
            request.id
        );
    }
    const { rows } = await readLocal((pouch) => pouch.allDocs({ keys: requests.map(({ id }) => id) }));
    checkActive();
    for (const [index, request] of imports.entries()) {
        const row = rows[index];
        const expectDeleted = "rev" in request;
        requireChunkState(
            row?.key === request.id &&
                "id" in row &&
                row.id === request.id &&
                row.value.rev === bodies.get(request.id)!.doc._rev &&
                (row.value.deleted === true) === expectDeleted,
            request.id
        );
    }
}
