import { onAbort, throwIfAborted } from "@lib/common/cancellation.ts";
import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import type { EntryDoc, RemoteDBSettings } from "@lib/common/types.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import type { IRemoteService, IReplicationService } from "@lib/services/base/IService.ts";
import { collectUnsentGCChunkRefs } from "@lib/serviceFeatures/gcUnsentChunkRefs.ts";
import type { GCRetainedRefRequest } from "@lib/replication/GC/retainedRefs.ts";
import { readGCTransferPosition, runCouchDBGCCatchUp } from "./catchUp.ts";
import {
    GCLockConflictError,
    GCSettingsIncompatibleError,
    GCStateError,
} from "@lib/replication/GC/errors.ts";
import { suspendPeerTransports } from "@lib/replication/suspendPeerTransports.ts";
import type { OwnedCouchDBConnection } from "@lib/services/base/RemoteConnection.ts";
import {
    NOOP_COUCHDB_TRANSFER_PARTICIPANT,
    type CouchDBConnectionPolicy,
    type CouchDBTransferParticipant,
    type CouchDBReceivedBatchObserver,
} from "@lib/replication/couchdb/transferParticipant.ts";
import {
    assertLocalGCRemote,
    assertNoLocalGCReservation,
    isLocalGCPositionBound,
    readLocalGCPosition,
    type GCDeviceIdentity,
} from "@lib/replication/GC/localGenerationState.ts";
import { readCouchDBGCControl } from "./controlDocument.ts";
import { publishCouchDBGCPins } from "./pins.ts";
import {
    installChunkDeletionGate,
    enforceChunkDeletionGeneration,
    type SetChunkDeletionGeneration,
} from "./chunkDeletionGate.ts";
import { verifyCouchDBGCAcceptance, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import type { GCCollectionRequest, GCCollectionResult } from "./collector.ts";
import { scanLiveGCMetadata } from "./liveMetadata.ts";
import {
    assertCollectionInactive,
    CouchDBGCConnectionPolicy,
    createGCControlBatchObserver,
    type CollectionActivity,
} from "./transferPolicy.ts";

type Pull = PouchDB.Replication.Replication<EntryDoc>;
type NativePullProcessor = (
    pull: Pull,
    observer: CouchDBReceivedBatchObserver,
    signal?: AbortSignal
) => Promise<void>;
type PeerSuspension = Pick<IReplicationService, "suspendPeerTransport">;
type ChunkCleanup = (database: PouchDB.Database) => Promise<void>;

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

/** Create the connection-owned native Pull before installing its guard. */
function startCouchDBPull(
    local: PouchDB.Database<EntryDoc>,
    remote: PouchDB.Database<EntryDoc>,
    options: PouchDB.Replication.ReplicateOptions
): Pull {
    return local.replicate.from(remote, options);
}

/** Run the finite Pull while the generation guard admits exactly its repair target. */
export async function pullCatchUpGeneration(
    local: PouchDB.Database<EntryDoc>,
    remote: PouchDB.Database<EntryDoc>,
    options: PouchDB.Replication.SyncOptions,
    setChunkDeletionGeneration: SetChunkDeletionGeneration,
    target: number,
    processPull: (pull: Pull) => Promise<void>
) {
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

function assertCatchUpCurrent(
    owner: LiveSyncLocalDB,
    local: PouchDB.Database<EntryDoc>,
    signal: AbortSignal,
    isCollectionActive: CollectionActivity
): void {
    throwIfAborted(signal);
    if (owner.localDatabase !== local) {
        throw new GCLockConflictError("Coordinated GC Catch-up was interrupted.");
    }
    assertCollectionInactive(local, isCollectionActive);
}

async function collectCatchUpChunkRefs(request: GCRetainedRefRequest) {
    const { chunks } = await scanLiveGCMetadata(request.local);
    const pending = await collectUnsentGCChunkRefs(request);
    for (const id of pending.chunkIds) {
        chunks.add(id);
    }
    return chunks;
}

async function publishCatchUpPins(...args: Parameters<typeof publishCouchDBGCPins>): Promise<void> {
    try {
        await publishCouchDBGCPins(...args);
    } catch {
        // A failure in the Pin publication logger cannot undo the applied generation.
    }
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
    const requestSignal = request.signal;
    const closeSignal = localOwner.closeSignal;
    const detachRequest = requestSignal && onAbort(requestSignal, () => lifetime.abort(requestSignal.reason));
    const detachClose = onAbort(closeSignal, () => lifetime.abort(closeSignal.reason));
    const signal = lifetime.signal;
    const assertCurrent = () => assertCatchUpCurrent(localOwner, local, signal, isCollectionActive);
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
        const setChunkDeletionGeneration = installChunkDeletionGate(remote);
        const applied = await runCouchDBGCCatchUp({
            local, remote, remoteId, member, log, expectedControlRev, signal,
            useCoordinatedGC: settings.useCoordinatedGC,
            readChunksOnline: settings.readChunksOnline,
            useEden: settings.useEden,
            pauseP2P: () => suspendPeerTransports(replication),
            collectLocalNeededChunks: () => collectCatchUpChunkRefs({
                local, remote, remoteId,
                members: state.control.members,
                encrypted: settings.encrypt,
                pinCodec: PASS_THROUGH_TEXT_CODEC,
            }),
            runFinitePullOnly: (target) => {
                const observer = createGCControlBatchObserver(target);
                assertCurrent();
                return pullCatchUpGeneration(
                    local,
                    remote,
                    settings,
                    setChunkDeletionGeneration,
                    target,
                    (pull) => request.processPull(pull, observer, signal)
                );
            },
            afterGenerationApplied: () => tidyChunks(local),
            invalidateChunkCache: () => localOwner.managers.chunkManager.clearCaches(),
        });
        if (applied) {
            assertCurrent();
            await publishCatchUpPins(local, remote, remoteId, settings, request.getSecuritySeed, log);
        }
        return applied;
    } finally {
        detachRequest?.();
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
