import { throwIfAborted } from "@lib/common/cancellation.ts";
import { isSuccessfulBulkDocResult, isTombstoneRevision } from "@lib/common/utils.doc.ts";
import { EntryTypes, type DocumentID } from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { documentReadBatches, readBatchedDocumentRows } from "@lib/pouchdb/batchedReads.ts";


type GCChunk = { type: typeof EntryTypes.CHUNK; data: string; _deleted?: boolean; isCorrupted?: boolean };

/** A Chunk is repairable only if its body can be read and is intact. */
function isReadableChunkDocument(doc: GCChunk): boolean {
    return doc.type === EntryTypes.CHUNK && typeof doc.data === "string" && !doc.isCorrupted;
}

/** Read a bounded set of live bodies, leaving missing and deleted keys out of the result. */
async function readChunkBatch(
    database: PouchDB.Database,
    ids: readonly DocumentID[],
    unreadableMessage = "A Chunk required for Catch-up is unreadable."
): Promise<Map<string, GCChunk>> {
    if (ids.some((id) => !isChunk(id))) {
        throw new GCStateError("Invalid Chunk ID for Catch-up.");
    }
    const live = new Map<string, GCChunk>();
    const rows = await readBatchedDocumentRows<GCChunk>(database, ids);
    for (const row of rows) {
        if ("error" in row) {
            if (row.error === "not_found") {
                continue;
            }
            throw new GCStateError(unreadableMessage, { cause: row });
        }
        if (row.value?.deleted === true || (row.doc && isTombstoneRevision(row.doc))) {
            continue;
        }
        if (!row.doc || !isReadableChunkDocument(row.doc)) {
            throw new GCStateError(unreadableMessage);
        }
        live.set(row.id, row.doc);
    }
    return live;
}

/** Gather local bodies for Chunks required for Catch-up when absent from this remote batch. */
async function readChunkRepairs(local: PouchDB.Database, remote: PouchDB.Database, ids: readonly DocumentID[]) {
    const repairs = [];
    const remoteChunks = await readChunkBatch(remote, ids);
    const missing = ids.filter((id) => !remoteChunks.has(id));
    const localChunks = await readChunkBatch(local, missing);
    for (const id of missing) {
        const source = localChunks.get(id);
        if (!source) {
            throw new GCStateError("A Chunk required for Catch-up is missing from both databases.");
        }
        repairs.push({ _id: id, type: source.type, data: source.data });
    }
    return repairs;
}

/** Verify each write result and reload the repaired Chunk from CouchDB. */
async function writeChunkRepairs(remote: PouchDB.Database, repairs: Awaited<ReturnType<typeof readChunkRepairs>>) {
    const results = await remote.bulkDocs(repairs, { new_edits: true });
    for (const repair of repairs) {
        const result = results.find(({ id }) => id === repair._id);
        if (!isSuccessfulBulkDocResult(result)) {
            throw new GCStateError("A Chunk repair write failed during Catch-up.", { cause: result });
        }
    }
    const readBack = await readChunkBatch(remote, repairs.map(({ _id }) => _id));
    if (repairs.some(({ _id }) => !readBack.has(_id))) {
        throw new GCStateError("A repaired Chunk could not be read back from CouchDB.");
    }
}

/** Check both copies of Chunks required for Catch-up before committing the applied generation. */
export async function verifyNeededChunks(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    needed: ReadonlySet<DocumentID>,
    signal?: AbortSignal
): Promise<void> {
    const ids = [...needed];
    const message = "A required Chunk remained unreadable after Catch-up.";
    for (const batch of documentReadBatches(ids)) {
        for (const database of [local, remote]) {
            throwIfAborted(signal);
            const live = await readChunkBatch(database, batch, message);
            if (batch.some((id) => !live.has(id))) {
                throw new GCStateError(message);
            }
        }
    }
}

/** Verify the remote and repair only missing Chunks required for Catch-up. */
export async function repairNeededChunks(
    context: { local: PouchDB.Database; remote: PouchDB.Database; signal?: AbortSignal },
    needed: ReadonlySet<DocumentID>
): Promise<void> {
    const { local, remote, signal } = context;
    const ids = [...needed];
    for (const batch of documentReadBatches(ids)) {
        throwIfAborted(signal);
        const repairs = await readChunkRepairs(local, remote, batch);
        if (repairs.length === 0) {
            continue;
        }
        throwIfAborted(signal);
        await writeChunkRepairs(remote, repairs);
    }
}
