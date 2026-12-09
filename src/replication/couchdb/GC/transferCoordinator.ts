import { onAbort, throwIfAborted } from "@lib/common/cancellation.ts";
import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import type { EntryDoc, RemoteDBSettings } from "@lib/common/types.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import type { IRemoteService, IReplicationService } from "@lib/services/base/IService.ts";
import { collectUnsentGCChunkRefs } from "@lib/serviceFeatures/gcUnsentChunkRefs.ts";
import { clearStaleGCReservation, readGCTransferPosition, runCouchDBGCCatchUp } from "./catchUp.ts";
import {
    GCCatchUpRequiredError,
    GC_CATCH_UP_REQUIRED_MESSAGE,
    GCLockConflictError,
    GCSettingsIncompatibleError,
    GCStateError,
} from "@lib/replication/GC/errors.ts";
import { suspendPeerTransports } from "@lib/replication/suspendPeerTransports.ts";
import type { OwnedCouchDBConnection } from "@lib/services/base/RemoteConnection.ts";
import {
    NOOP_COUCHDB_TRANSFER_PARTICIPANT,
    type CouchDBConnectionPolicy,
    type CouchDBTransfer,
    type CouchDBTransferParticipant,
    type CouchDBTransferPreparation,
    type CouchDBTransferSession,
    type CouchDBReceivedBatchObserver,
    type CouchDBTransferStopDecision,
} from "@lib/replication/couchdb/transferParticipant.ts";
import {
    assertLocalGCRemote,
    assertNoLocalGCReservation,
    isLocalGCPositionBound,
    readLocalGCPosition,
    type GCDeviceIdentity,
} from "@lib/replication/GC/localGenerationState.ts";
import { observeGCConfirmedPush, prepareGCConfirmedPush, successfulGCTransfer } from "./confirmedPush.ts";
import { isGCControlDocument, readCouchDBGCControl } from "./controlDocument.ts";
import { publishCouchDBGCPins } from "./pins.ts";
import {
    attachChunkDeletionGate,
    enforceChunkDeletionGeneration,
    type SetChunkDeletionGeneration,
} from "./chunkDeletionGate.ts";
import { verifyCouchDBGCAcceptance, couchDBPushOptions, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import type { GCCollectionRequest, GCCollectionResult } from "./collector.ts";
import { scanLiveGCMetadata } from "./liveMetadata.ts";

type Pull = PouchDB.Replication.Replication<EntryDoc>;
type NativePullProcessor = (
    pull: Pull,
    observer: CouchDBReceivedBatchObserver,
    signal?: AbortSignal
) => Promise<void>;
type PeerSuspension = Pick<IReplicationService, "suspendPeerTransport">;
type ChunkCleanup = (database: PouchDB.Database) => Promise<void>;
type ConfirmedPush = NonNullable<Awaited<ReturnType<typeof prepareGCConfirmedPush>>>;
type CheckedConnection = Awaited<ReturnType<typeof verifyCouchDBGCAcceptance>>;
type CollectionActivity = (database: PouchDB.Database) => boolean;

interface CollectionOperations {
    isCollectionActive: CollectionActivity;
    runCollection(request: GCCollectionRequest): Promise<GCCollectionResult>;
}

const COLLECTION_UNAVAILABLE = "Coordinated GC maintenance is unavailable on this host.";
const NOOP_COLLECTION: CollectionOperations = {
    isCollectionActive: () => false,
    runCollection: async () => { throw new GCStateError(COLLECTION_UNAVAILABLE); },
};

const NOOP_ASYNC = async (): Promise<void> => {};
const NOOP_CHUNK_DELETION_GENERATION: SetChunkDeletionGeneration = () => {};
const NOOP_CONFIRMED_PUSH: ConfirmedPush = { checkpoint: NOOP_ASYNC, complete: NOOP_ASYNC };


/** Collection and transfers cannot operate on the same local database at once. */
function assertCollectionInactive(database: PouchDB.Database, isCollectionActive: CollectionActivity): void {
    if (isCollectionActive(database)) {
        throw new GCLockConflictError("This local database is running a Coordinated GC collection.");
    }
}

function createGCControlBatchObserver(allowedGeneration: number): CouchDBReceivedBatchObserver {
    return {
        async observeReceivedBatch(docs: readonly EntryDoc[]): Promise<CouchDBTransferStopDecision | undefined> {
            for (const doc of docs) {
                if (!isGCControlDocument(doc)) {
                    continue;
                }
                if (("_deleted" in doc && doc._deleted) || !("state" in doc)) {
                    continue;
                }
                if (doc.state === "preparing" || doc.state === "deleting") {
                    return { kind: "stop" };
                }
                if (
                    doc.state === "open" &&
                    "completedGeneration" in doc &&
                    typeof doc.completedGeneration === "number" &&
                    doc.completedGeneration > allowedGeneration
                ) {
                    return {
                        kind: "reject",
                        error: new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE),
                    };
                }
            }
        },
    };
}

