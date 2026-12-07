import { throwIfAborted } from "@lib/common/cancellation.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { withScope } from "octagonal-wheels/resource/scope";
import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "@lib/common/logger.ts";
import { GCStateError, GCLockConflictError, GCRemoteMismatchError } from "@lib/replication/GC/errors.ts";
import { isSuccessfulBulkDocResult, isTombstoneRevision } from "@lib/common/utils.doc.ts";
import { EntryTypes, type DocumentID, type EntryDoc } from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import {
    assertLocalGCRemote,
    isLocalGCPositionBound,
    readLocalGCPosition,
    type GCDeviceIdentity,
    type LocalGCPosition,
} from "@lib/replication/GC/localGenerationState.ts";
import { documentReadBatches, readBatchedDocumentRows } from "@lib/pouchdb/batchedReads.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { assertCouchDBGCRemoteAccepted, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import { isEnrolledMember, readCouchDBGCControl, sameGCMember, type CouchDBGCControl } from "./controlDocument.ts";
import { successfulGCTransfer } from "./confirmedPush.ts";
import { clearLocalGCPlan } from "./deletionPlanStore.ts";

/** Host and database operations required to apply one admitted GC generation. */
export interface GCCatchUpContext extends CouchDBGCSettings {
    local: PouchDB.Database;
    remote: PouchDB.Database;
    remoteId: string;
    member: GCDeviceIdentity;
    expectedControlRev?: string;
    /** Suspend local peer transfers and return a release callback when transport is in use. */
    pauseP2P(): Promise<(() => Promise<void>) | undefined>;
    /** Read identifiers for Chunks needed by local file content and retained Metadata. */
    collectLocalNeededChunks(): Promise<ReadonlySet<DocumentID>>;
    /** Run the guarded Pull for the reserved generation and return its native result. */
    runFinitePullOnly(target: number): Promise<PouchDB.Replication.ReplicationResultComplete<EntryDoc>>;
    /** Discard data cached before the generation was applied. */
    invalidateChunkCache(): void | Promise<void>;
    /** Cancel at a batch boundary or before writing to a retired target. */
    signal?: AbortSignal;
    /** Run optional housekeeping after the generation has been made durable. */
    afterGenerationApplied?(): Promise<void>;
    log?: LogFunction;
}

interface GCTransferPosition {
    position: LocalGCPosition;
    control: Extract<CouchDBGCControl, { state: "open" }>;
    requiresCatchUp: boolean;
}


type GCChunk = { type: typeof EntryTypes.CHUNK; data: string; _deleted?: boolean; isCorrupted?: boolean };

/** A Chunk is repairable only if its body can be read and is intact. */
function isReadableChunkDocument(doc: GCChunk): boolean {
    return doc.type === EntryTypes.CHUNK && typeof doc.data === "string" && !doc.isCorrupted;
}

