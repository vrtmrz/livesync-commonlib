import { throwIfAborted } from "@lib/common/cancellation.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { withScope } from "octagonal-wheels/resource/scope";
import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "@lib/common/logger.ts";
import { GCStateError, GCLockConflictError, GCRemoteMismatchError } from "@lib/replication/GC/errors.ts";
import type { DocumentID, EntryDoc } from "@lib/common/types.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import {
    assertLocalGCRemote,
    isLocalGCPositionBound,
    readLocalGCPosition,
    type GCDeviceIdentity,
    type LocalGCPosition,
} from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { assertCouchDBGCRemoteAccepted, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import { isEnrolledMember, isSameGCMember, readCouchDBGCControl, type CouchDBGCControl } from "./controlDocument.ts";
import { isSuccessfulGCTransfer } from "./confirmedPush.ts";
import { clearLocalGCPlan } from "./deletionPlanStore.ts";
import { repairNeededChunks, verifyNeededChunks } from "./catchUp.repair.ts";

/** Host and database operations required to apply one admitted GC generation. */
export interface GCCatchUpContext extends CouchDBGCSettings {
    local: PouchDB.Database;
    remote: PouchDB.Database;
    remoteId: string;
    member: GCDeviceIdentity;
    expectedControlRev?: string;
    /** Suspend local peer transfers and return a release callback when transport is in use. */
    pauseP2P(): Promise<(() => Promise<void>) | undefined>;
    /** Read identifiers for Chunks needed by local file content and Metadata retained for Catch-up. */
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

/** Verify the current enrolled-device admission before Catch-up work continues. */
async function verifyCatchUpAdmission(context: GCCatchUpContext): Promise<GCTransferPosition> {
    const { local, remote, remoteId, member, expectedControlRev, signal, log } = context;
    throwIfAborted(signal);
    const state = await readGCTransferPosition(local, remote, remoteId, context);
    if (!state || !isSameGCMember(state.position, member) || !isEnrolledMember(state.control, member)) {
        throw new GCStateError("This local database is not enrolled for Coordinated GC Catch-up.");
    }
    if (expectedControlRev !== undefined && state.control._rev !== expectedControlRev) {
        throw new GCLockConflictError("The Coordinated GC status changed. Please refresh and try again.");
    }
    return await clearStaleGCReservation(local, state, log, signal);
}

/** Verify the target generation and its required Chunks before committing it locally. */
async function verifyAppliedGeneration(
    context: GCCatchUpContext,
    target: number,
    chunks: ReadonlySet<DocumentID>
): Promise<void> {
    const { local, remote, remoteId, expectedControlRev, signal } = context;
    if ((await verifyCatchUpAdmission(context)).control.completedGeneration !== target) {
        throw new GCStateError(
            "The CouchDB Coordinated GC generation changed during Catch-up. Please synchronise again."
        );
    }
    await verifyNeededChunks(local, remote, chunks, signal);
    const verified = await readGCTransferPosition(local, remote, remoteId, context);
    if (verified?.control.completedGeneration !== target ||
        (expectedControlRev !== undefined && verified.control._rev !== expectedControlRev)) {
        throw new GCStateError(
            "The CouchDB Coordinated GC generation changed during verification. Please synchronise again."
        );
    }
}

/** Run optional housekeeping after the local generation commit; its failure is logged. */
async function runPostApplyHousekeeping(context: GCCatchUpContext): Promise<void> {
    try {
        await context.afterGenerationApplied?.();
    } catch (error) {
        try {
            context.log?.(error, LOG_LEVEL_VERBOSE);
        } catch {
            // The applied generation is already durable.
        }
    }
}

/** Apply one admitted generation while holding the physical database write lock. */
async function applyGenerationUnderWriteLock(
    context: GCCatchUpContext,
    markGenerationApplied: () => void
): Promise<boolean> {
    const { local, signal } = context;
    return await withExclusivePhysicalDatabaseWrite(local, async () => {
        const { position, control, requiresCatchUp } = await verifyCatchUpAdmission(context);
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
        if (!isSuccessfulGCTransfer(pull, "pullOnly")) {
            throw new GCStateError("The Coordinated GC Catch-up Pull did not complete.");
        }
        await context.invalidateChunkCache();
        await verifyAppliedGeneration(context, target, chunks);

        throwIfAborted(signal);
        await local.put({ ...position, _rev: reserved.rev, lastAppliedGC: target, applyingGeneration: undefined });
        markGenerationApplied();
        await runPostApplyHousekeeping(context);
        return true;
    });
}

/** Pause peer transports for Catch-up and release them when the operation finishes. */
async function releaseCatchUpTransports(
    context: GCCatchUpContext,
    applyGeneration: (markGenerationApplied: () => void) => Promise<boolean>
): Promise<boolean> {
    const { signal, log = () => {} } = context;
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
        return await applyGeneration(() => { generationApplied = true; });
    });
}

/** Hold external transfers off until a known generation is applied locally. */
export async function runCouchDBGCCatchUp(context: GCCatchUpContext): Promise<boolean> {
    return await releaseCatchUpTransports(context, (markGenerationApplied) =>
        applyGenerationUnderWriteLock(context, markGenerationApplied));
}