/** Create the connection-owned native Pull before installing its guard. */
function startCouchDBPull(
    local: PouchDB.Database<EntryDoc>,
    remote: PouchDB.Database<EntryDoc>,
    options: PouchDB.Replication.ReplicateOptions
): Pull {
    return local.replicate.from(remote, options);
}

/** Clear a stale reservation only after capturing the admitted database under its write lock. */
async function readGCTransferAdmission(
    owner: LiveSyncLocalDB,
    remote: PouchDB.Database,
    remoteId: string,
    settings: CouchDBGCSettings,
    log: LogFunction,
    isCollectionActive: CollectionActivity
) {
    const local = owner.localDatabase;
    const state = await readGCTransferPosition(local, remote, remoteId, settings);
    if (!state?.position.activeRun) {
        return state;
    }
    return await owner.withExclusiveDatabaseWrite(async (database) => {
        if (database !== local || isCollectionActive(local)) {
            throw new GCLockConflictError("This local database is running a Coordinated GC collection.");
        }
        const current = await readGCTransferPosition(local, remote, remoteId, settings);
        if (!current) {
            return undefined;
        }
        return await clearStaleGCReservation(local, current, log);
    });
}

/** Run the finite Pull while the generation guard admits exactly its repair target. */
export async function pullCatchUpGeneration(
    local: PouchDB.Database<EntryDoc>,
    remote: PouchDB.Database<EntryDoc>,
    options: PouchDB.Replication.SyncOptions,
    setChunkDeletionGeneration: SetChunkDeletionGeneration,
    target: number,
    processPull: (pull: Pull) => Promise<void>,
    assertCurrent: () => void
) {
    assertCurrent();
    const pull = startCouchDBPull(local, remote, {
        batches_limit: options.batches_limit,
        batch_size: options.batch_size,
    });
    enforceChunkDeletionGeneration(setChunkDeletionGeneration, pull, target);
    try {
        await processPull(pull);
        return await pull;
    } catch (error) {
        pull.cancel();
        try {
            await pull;
        } catch {
            // Preserve the receive error reported by the transfer processor.
        }
        throw error;
    } finally {
        setChunkDeletionGeneration(undefined);
    }
}

/** The admitted transfer inputs used to apply a remote generation explicitly. */
export interface CouchDBGCCatchUpRequest {
    localOwner: LiveSyncLocalDB;
    connection: OwnedCouchDBConnection<EntryDoc>;
    remoteId: string;
    member: GCDeviceIdentity;
    expectedControlRev: string;
    settings: CouchDBGCSettings & Pick<RemoteDBSettings, "encrypt" | "passphrase"> &
        Partial<Pick<RemoteDBSettings, "batch_size" | "batches_limit">>;
    /** Consume the native Pull through the host's normal replication pipeline. */
    processPull: NativePullProcessor;
    /** Cancel Catch-up when its caller or local database owner retires. */
    signal?: AbortSignal;
    /** Read the Security Seed used to decode and republish encrypted Pins. */
    getSecuritySeed(): Promise<Uint8Array<ArrayBuffer>>;
}