/** Read a bounded set of live bodies, leaving missing and deleted keys out of the result. */
async function readChunkBatch(
    database: PouchDB.Database,
    ids: readonly DocumentID[],
    unreadableMessage = "A required Coordinated GC Chunk is unreadable."
): Promise<Map<string, GCChunk>> {
    if (ids.some((id) => !isChunk(id))) {
        throw new GCStateError("Invalid Coordinated GC Chunk ID.");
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

/** Gather local bodies for the required Chunks missing from this remote batch. */
async function readChunkRepairs(local: PouchDB.Database, remote: PouchDB.Database, ids: readonly DocumentID[]) {
    const repairs = [];
    const remoteChunks = await readChunkBatch(remote, ids);
    const missing = ids.filter((id) => !remoteChunks.has(id));
    const localChunks = await readChunkBatch(local, missing);
    for (const id of missing) {
        const source = localChunks.get(id);
        if (!source) {
            throw new GCStateError("A required Coordinated GC Chunk is missing from both databases.");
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
            throw new GCStateError("A Coordinated GC Chunk repair write failed.", { cause: result });
        }
    }
    const readBack = await readChunkBatch(remote, repairs.map(({ _id }) => _id));
    if (repairs.some(({ _id }) => !readBack.has(_id))) {
        throw new GCStateError("A repaired CouchDB Chunk could not be read back.");
    }
}

/** Check both copies of each required batch before committing the applied generation. */
async function verifyNeededChunks(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    needed: ReadonlySet<DocumentID>,
    signal?: AbortSignal
) {
    const ids = [...needed];
    const message = "A required Coordinated GC Chunk remained unreadable after Catch-up.";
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

/** Verify the remote and repair only the missing Chunks needed by the local database. */
async function repairNeededChunks(
    context: Pick<GCCatchUpContext, "local" | "remote" | "signal">,
    needed: ReadonlySet<DocumentID>
) {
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

/** Read the current transfer admission and whether the enrolled device needs Catch-up. */
export async function readGCTransferPosition(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    remoteId: string,
    settings: CouchDBGCSettings
): Promise<GCTransferPosition | undefined> {
    const position = await readLocalGCPosition(local);
    const control = await readCouchDBGCControl(remote);
    if (!control && !isLocalGCPositionBound(position)) {
        return undefined;
    }
    await assertCouchDBGCRemoteAccepted(remote, remoteId, settings);
    if (control?.state !== "open") {
        throw new GCLockConflictError("CouchDB synchronisation is unavailable during Coordinated GC.");
    }
    if (!position || position.remoteId !== remoteId || position.databaseId !== (await physicalDatabaseId(local))) {
        throw new GCRemoteMismatchError("The local Coordinated GC position does not match this CouchDB database.");
    }
    assertLocalGCRemote(position, remoteId, position.databaseId);
    if (
        position.lastAppliedGC > control.completedGeneration ||
        (position.applyingGeneration ?? 0) > control.completedGeneration
    ) {
        throw new GCStateError("The CouchDB Coordinated GC generation has regressed.");
    }
    const hasInterruptedPull = position.applyingGeneration !== undefined;
    const hasUnappliedGeneration = position.lastAppliedGC < control.completedGeneration;
    return { position, control, requiresCatchUp: hasInterruptedPull || hasUnappliedGeneration };
}

/**
 * Clear a reservation after admission confirmed that its own remote is open.
 * The caller must already hold the physical database write lock.
 */
export async function clearStaleGCReservation(
    local: PouchDB.Database,
    state: GCTransferPosition,
    log?: LogFunction,
    signal?: AbortSignal
): Promise<GCTransferPosition> {
    const { position } = state;
    const { activeRun } = position;
    if (activeRun?.remoteId !== position.remoteId) {
        return state;
    }
    const next: LocalGCPosition = { ...position, activeRun: undefined };
    throwIfAborted(signal);
    next._rev = (await local.put(next)).rev;
    await clearLocalGCPlan(local, activeRun.runId, undefined, log);
    return { ...state, position: next };
}

/** Hold external transfers off until a known generation is applied locally. */
export async function runCouchDBGCCatchUp(context: GCCatchUpContext): Promise<boolean> {
    const { local, remote, remoteId, member, signal, afterGenerationApplied, log = () => {} } = context;
    throwIfAborted(signal);
    return await withScope(context, async (scope) => {
        const releaseP2P = await context.pauseP2P();
        let generationApplied = false;
        scope.defer(async () => {
            try {
                await releaseP2P?.();
            } catch (error) {
                if (!generationApplied) {
                    throw error;
                }
                try {
                    log(new GCStateError(
                        "The Coordinated GC generation was applied. Could not resume peer transports.",
                        { cause: error }
                    ), LOG_LEVEL_NOTICE);
                } catch {
                    // A warning cannot undo a durable generation.
                }
            }
        });
        throwIfAborted(signal);
        return await withExclusivePhysicalDatabaseWrite(local, async () => {
            async function verifyCatchUpAdmission() {
                throwIfAborted(signal);
                const state = await readGCTransferPosition(local, remote, remoteId, context);
                if (!state || !sameGCMember(state.position, member) || !isEnrolledMember(state.control, member)) {
                    throw new GCStateError("This local database is not enrolled for Coordinated GC Catch-up.");
                }
                if (context.expectedControlRev !== undefined && state.control._rev !== context.expectedControlRev) {
                    throw new GCLockConflictError("The Coordinated GC status changed. Please refresh and try again.");
                }
                return await clearStaleGCReservation(local, state, log, signal);
            }
            const { position, control, requiresCatchUp } = await verifyCatchUpAdmission();
            if (!requiresCatchUp) {
                return false;
            }
            const target = control.completedGeneration;
            const chunks = await context.collectLocalNeededChunks();
            await repairNeededChunks(context, chunks);

            throwIfAborted(signal);
            const reserved = await local.put({ ...position, applyingGeneration: target });
            throwIfAborted(signal);
            const pull = await context.runFinitePullOnly(target);
            if (!successfulGCTransfer(pull, "pullOnly")) {
                throw new GCStateError("The Coordinated GC Catch-up Pull did not complete.");
            }
            await context.invalidateChunkCache();
            if ((await verifyCatchUpAdmission()).control.completedGeneration !== target) {
                throw new GCStateError(
                    "The CouchDB Coordinated GC generation changed during Catch-up. Please synchronise again."
                );
            }
            await verifyNeededChunks(local, remote, chunks, signal);
            const verified = await readGCTransferPosition(local, remote, remoteId, context);
            if (verified?.control.completedGeneration !== target ||
                (context.expectedControlRev !== undefined && verified.control._rev !== context.expectedControlRev)) {
                throw new GCStateError(
                    "The CouchDB Coordinated GC generation changed during verification. Please synchronise again."
                );
            }
            throwIfAborted(signal);
            await local.put({ ...position, _rev: reserved.rev, lastAppliedGC: target, applyingGeneration: undefined });
            generationApplied = true;
            try {
                await afterGenerationApplied?.();
            } catch (error) {
                try {
                    log(error, LOG_LEVEL_VERBOSE);
                } catch {
                    // The applied generation is already durable.
                }
            }
            return true;
        });
    });
}
