import { isTombstoneRevision } from "@lib/common/utils.doc.ts";
import { EntryTypes } from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { documentReadBatches, readBatchedDocumentRows } from "@lib/pouchdb/batchedReads.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import type { DatabaseEventService } from "@lib/services/base/DatabaseEventService.ts";
import type { ReplicationService } from "@lib/services/base/ReplicationService.ts";

const MAX_PENDING_CHUNKS = 1000;

type ChunkBody = { type?: string; data?: string; isCorrupted?: boolean; _deleted?: boolean };

/** A surviving leaf must expose its content before it can justify deleting another revision. */
function isReadableChunkLeaf(doc: ChunkBody): doc is ChunkBody & { type: typeof EntryTypes.CHUNK; data: string } {
    return doc.type === EntryTypes.CHUNK && typeof doc.data === "string" && !doc.isCorrupted
        && !isTombstoneRevision(doc);
}

function isDuplicateChunkLeaf(leaf: ChunkBody, winner: { data: string }): boolean {
    return isReadableChunkLeaf(leaf) && leaf.data === winner.data;
}

type ChunkTombstone = { _id: string; _rev: string; _deleted: true };

async function readDuplicateLeaves(
    database: PouchDB.Database,
    id: string,
    winner: { data: string; _conflicts?: readonly string[] }
): Promise<ChunkTombstone[]> {
    const duplicates: ChunkTombstone[] = [];
    for (const rev of winner._conflicts ?? []) {
        try {
            const leaf = await database.get<ChunkBody>(id, { rev });
            if (isDuplicateChunkLeaf(leaf, winner)) {
                duplicates.push({ _id: id, _rev: rev, _deleted: true });
            }
        } catch (error) {
            if (!isErrorOfMissingDoc(error)) {
                throw error;
            }
        }
    }
    return duplicates;
}

async function readChunkTombstones(database: PouchDB.Database, ids: string[], report: (error: unknown) => void) {
    const rows = await readBatchedDocumentRows<ChunkBody>(database, ids, { conflicts: true });
    const tombstones: ChunkTombstone[] = [];
    for (const row of rows) {
        if ("error" in row) {
            continue;
        }
        if (row.value.deleted) {
            continue;
        }
        if (!row.doc?._conflicts?.length) {
            continue;
        }
        if (!isReadableChunkLeaf(row.doc)) {
            continue;
        }
        try {
            tombstones.push(...await readDuplicateLeaves(database, row.id, row.doc));
        } catch (error) {
            report(error);
        }
    }
    return tombstones;
}

type ReceivedDocs = Parameters<ReplicationService["parseSynchroniseResult"]>[0];

function queueChunkCandidates(pending: Set<string>, docs: ReceivedDocs) {
    for (const doc of docs) {
        if (pending.size >= MAX_PENDING_CHUNKS) {
            break;
        }
        if (typeof doc?._id === "string" && !isTombstoneRevision(doc) && isChunk(doc._id)) {
            pending.add(doc._id);
        }
    }
}

async function deleteChunkBatch(
    database: PouchDB.Database, ids: string[], isCurrent: () => boolean, report: (error: unknown) => void
) {
    const tombstones = await readChunkTombstones(database, ids, report);
    if (tombstones.length === 0 || !isCurrent()) {
        return;
    }
    const results = await database.bulkDocs(tombstones);
    for (const result of results) {
        if ("error" in result) {
            report(result);
        }
    }
}

async function cleanChunkBatches(
    database: PouchDB.Database, keys: string[], isCurrent: () => boolean, report: (error: unknown) => void
) {
    for (const ids of documentReadBatches(keys)) {
        if (!isCurrent()) {
            return;
        }
        try {
            await deleteChunkBatch(database, ids, isCurrent, report);
        } catch (error) {
            report(error);
        }
    }
}

type ChunkConflictState = {
    active?: { database: PouchDB.Database; pending: Set<string> };
};

function reportCleanupFailure(log: (error: unknown) => void, error: unknown): void {
    try {
        log(error);
    } catch {
        // A logging failure must not interrupt delivery or change the applied generation.
    }
}

async function recordIncomingChunks(
    state: ChunkConflictState,
    getDatabase: () => PouchDB.Database | undefined,
    report: (error: unknown) => void,
    docs: ReceivedDocs
): Promise<boolean> {
    try {
        const database = getDatabase();
        if (!database) {
            return true;
        }
        if (state.active?.database !== database) {
            state.active = { database, pending: new Set<string>() };
        }
        queueChunkCandidates(state.active.pending, docs);
    } catch (error) {
        report(error);
    }
    return true;
}

async function retireChunkCandidates(state: ChunkConflictState, owner: LiveSyncLocalDB): Promise<boolean> {
    if (state.active?.database === owner.localDatabase) {
        state.active = undefined;
    }
    return true;
}

/**
 * Record incoming Chunk IDs for cleanup in the same local database during exclusive Catch-up.
 * Delete a conflicting leaf only when a readable winner has identical content, so unique content survives.
 */
export function useGCChunkConflictCleanup(
    replication: Pick<ReplicationService, "parseSynchroniseResult">,
    events: Pick<DatabaseEventService, "onCloseDatabase" | "onResetDatabase">,
    getDatabase: () => PouchDB.Database | undefined,
    log: (error: unknown) => void
): (database: PouchDB.Database) => Promise<void> {
    const state: ChunkConflictState = {};
    const report = (error: unknown) => reportCleanupFailure(log, error);
    const retire = (owner: LiveSyncLocalDB) => retireChunkCandidates(state, owner);
    replication.parseSynchroniseResult.addHandler((docs) => recordIncomingChunks(state, getDatabase, report, docs));
    events.onResetDatabase.addHandler(retire);
    events.onCloseDatabase.addHandler(retire);

    // The caller already holds the physical write lock and has suspended peer transports.
    return async (database) => {
        const current = state.active;
        if (current?.database !== database) {
            return;
        }
        const keys = [...current.pending];
        current.pending.clear();
        const isCurrent = () => state.active === current && getDatabase() === database;
        await cleanChunkBatches(database, keys, isCurrent, report);
    };
}