/** Apply the observed generation through the host's dedicated finite Pull. */
async function performCatchUp(
    request: CouchDBGCCatchUpRequest,
    replication: PeerSuspension,
    tidyChunks: ChunkCleanup,
    log: LogFunction,
    isCollectionActive: CollectionActivity
): Promise<boolean> {
    const { localOwner, connection: { db: remote }, remoteId, member, settings, expectedControlRev } = request;
    const local = localOwner.localDatabase;
    const lifetime = new AbortController();
    const detachRequest = request.signal
        ? onAbort(request.signal, () => lifetime.abort(request.signal?.reason))
        : () => {};
    const detachClose = onAbort(localOwner.closeSignal, () => lifetime.abort(localOwner.closeSignal.reason));
    const signal = lifetime.signal;
    function assertCurrent(): void {
        throwIfAborted(signal);
        if (localOwner.localDatabase !== local) {
            throw new GCLockConflictError("Coordinated GC Catch-up was interrupted.");
        }
        assertCollectionInactive(local, isCollectionActive);
    }
    try {
        assertCurrent();
        const state = await readGCTransferPosition(local, remote, remoteId, settings);
        assertCurrent();
        if (!state || state.control._rev !== expectedControlRev) {
            throw new GCLockConflictError("The Coordinated GC status changed. Please refresh and try again.");
        }
        if (!state.requiresCatchUp) {
            return false;
        }
        const setChunkDeletionGeneration = attachChunkDeletionGate(remote);
        const applied = await runCouchDBGCCatchUp({
            local, remote, remoteId, member, log, expectedControlRev, signal,
            useCoordinatedGC: settings.useCoordinatedGC,
            readChunksOnline: settings.readChunksOnline,
            useEden: settings.useEden,
            pauseP2P: () => suspendPeerTransports(replication),
            collectLocalNeededChunks: async () => {
                const { chunks } = await scanLiveGCMetadata(local);
                const pending = await collectUnsentGCChunkRefs({
                    local, remote, remoteId,
                    members: state.control.members,
                    encrypted: settings.encrypt,
                    pinCodec: PASS_THROUGH_TEXT_CODEC,
                });
                for (const id of pending.chunkIds) {
                    chunks.add(id);
                }
                return chunks;
            },
            runFinitePullOnly: (target) => {
                const observer = createGCControlBatchObserver(target);
                return pullCatchUpGeneration(
                    local,
                    remote,
                    settings,
                    setChunkDeletionGeneration,
                    target,
                    (pull) => request.processPull(pull, observer, signal),
                    assertCurrent
                );
            },
            afterGenerationApplied: () => tidyChunks(local),
            invalidateChunkCache: () => localOwner.managers.chunkManager.clearCaches(),
        });
        if (applied) {
            assertCurrent();
            try {
                await publishCouchDBGCPins(local, remote, remoteId, settings, request.getSecuritySeed, log);
            } catch {
                // A failure in the Pin publication logger cannot undo the applied generation.
            }
        }
        return applied;
    } finally {
        detachRequest();
        detachClose();
    }
}

type MaintenanceHost = Pick<IRemoteService, "couchDBTransferParticipant">;

function getMaintenanceParticipant(remoteService: MaintenanceHost): CouchDBGCTransferCoordinator {
    const participant = remoteService.couchDBTransferParticipant ?? NOOP_COUCHDB_TRANSFER_PARTICIPANT;
    if (!(participant instanceof CouchDBGCTransferCoordinator)) {
        throw new GCStateError(COLLECTION_UNAVAILABLE);
    }
    return participant;
}

/** Apply Catch-up only from an explicit maintenance operation on the owning host. */
export function applyCouchDBGCCatchUp(remoteService: MaintenanceHost, request: CouchDBGCCatchUpRequest): Promise<boolean> {
    return getMaintenanceParticipant(remoteService).applyCatchUp(request);
}

/** Run collection through the host that owns the database and its retained references. */
export function runCoordinatedGCCollection(remoteService: MaintenanceHost, request: GCCollectionRequest): Promise<GCCollectionResult> {
    return getMaintenanceParticipant(remoteService).runCollection(request);
}

/** Own the generation guard and Push observer for a single transfer. */
class CouchDBGCTransferSession implements CouchDBTransferSession {
    private stopObserving = NOOP_ASYNC;
    private readonly receivedBatchObserver: CouchDBReceivedBatchObserver;

    constructor(
        private readonly context: CouchDBTransferPreparation,
        private readonly local: PouchDB.Database<EntryDoc>,
        private readonly remote: PouchDB.Database,
        private readonly remoteId: string | undefined,
        private readonly setChunkDeletionGeneration: SetChunkDeletionGeneration,
        private readonly allowedGeneration: number | undefined,
        private readonly confirmedPush: ConfirmedPush
    ) {
        this.receivedBatchObserver = createGCControlBatchObserver(allowedGeneration ?? 0);
    }

    private publishPins(): Promise<void> {
        return publishCouchDBGCPins(
            this.local, this.remote, this.remoteId, this.context.settings,
            this.context.getSecuritySeed, this.context.log
        );
    }

    started(transfer: CouchDBTransfer): void {
        enforceChunkDeletionGeneration(this.setChunkDeletionGeneration, transfer, this.allowedGeneration);
        if (this.context.continuous && this.confirmedPush !== NOOP_CONFIRMED_PUSH) {
            this.stopObserving = observeGCConfirmedPush(transfer, async (seq) => {
                await this.confirmedPush.checkpoint(seq);
                await this.publishPins();
            }) ?? NOOP_ASYNC;
        }
    }

    observeReceivedBatch(docs: readonly EntryDoc[]): Promise<CouchDBTransferStopDecision | undefined> {
        return this.receivedBatchObserver.observeReceivedBatch(docs);
    }

    async completed(transfer: CouchDBTransfer): Promise<void> {
        if (typeof transfer.then === "function") {
            const result = await transfer;
            await this.confirmedPush.complete(Promise.resolve(result));
            if (this.remoteId && successfulGCTransfer(result, this.context.mode)) {
                await this.publishPins();
            }
        }
    }

    async close(): Promise<void> {
        this.setChunkDeletionGeneration(undefined);
        await this.stopObserving();
    }
}

/** Prepare replication against the checked identity of one owned CouchDB connection. */
class CouchDBGCConnectionPolicy implements CouchDBConnectionPolicy {
    readonly pushOptions = couchDBPushOptions();

    constructor(
        private readonly checked: CheckedConnection,
        private readonly log: LogFunction,
        private readonly isCollectionActive: CollectionActivity
    ) {}

    async prepareForReplication(): Promise<void> {
        const bindPosition = this.checked.bindGCPosition ?? NOOP_ASYNC;
        await bindPosition();
    }

    async prepareTransfer(context: CouchDBTransferPreparation): Promise<CouchDBTransferSession> {
        const { db: remote, gcRemoteId: remoteId } = this.checked;
        const local = context.localOwner.localDatabase;
        assertCollectionInactive(local, this.isCollectionActive);
        let controlRev: string | undefined;
        if (remoteId) {
            const state = await readGCTransferAdmission(
                context.localOwner, remote, remoteId, context.settings, this.log, this.isCollectionActive
            );
            if (state?.requiresCatchUp) {
                throw new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE);
            }
            controlRev = state?.control._rev;
        }
        // A Pull may still be running when another device first enrols the remote.
        const setChunkDeletionGeneration =
            context.mode === "pushOnly" ? NOOP_CHUNK_DELETION_GENERATION : attachChunkDeletionGate(remote);
        const confirmedPush =
            (await prepareGCConfirmedPush(local, remote, remoteId, controlRev, context.mode, context.log)) ?? NOOP_CONFIRMED_PUSH;
        const allowedGeneration =
            context.mode === "pushOnly" ? undefined : ((await readLocalGCPosition(local))?.lastAppliedGC ?? 0);
        assertCollectionInactive(local, this.isCollectionActive);
        return new CouchDBGCTransferSession(
            context, local, remote, remoteId, setChunkDeletionGeneration, allowedGeneration, confirmedPush
        );
    }
}

class CouchDBGCTransferCoordinator implements CouchDBTransferParticipant {

    constructor(
        private readonly replication: PeerSuspension,
        private readonly tidyChunks: ChunkCleanup,
        private readonly log: LogFunction,
        private readonly collection: CollectionOperations
    ) {}

    async prepareFetchConnection(
        connection: OwnedCouchDBConnection<EntryDoc>,
        settings: RemoteDBSettings,
        local?: PouchDB.Database<EntryDoc>,
        cursor?: { remoteId: string | undefined }
    ): Promise<void> {
        await verifyCouchDBGCAcceptance(connection, settings, local, "", cursor);
    }

    async assertFetchDatabase(local: PouchDB.Database<EntryDoc>, remoteId: string | undefined): Promise<void> {
        const position = await readLocalGCPosition(local);
        assertNoLocalGCReservation(position);
        if (isLocalGCPositionBound(position)) {
            assertLocalGCRemote(position, remoteId, await physicalDatabaseId(local));
        }
    }

    async prepareConnection(
        connection: OwnedCouchDBConnection<object>, settings: RemoteDBSettings,
        local: PouchDB.Database<EntryDoc> | undefined, deviceId: string
    ): Promise<CouchDBConnectionPolicy> {
        const checked = await verifyCouchDBGCAcceptance(connection, settings, local, deviceId);
        return new CouchDBGCConnectionPolicy(checked, this.log, this.collection.isCollectionActive);
    }

    applyCatchUp(request: CouchDBGCCatchUpRequest): Promise<boolean> {
        return performCatchUp(request, this.replication, this.tidyChunks, this.log, this.collection.isCollectionActive);
    }

    runCollection(request: GCCollectionRequest): Promise<GCCollectionResult> {
        return this.collection.runCollection(request);
    }

    async assertCanSendChunks(local?: PouchDB.Database, remote?: PouchDB.Database): Promise<void> {
        const localIsBound =
            local && (this.collection.isCollectionActive(local) || isLocalGCPositionBound(await readLocalGCPosition(local)));
        if (localIsBound || (remote && (await readCouchDBGCControl(remote)))) {
            throw new GCSettingsIncompatibleError(
                "Sending all chunks directly is unavailable when Coordinated GC is enabled."
            );
        }
    }
}

/** Adapt Coordinated GC admission and checkpointing to a normal CouchDB transfer. */
export function createCouchDBGCTransferParticipant(
    replication: PeerSuspension,
    tidyChunks: ChunkCleanup | undefined,
    log: LogFunction,
    collection: CollectionOperations = NOOP_COLLECTION
): CouchDBTransferParticipant {
    return new CouchDBGCTransferCoordinator(replication, tidyChunks ?? NOOP_ASYNC, log, collection);
}
