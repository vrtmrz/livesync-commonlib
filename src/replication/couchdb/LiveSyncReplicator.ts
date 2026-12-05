import { sameGcLocalBinding, type GcLocalBinding } from "../GC/localBinding.ts";
import {
    receivedGCControlChange,
    stopForGCReadmission,
    watchGCControlChanges,
    type GCControlChangeNotification,
    type GCControlChangeWatch,
} from "./GC/controlChanges.ts";
import { isPositiveSafeInteger } from "@lib/common/utils.type.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { getUnencryptedContentRejectionMessage } from "@lib/replication/unencryptedContentMessages.ts";
import {
    getUnencryptedContentRejection,
    isUnencryptedContentRejectedError,
} from "@lib/replication/UnencryptedContentRejectedError.ts";
import { UnsupportedEncryptedDocumentFormatError } from "@lib/replication/UnsupportedEncryptedDocumentFormatError.ts";
import type PouchDB from "pouchdb-core";
import type { CouchDBReplicationProgress, ReplicationStatics } from "@lib/common/models/shared.definition.ts";
import { observeReplicationProgress } from "./replicationProgress.ts";
import {
    type EntryDoc,
    type EntryMilestoneInfo,
    VER,
    MILESTONE_DOCID,
    NODEINFO_DOCID,
    type EntryNodeInfo,
    type ChunkVersionRange,
    type RemoteDBSettings,
    type EntryLeaf,
    REPLICATION_BUSY_TIMEOUT,
    LOG_LEVEL_INFO,
    type LOG_LEVEL,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    DEVICE_ID_PREFERRED,
    type DocumentID,
    type TweakValues,
    type CouchDBCredentials,
    type SyncParameters,
    type DatabaseEntry,
    DOCID_SYNC_PARAMETERS,
    DEFAULT_SYNC_PARAMETERS,
    ProtocolVersions,
    type NodeData,
    type DeviceInfo,
    RemotePreferredTweakNotConfiguredReasons,
    type RemotePreferredTweakResult,
    RemotePreferredTweakStatuses,
    type TweakAssessment,
} from "@lib/common/types.ts";
import {
    resolveWithIgnoreKnownError,
    globalConcurrencyController,
    wrapException,
    sizeToHumanReadable,
    arrayToChunkedArray,
    parseHeaderValues,
} from "@lib/common/utils.ts";
import { checkRemoteVersion, countCompromisedChunks, declareRemoteFeatures } from "@lib/pouchdb/negotiation.ts";
import { requiredRemoteFeatures, usesEncryptedInternalMetadata } from "@lib/pouchdb/remoteFeatureCompatibility.ts";
import { assessRemoteDocumentIds } from "@lib/pouchdb/remoteIdCompatibility.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { preprocessOutgoing } from "@lib/pouchdb/encryption.ts";
import { prepareInitialFetchFastForward } from "./fastForward.ts";
import type { InitialFetchFastForwardResource } from "../RemoteResource.ts";
import { ContentReadError, LiveSyncError, RemoteRequestError } from "@lib/common/LSError.ts";

import {
    ensureDatabaseIsCompatible,
    ensureRemoteIsCompatible,
    getEffectiveTweakValues,
} from "@lib/pouchdb/LiveSyncDBFunctions.ts";
import {
    LiveSyncAbstractReplicator,
    type LiveSyncReplicatorEnv,
    type RemoteDBStatus,
    type SecuritySeedPreparationResult,
} from "@lib/replication/LiveSyncAbstractReplicator.ts";
import { shareRunningResult } from "octagonal-wheels/concurrency/lock";
import { promiseWithResolvers, type PromiseWithResolvers } from "octagonal-wheels/promises";
import { Semaphore } from "octagonal-wheels/concurrency/semaphore";
import { Trench } from "octagonal-wheels/memory/memutil";
import { StreamInbox } from "octagonal-wheels/bureau/StreamInbox";
import {
    clearHandlers,
    createSyncParamsHanderForServer,
    SyncParamsFetchError,
    SyncParamsNotFoundError,
    SyncParamsUpdateError,
} from "@lib/replication/SyncParamsHandler.ts";
import { compatGlobal } from "@lib/common/coreEnvFunctions.ts";
import type {
    CouchDBConnectionOpenResult,
    OwnedCouchDBConnection,
    RemoteConnectionOpenOptions,
} from "@lib/services/base/RemoteConnection.ts";
import type { IPathService, IRemoteService } from "@lib/services/base/IService.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import {
    CENTRAL_COMPATIBILITY_ACCEPTED,
    CENTRAL_COMPATIBILITY_NOT_ASSESSED,
    CENTRAL_COMPATIBILITY_REJECTION_REASONS,
    centralCompatibilityRejected,
    centralCompatibilityRecoveryHint,
    type CentralCompatibilityDecision,
    type CentralCompatibilityDecisionRecorder,
} from "@lib/replication/CentralCompatibility.ts";
import {
    outcomeFromFiniteOpenReplication,
    replicationBlocked,
    replicationFailed,
    type ContinuousReplicationNetworkFailure,
    type ContinuousReplicationStartResult,
    type ReplicationOutcome,
} from "@lib/replication/ReplicatorProvider.ts";
import {
    getReplicationNetworkFailure,
    OneShotConnectivityPreflightTimeoutError,
    ReplicationNetworkError,
} from "@lib/replication/remoteTransportFailure.ts";
import {
    forgetJoinedDevice as forgetJoinedDeviceFromStore,
    projectJoinedDevices,
    type ForgetJoinedDeviceResult,
    type JoinedDevicesSnapshot,
    type JoinedDevicesStore,
} from "@lib/replication/joinedDevices.ts";
import { Sha256 } from "@aws-crypto/sha256-js";
import { base64ToArrayBufferInternalBrowser, uint8ArrayToHexString } from "@lib/string_and_binary/convert.ts";
import {
    isMissingDeviceAgreementControl,
    projectDeviceAgreementAuthority,
    type DeviceAgreementProjectionMode,
} from "./GC/deviceAgreementAuthority.ts";
import {
    cancelCouchDBGcBatch,
    collectCouchDBGcBatch,
    enrolCouchDBGc as enrolCouchDBGcControl,
    releaseCouchDBGcRecovery,
    rejoinCouchDBGcDevice,
    removeCouchDBGcDevice,
    requestCouchDBGcChunkRepair,
    restoreCouchDBGcChunk,
    resumeCouchDBGcBatch,
    serviceCouchDBGcRepairs,
    writeCouchDBGcControl,
    type CouchDBGcCancelRequest,
    type CouchDBGcChunkRestoreRequest,
    type CouchDBGcCollectionRequest,
    type CouchDBGcContext,
    type CouchDBGcEnrolmentRequest,
    type CouchDBGcEnrolmentResult,
    type CouchDBGCProviderCapabilities,
    type CouchDBGcManagement,
    type CouchDBGcMembershipContext,
    type CouchDBGcMembershipSnapshot,
    type CouchDBGcRejoinDeviceRequest,
    type CouchDBGcReleaseRequest,
    type CouchDBGcRemoveDeviceRequest,
    type CouchDBGcResumeRequest,
} from "./GC/management.ts";
import type { DeviceSyncSummarySession, DeviceSyncSummaryStore } from "./GC/deviceSyncSummary.ts";
import { createGcChunkVerifier } from "./GC/chunkRepair.ts";
import { createGcCollectorRecoveryStore } from "./GC/collectorRecovery.ts";
import { createVaultRemoteLocalDocuments, type RemoteDocumentOptions } from "./remoteLocalDocument.ts";
import {
    initialiseGcFreshFetchPosition,
    planGcGeneration,
    readGcLocalState,
    reserveGCGeneration,
    writeGcLocalState,
} from "./GC/generationState.ts";
import { readPhysicalGCPosition } from "../GC/localGCPosition.ts";
import { withP2PPausedForGC } from "../GC/peerPause.ts";
import {
    checkGcFreshFetchScope,
    completeGcFreshFetch,
    getGcFreshFetchState,
    type CouchDBGcFreshFetchScope,
    type CouchDBGcFreshFetchState,
} from "./GC/freshFetch.ts";
import {
    CouchDBGCTransferBlockedError,
    GcAdmissionChangedError,
    excludesGCControl,
    projectGcAuthority,
    readGcControlRows,
    requireCouchDBGCFullPull,
    requireCouchDBGCPhysicalBinding,
    requiresGCControlPushFilter,
} from "./GC/transferAdmission.ts";
import { prepareGcTransfer } from "./GC/outgoingReplication.ts";

export type { OwnedCouchDBConnection, RemoteConnectionOpenOptions } from "@lib/services/base/RemoteConnection.ts";

const currentVersionRange: ChunkVersionRange = {
    min: 0,
    max: 2400,
    current: 2,
};

const selectorOnDemandPull = { selector: { type: { $ne: "leaf" } } };
const DEFAULT_ONE_SHOT_CONNECTIVITY_TIMEOUT_MS = 60_000;
const ONE_SHOT_REPLICATION_ALREADY_RUNNING = Symbol("one-shot-replication-already-running");
const SECURITY_SEED_BYTES = 32;

type DeviceSyncSummaryDocument = DatabaseEntry & { payload: unknown };
type IdentifiedDatabase = PouchDB.Database<EntryDoc> & { id(): Promise<string> };

type GCConnectionAdmissionOptions = {
    mode?: DeviceAgreementProjectionMode;
    controlRows?: readonly unknown[];
    compatibility?: { setting: RemoteDBSettings; gcOperation?: true };
};
type PreparedGcTransfer = {
    target: PouchDB.Database<EntryDoc>;
    remoteId?: string;
    controlRevision?: string | null;
    pullCompleted?: true;
    checkFreshFetch?: () => Promise<string | null>;
};

function createDeviceSyncSummaryStore(
    documents: ReturnType<typeof createVaultRemoteLocalDocuments>,
    checkSnapshot: () => void,
    checkCurrent: () => Promise<void>
): DeviceSyncSummaryStore {
    return {
        read: async (id) => {
            const doc = await documents.read<DeviceSyncSummaryDocument>(id);
            if (!doc) {
                return undefined;
            }
            if (!Object.hasOwn(doc, "payload")) {
                throw new Error("The Device Sync Summary document has no payload.");
            }
            return { payload: doc.payload, rev: doc._rev };
        },
        prepare: async (id, payload, rev) => {
            checkSnapshot();
            const doc: DeviceSyncSummaryDocument = { _id: id as DocumentID, _rev: rev, payload };
            const prepared = await documents.prepare(doc);
            return {
                bytes: prepared.bytes,
                write: async () => {
                    await checkCurrent();
                    if (!(await prepared.write()).ok) {
                        throw new Error("The remote Device Sync Summary document was not stored.");
                    }
                },
            };
        },
        remove: async (id, rev) => {
            await checkCurrent();
            await documents.remove(id, rev);
        },
    };
}

function remoteSummaryInstanceId(databaseId: string, milestoneCreated: number): string {
    const hash = new Sha256();
    hash.update(JSON.stringify([databaseId, milestoneCreated]));
    return uint8ArrayToHexString(hash.digestSync());
}

function assertSummaryWriteAdmission(milestone: EntryMilestoneInfo, deviceId: string): void {
    const joined = projectJoinedDevices(milestone);
    const participant = joined.devices.find(({ id }) => id === deviceId);
    if (!participant || (joined.locked && !participant.accepted)) {
        throw new Error("The local device is not admitted to write a Device Sync Summary.");
    }
}

function assertSummaryReadmissionOpen(milestone: EntryMilestoneInfo): void {
    if (milestone.locked !== false) {
        throw new Error("The remote is locked for Device Sync Summary readmission.");
    }
}

function agreementMilestoneDeviceIds(milestone: EntryMilestoneInfo): readonly string[] {
    const { accepted_nodes, node_info, node_chunk_info, tweak_values } = milestone;
    const rosterMaps = [node_info, node_chunk_info, tweak_values];
    if (
        milestone._id !== MILESTONE_DOCID ||
        !Array.isArray(accepted_nodes) ||
        !accepted_nodes.every((id) => typeof id === "string" && id.trim().length > 0) ||
        !rosterMaps.every(
            (map) =>
                map === undefined ||
                (typeof map === "object" &&
                    map !== null &&
                    !Array.isArray(map) &&
                    Object.keys(map).every((id) => id.trim().length > 0))
        )
    ) {
        throw new Error("The remote Milestone roster is unavailable.");
    }
    return projectJoinedDevices(milestone).devices.map(({ id }) => id);
}

type SyncProcessingResult =
    | "DONE"
    | "NEED_RETRY"
    | "NEED_RESURRECT"
    | "FAILED"
    | "CANCELLED"
    | UnsupportedEncryptedDocumentFormatError;
type SyncTransferResult =
    | { readonly action: "DONE" | "NEED_RESURRECT" | "CANCELLED" }
    | { readonly action: "FAILED" | "NEED_RETRY"; readonly networkFailure?: ContinuousReplicationNetworkFailure }
    | UnsupportedEncryptedDocumentFormatError;
type CouchDBReplicationFailure = Extract<ContinuousReplicationStartResult, { status: "failed" }> & {
    blockedByGC?: CouchDBGCTransferBlockedError;
};
type OneShotReplicationExecution =
    | true
    | CouchDBReplicationFailure
    | UnsupportedEncryptedDocumentFormatError
    | typeof ONE_SHOT_REPLICATION_ALREADY_RUNNING;
type OneShotReplicationStep = OneShotReplicationExecution | (() => Promise<OneShotReplicationExecution>);
type ContinuousExecution = true | CouchDBReplicationFailure;
type ContinuousStep = ContinuousExecution | (() => Promise<ContinuousExecution>);

type SettleContinuousStart = (result: ContinuousReplicationStartResult) => void;

const COUCHDB_REPLICATION_FAILED = { status: "failed" } as const;

/** Release the GC write gate and the connection before retrying the whole transfer. */
class GCTransitionPullRetry extends Error {
    constructor(readonly networkFailure?: ContinuousReplicationNetworkFailure) {
        super("The Pull required to apply the Coordinated GC generation needs smaller batches.");
    }
}

function couchDBReplicationFailure(
    networkFailure: ContinuousReplicationNetworkFailure | undefined
): CouchDBReplicationFailure {
    return networkFailure ? { status: "failed", networkFailure } : COUCHDB_REPLICATION_FAILED;
}

function couchDBReplicationFailureFromError(error: unknown): CouchDBReplicationFailure {
    if (error instanceof CouchDBGCTransferBlockedError) {
        return { status: "failed", blockedByGC: error };
    }
    return couchDBReplicationFailure(getReplicationNetworkFailure(error));
}

// eslint-disable-next-line
type EventParamArray<T extends {}> =
    | ["change", PouchDB.Replication.SyncResult<T>]
    | ["change", PouchDB.Replication.ReplicationResult<T>]
    | ["active"]
    | ["complete", PouchDB.Replication.SyncResultComplete<T>]
    | ["complete", PouchDB.Replication.ReplicationResultComplete<T>]
    | ["error", unknown]
    | ["denied", unknown]
    | ["paused", unknown]
    | ["reconnect", unknown]
    | ["gc-control-watch-error", unknown]
    | ["finally"];

async function* genReplication(
    s: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>,
    signal: AbortSignal,
    log: LogFunction,
    managedGcSession = false,
    gcControlChangeNotification?: Promise<GCControlChangeNotification>
) {
    const inbox = new StreamInbox<EventParamArray<EntryDoc>>({ capacity: 10000 });
    const push = function (e: EventParamArray<EntryDoc>) {
        if (signal.aborted || inbox.isClosed) return;
        if (inbox.post(e)) return;
        log(`Replication event queue is full: ${e[0]}`, LOG_LEVEL_VERBOSE);
        if (
            e[0] === "error" ||
            e[0] === "denied" ||
            e[0] === "reconnect" ||
            e[0] === "gc-control-watch-error"
        ) {
            inbox.error(e[1]);
        } else if (e[0] === "complete" || e[0] === "finally") {
            inbox.close();
        }
    };
    let reconnectRequested = false;
    const requestManagedReconnect = (error: unknown) => {
        if (!managedGcSession || error === undefined || reconnectRequested) return;
        reconnectRequested = true;
        push(["reconnect", error]);
    };

    //@ts-ignore
    void s.on("complete", (result) => push(["complete", result]));
    //@ts-ignore
    void s.on("change", (result) => push(["change", result]));
    void s.on("active", () => push(["active"]));
    void s.on("denied", (err) => push(["denied", err]));
    void s.on("error", (err) => push(["error", err]));
    void s.on("paused", (err) => {
        push(["paused", err]);
        requestManagedReconnect(err);
    });
    const childReplications = s as unknown as {
        pull?: PouchDB.Replication.Replication<EntryDoc>;
        push?: PouchDB.Replication.Replication<EntryDoc>;
    };
    const reconnectSources: PouchDB.Replication.Replication<EntryDoc>[] = [];
    if (managedGcSession) {
        for (const source of [childReplications.pull, childReplications.push]) {
            if (!source || source === s) continue;
            source.addListener("paused", requestManagedReconnect);
            reconnectSources.push(source);
        }
    }
    // With retries enabled, PouchDB emits requestError before pausing. The
    // combined Sync may only forward the pause after both directions pause,
    // so managed sessions also observe their public child pause events above.
    const requestSource = childReplications.pull ?? s;
    let policyFailureReported = false;
    const onRequestError = (error: unknown) => {
        if (policyFailureReported) return;
        if (!isUnencryptedContentRejectedError(error) && !UnsupportedEncryptedDocumentFormatError.findIn(error)) return;
        policyFailureReported = true;
        push(["error", error]);
    };
    requestSource.addListener("requestError", onRequestError);
    if (gcControlChangeNotification) {
        void gcControlChangeNotification.then((notification) => {
            if (notification.kind === "changed") {
                push(["reconnect", new Error("The CouchDB garbage-collection control changed during push.")]);
            } else {
                push(["gc-control-watch-error", notification.error]);
            }
        });
    }
    void s.then(() => push(["finally"])).catch(() => push(["finally"]));
    const onAbort = () => inbox.close();
    signal.addEventListener("abort", onAbort, { once: true });

    try {
        const reader = inbox.readable.getReader();
        while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            yield value;
        }
    } catch (ex) {
        if (ex instanceof Error && ex.name == "AbortError") {
            log(`Replication aborted`, LOG_LEVEL_VERBOSE);
        } else {
            throw ex;
        }
    } finally {
        signal.removeEventListener("abort", onAbort);
        requestSource.removeListener("requestError", onRequestError);
        for (const source of reconnectSources) {
            source.removeListener("paused", requestManagedReconnect);
        }
        s.cancel();
        inbox.close();
    }
}

/**
 * Compatibility constructor environment for the CouchDB Replicator facade.
 *
 * CouchDB needs the host path service for remote ID checks and adds the
 * bounded one-shot preflight policy. Active-provider capabilities remain separate.
 */
export interface LiveSyncCouchDBReplicatorEnv extends LiveSyncReplicatorEnv {
    services: LiveSyncReplicatorEnv["services"] & { path: IPathService };
    /** Internal injection point for the bounded one-shot connectivity preflight. */
    oneShotConnectivityTimeoutMs?: number;
}

/**
 * An owned CouchDB connection which has passed LiveSync's compatibility checks
 * and carries the options required to start replication.
 *
 * @remarks
 * The caller must transfer ownership or call
 * {@link OwnedCouchDBConnection.close}.
 * The connection retains the same `close()` implementation while compatibility
 * checks add replication options to it.
 */
export interface CouchDBReplicationConnection extends OwnedCouchDBConnection<EntryDoc> {
    /** Base options shared by finite and continuous replication. */
    readonly syncOptionBase: PouchDB.Replication.SyncOptions;

    /** Options selected for the requested finite or continuous replication. */
    readonly syncOption: PouchDB.Replication.SyncOptions;
}

export class LiveSyncCouchDBReplicator extends LiveSyncAbstractReplicator implements CouchDBGcManagement {
    declare env: LiveSyncCouchDBReplicatorEnv;

    readonly couchDBGC: CouchDBGCProviderCapabilities = {
        management: this,
        deviceManagement: this,
        deviceSyncSummary: this,
        freshFetch: this,
    };

    /**
     * Keep Continuous ownership visible before CouchDB has created its live
     * controller, so a stop request cannot be lost during catch-up.
     */
    private continuousTask: Promise<boolean> | undefined;
    private continuousStart: PromiseWithResolvers<ContinuousReplicationStartResult> | undefined;
    private continuousStopWaiter: Promise<void> | undefined;
    private continuousStopRequested = false;
    private continuousPhase?: "catch-up" | "continuous";
    private couchDBProgress?: CouchDBReplicationProgress;

    protected override getReplicationStatics(): ReplicationStatics {
        return {
            ...super.getReplicationStatics(),
            ...(this.couchDBProgress ? { couchDB: this.couchDBProgress } : {}),
        };
    }

    private publishPreparationPhase(phase: "catch-up" | "continuous") {
        this.continuousPhase = phase;
        this.couchDBProgress = { phase };
        this.updateInfo();
    }

    private finishReplicationProgress() {
        if (!this.couchDBProgress || this.couchDBProgress.phase === "idle") return;
        this.couchDBProgress = { ...this.couchDBProgress, phase: "idle" };
        this.updateInfo();
    }

    isMobile() {
        return this.env.services.API.isMobile();
    }

    constructor(env: LiveSyncCouchDBReplicatorEnv) {
        super(env);
        this.env = env;
    }

    private log(message: unknown, level: LOG_LEVEL = LOG_LEVEL_INFO, key = ""): void {
        this.env.services.API.addLog(message, level, key);
    }

    /** Own the checkpoint handoff for one fresh, suspended Fast Fetch only. */
    createInitialFetchFastForwardResource(setting: RemoteDBSettings): InitialFetchFastForwardResource {
        const snapshot = { ...setting };
        const identity = (value: RemoteDBSettings) =>
            JSON.stringify([
                value.couchDB_URI,
                value.couchDB_DBNAME,
                value.couchDB_USER,
                value.couchDB_PASSWORD,
                value.couchDB_CustomHeaders,
                value.useJWT,
                value.jwtAlgorithm,
                value.jwtKey,
                value.jwtExpDuration,
                value.jwtKid,
                value.jwtSub,
                value.encrypt,
                value.passphrase,
                value.E2EEAlgorithm,
                value.encrypt === true && value.acceptUnencryptedContent === true,
                value.enableCompression,
                value.pathNormalizationVersion,
                value.readChunksOnline,
                value.useRequestAPI,
                value.useCouchDBCacheControlHeadersOnly === true,
            ]);
        const binding = identity(snapshot);
        let connection: OwnedCouchDBConnection<EntryDoc> | undefined;
        let prepared = false;
        let disposed = false;
        return {
            prepare: async () => {
                if (prepared || disposed) return undefined;
                prepared = true;
                if (this.currentSettings.doNotSuspendOnFetching || snapshot.useRequestAPI) return undefined;
                const local = this.rawDatabase;
                const isCurrent = () =>
                    !disposed &&
                    this.rawDatabase === local &&
                    this.currentSettings.suspendFileWatching &&
                    this.currentSettings.suspendParseReplicationResult &&
                    identity(this.currentSettings) === binding;
                if (!isCurrent()) return undefined;
                const openedConnection = await this.openOwnedConnection<EntryDoc>(snapshot);
                if (disposed) {
                    await openedConnection.close();
                    return undefined;
                }
                connection = openedConnection;
                return await prepareInitialFetchFastForward(
                    local,
                    connection.db,
                    {
                        push: {},
                        ...(snapshot.readChunksOnline ? { pull: { ...selectorOnDemandPull } } : {}),
                    },
                    isCurrent
                );
            },
            dispose: async () => {
                if (disposed) return;
                disposed = true;
                if (connection) await connection.close();
            },
        };
    }

    getInitialSyncParameters(setting: RemoteDBSettings): Promise<SyncParameters> {
        // TODO: Switch to select protocolVersion based on the setting.
        return Promise.resolve({
            ...DEFAULT_SYNC_PARAMETERS,
            protocolVersion: ProtocolVersions.ADVANCED_E2EE,
        } satisfies SyncParameters);
    }

    async getSyncParameters(setting: RemoteDBSettings): Promise<SyncParameters> {
        try {
            const downloadedSyncParams = await this.fetchRemoteDocument<SyncParameters>(setting, DOCID_SYNC_PARAMETERS);
            if (!downloadedSyncParams) {
                throw new SyncParamsNotFoundError(`Sync parameters not found on remote server`);
            }
            return downloadedSyncParams;
        } catch (ex) {
            this.log(`Could not retrieve remote sync parameters`, LOG_LEVEL_INFO);
            throw SyncParamsFetchError.fromError(ex);
        }
    }
    async putSyncParameters(setting: RemoteDBSettings, params: SyncParameters): Promise<boolean> {
        try {
            const ret = await this.putRemoteDocument<SyncParameters>(setting, params);
            if (ret.ok) {
                return true;
            } else {
                throw new SyncParamsUpdateError(`Could not store remote sync parameters: ${JSON.stringify(ret)}`);
            }
        } catch (ex) {
            this.log(`Could not store remote sync parameters`, LOG_LEVEL_INFO);
            throw SyncParamsUpdateError.fromError(ex);
        }
    }

    async getReplicationPBKDF2Salt(setting: RemoteDBSettings, refresh?: boolean): Promise<Uint8Array<ArrayBuffer>> {
        const server = `${setting.couchDB_URI.replace(/\/+$/, "")}/${setting.couchDB_DBNAME}`;
        const manager = createSyncParamsHanderForServer(server, {
            put: (params: SyncParameters) => this.putSyncParameters(setting, params),
            get: () => this.getSyncParameters(setting),
            create: () => this.getInitialSyncParameters(setting),
        });
        return await manager.getPBKDF2Salt(refresh);
    }

    async migrate(from: number, to: number): Promise<boolean> {
        this.log(`Database updated from ${from} to ${to}`, LOG_LEVEL_NOTICE);
        // no op now,
        return Promise.resolve(true);
    }

    /** Abort only the active controller; internal transitions must not await their own task. */
    private abortController(): void {
        this.controller?.abort();
        this.controller = undefined;
    }

    /**
     * Request cancellation of the current transfer and share the tracked
     * Continuous settlement when startup has not created a controller yet.
     */
    terminateSync(): Promise<void> {
        const task = this.continuousTask;
        if (task) {
            this.continuousStopRequested = true;
            this.continuousStart?.resolve({ status: "cancelled" });
        }
        this.abortController();
        this.finishReplicationProgress();
        if (!task) {
            return Promise.resolve();
        }
        return (this.continuousStopWaiter ??= task.then<void, void>(
            (): void => undefined,
            (): void => undefined
        ));
    }

    async openReplication(
        setting: RemoteDBSettings,
        keepAlive: boolean,
        showResult: boolean,
        ignoreCleanLock: boolean
    ) {
        if (!this.nodeid) return false;
        if (keepAlive) {
            // Continuous work is tracked by the provider, but must not retain
            // the service's publication reservation for its whole lifetime.
            void this.openContinuousReplication(setting, showResult, false);
        } else {
            return this.openOneShotReplication(setting, showResult, false, "sync", ignoreCleanLock);
        }
    }

    async startContinuousReplication(setting: RemoteDBSettings, onStartSettled: SettleContinuousStart) {
        if (!this.nodeid) return false;
        void this.openContinuousReplication(setting, false, false, onStartSettled);
    }

    /**
     * Run one finite CouchDB attempt and retain only its own compatibility result.
     *
     * The decision is stack-local. A transport failure before assessment has no
     * recovery hint, and a rejected assessment cannot leak into a later attempt.
     */
    async openOneShotReplicationWithOutcome(
        setting: RemoteDBSettings,
        showResult: boolean,
        ignoreCleanLock = false
    ): Promise<ReplicationOutcome> {
        return await this.runOneShotReplicationWithOutcome(setting, showResult, "sync", ignoreCleanLock);
    }

    /** Capture the compatibility decision made by this exact directional connection. */
    private async runOneShotReplicationWithOutcome(
        setting: RemoteDBSettings,
        showResult: boolean,
        syncMode: "sync" | "pullOnly" | "pushOnly",
        ignoreCleanLock = false
    ): Promise<ReplicationOutcome> {
        let decision: CentralCompatibilityDecision = CENTRAL_COMPATIBILITY_NOT_ASSESSED;
        const recordDecision: CentralCompatibilityDecisionRecorder = (next) => {
            decision = next;
        };
        try {
            const result = await this.runOneShotReplication(
                setting,
                showResult,
                false,
                syncMode,
                ignoreCleanLock,
                recordDecision
            );
            if (result === ONE_SHOT_REPLICATION_ALREADY_RUNNING) {
                // A joining request owns neither the transfer nor its retry or
                // resurrection continuation. CLI success and exit codes depend
                // on completed outcomes, although normal CLI orchestration starts
                // only one OneShot at a time; this protects overlap with other work.
                return replicationBlocked("replication-in-progress");
            }
            if (result instanceof UnsupportedEncryptedDocumentFormatError) {
                return replicationFailed(result);
            }
            if (result !== true && result.blockedByGC) {
                return replicationFailed(result.blockedByGC);
            }
            return outcomeFromFiniteOpenReplication(result === true, centralCompatibilityRecoveryHint(decision));
        } catch (error) {
            return replicationFailed(error, centralCompatibilityRecoveryHint(decision));
        }
    }
    replicationActivated(showResult: boolean) {
        this.syncStatus = "CONNECTED";
        this.updateInfo();
        this.log("Replication activated", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "sync");
    }
    async replicationChangeDetected(
        e: PouchDB.Replication.SyncResult<EntryDoc>,
        showResult: boolean,
        docSentOnStart: number,
        docArrivedOnStart: number
    ) {
        try {
            if (e.direction == "pull") {
                await this.env.services.replication.parseSynchroniseResult(e.change.docs);
                this.docArrived += e.change.docs.length;
            } else {
                this.docSent += e.change.docs.length;
            }
            if (showResult) {
                const maxPullSeq = this.maxPullSeq;
                const maxPushSeq = this.maxPushSeq;
                const lastSyncPullSeq = this.lastSyncPullSeq;
                const lastSyncPushSeq = this.lastSyncPushSeq;
                const pushLast =
                    lastSyncPushSeq == 0
                        ? ""
                        : lastSyncPushSeq >= maxPushSeq
                          ? " (LIVE)"
                          : ` (${maxPushSeq - lastSyncPushSeq})`;
                const pullLast =
                    lastSyncPullSeq == 0
                        ? ""
                        : lastSyncPullSeq >= maxPullSeq
                          ? " (LIVE)"
                          : ` (${maxPullSeq - lastSyncPullSeq})`;
                this.log(
                    `↑${this.docSent - docSentOnStart}${pushLast} ↓${this.docArrived - docArrivedOnStart}${pullLast}`,
                    LOG_LEVEL_NOTICE,
                    "sync"
                );
            }
            this.updateInfo();
        } catch (ex) {
            this.log("Replication callback error", LOG_LEVEL_NOTICE, "sync");
            this.log(ex, LOG_LEVEL_VERBOSE);
            //
        }
    }
    replicationCompleted(showResult: boolean) {
        this.syncStatus = "COMPLETED";
        this.updateInfo();
        this.log("Replication completed", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, showResult ? "sync" : "");
        this.abortController();
    }
    replicationDenied(e: unknown) {
        this.syncStatus = "ERRORED";
        this.updateInfo();
        this.abortController();
        this.log("Replication denied", LOG_LEVEL_NOTICE, "sync");
        this.log(e, LOG_LEVEL_VERBOSE);
    }
    /** Ask the current owner to inspect ambiguous managed-operation failures without joining its drain. */
    private requestCurrentDatabaseInspection(error: unknown, database: LiveSyncLocalDB | null | undefined): void {
        if (
            error instanceof RemoteRequestError ||
            getReplicationNetworkFailure(error) ||
            (error instanceof ContentReadError && !error.failure.resources.includes("local-database"))
        ) {
            return;
        }
        const service = this.env.services.database;
        if (!database || service?.localDatabaseDirect !== database || !service.onLocalDatabaseError) {
            return;
        }
        // The failed replication must settle before recovery can drain it.
        void Promise.resolve()
            .then(() => {
                if (service.localDatabaseDirect === database) {
                    return service.onLocalDatabaseError(database, error);
                }
            })
            .catch((failure: unknown) => {
                this.log("Could not request current database inspection after replication failed.", LOG_LEVEL_VERBOSE);
                this.log(failure, LOG_LEVEL_VERBOSE);
            });
    }

    /** Report only the captured local read; recovery must not join the operation it drains. */
    private async readLocalDatabase<T>(
        database: LiveSyncLocalDB,
        operation: (pouch: PouchDB.Database<EntryDoc>) => Promise<T>
    ): Promise<T> {
        try {
            return await database.readFromDatabase(operation);
        } catch (error) {
            if (!isErrorOfMissingDoc(error)) this.requestCurrentDatabaseInspection(error, database);
            throw error;
        }
    }

    replicationErrored(e: unknown, database?: LiveSyncLocalDB | null) {
        this.syncStatus = "ERRORED";
        this.abortController();
        this.updateInfo();
        if (isUnencryptedContentRejectedError(e)) {
            this.log(getUnencryptedContentRejectionMessage("replication"), LOG_LEVEL_NOTICE, "sync");
            const rejection = getUnencryptedContentRejection(e);
            if (rejection) {
                this.log(
                    `CouchDB replication rejected ${rejection.contentKind}: ${rejection.documentId}`,
                    LOG_LEVEL_VERBOSE
                );
            }
            return;
        }
        if (!(e instanceof UnsupportedEncryptedDocumentFormatError)) {
            this.requestCurrentDatabaseInspection(e, database);
        }
        this.log("Replication error", LOG_LEVEL_NOTICE, "sync");
        this.log(e, LOG_LEVEL_VERBOSE);
    }
    replicationPaused() {
        this.syncStatus = "PAUSED";
        this.updateInfo();
        this.log("Replication paused", LOG_LEVEL_VERBOSE, "sync");
    }

    async processSync(
        syncHandler: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>,
        showResult: boolean,
        docSentOnStart: number,
        docArrivedOnStart: number,
        syncMode: "sync" | "pullOnly" | "pushOnly",
        retrying: boolean,
        reportCancelledAsDone = true,
        gcControlRevision?: string | null,
        gcControlChangeNotification?: Promise<GCControlChangeNotification>
    ): Promise<SyncProcessingResult> {
        const outcome = await this.runSyncTransfer(
            syncHandler,
            showResult,
            docSentOnStart,
            docArrivedOnStart,
            syncMode,
            retrying,
            reportCancelledAsDone,
            gcControlRevision,
            gcControlChangeNotification
        );
        return outcome instanceof UnsupportedEncryptedDocumentFormatError ? outcome : outcome.action;
    }

    private async processSyncWithOutcome(
        ...args: Parameters<LiveSyncCouchDBReplicator["processSync"]>
    ): Promise<SyncTransferResult> {
        if (this.processSync !== LiveSyncCouchDBReplicator.prototype.processSync) {
            const outcome = await this.processSync(...args);
            return outcome instanceof UnsupportedEncryptedDocumentFormatError ? outcome : { action: outcome };
        }
        return await this.runSyncTransfer(...args);
    }

    private async runSyncTransfer(
        syncHandler: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>,
        showResult: boolean,
        docSentOnStart: number,
        docArrivedOnStart: number,
        syncMode: "sync" | "pullOnly" | "pushOnly",
        retrying: boolean,
        reportCancelledAsDone = true,
        gcControlRevision?: string | null,
        gcControlChangeNotification?: Promise<GCControlChangeNotification>
    ): Promise<SyncTransferResult> {
        const databaseOwner = this.env.services.database?.localDatabaseDirect;
        const controller = new AbortController();
        if (this.controller) {
            this.controller.abort();
        }
        this.controller = controller;
        const progress = observeReplicationProgress(
            syncHandler,
            syncMode,
            this.continuousPhase ?? "one-shot",
            controller.signal,
            (snapshot) => {
                if (this.controller !== controller) return;
                this.couchDBProgress = snapshot;
                this.updateInfo();
            }
        );
        const gen = genReplication(
            syncHandler,
            controller.signal,
            this.log.bind(this),
            typeof gcControlRevision === "string",
            gcControlChangeNotification
        );
        let pauseReported = false;
        try {
            for await (const [type, e] of gen) {
                // Pacing replication.
                const releaser = await globalConcurrencyController.tryAcquire(1, REPLICATION_BUSY_TIMEOUT);
                if (releaser === false) {
                    this.log("Replication stopped for busy.", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "sync");
                    return { action: "FAILED" };
                }
                releaser();
                if (controller.signal.aborted || this.controller !== controller) break;
                switch (type) {
                    case "change":
                        if ("direction" in e) {
                            if (e.direction == "pull") {
                                this.lastSyncPullSeq = Number(`${e.change.last_seq}`.split("-")[0]);
                                if (receivedGCControlChange(gcControlRevision, e.change.docs)) {
                                    return await stopForGCReadmission(syncHandler);
                                }
                            } else {
                                this.lastSyncPushSeq = Number(`${e.change.last_seq}`.split("-")[0]);
                            }
                            await this.replicationChangeDetected(e, showResult, docSentOnStart, docArrivedOnStart);
                        } else {
                            if (syncMode == "pullOnly") {
                                this.lastSyncPullSeq = Number(`${e.last_seq}`.split("-")[0]);
                                if (receivedGCControlChange(gcControlRevision, e.docs)) {
                                    return await stopForGCReadmission(syncHandler);
                                }
                                await this.replicationChangeDetected(
                                    { direction: "pull", change: e },
                                    showResult,
                                    docSentOnStart,
                                    docArrivedOnStart
                                );
                            } else if (syncMode == "pushOnly") {
                                this.lastSyncPushSeq = Number(`${e.last_seq}`.split("-")[0]);
                                this.updateInfo();
                                await this.replicationChangeDetected(
                                    { direction: "push", change: e },
                                    showResult,
                                    docSentOnStart,
                                    docArrivedOnStart
                                );
                            }
                        }
                        if (retrying) {
                            if (
                                this.docSent - docSentOnStart + (this.docArrived - docArrivedOnStart) >
                                this.originalSetting.batch_size * 2
                            ) {
                                return { action: "NEED_RESURRECT" };
                            }
                        }
                        break;
                    case "complete":
                        this.replicationCompleted(showResult);
                        return { action: "DONE" };
                    case "active":
                        this.replicationActivated(showResult);
                        break;
                    case "denied":
                        this.replicationDenied(e);
                        return { action: "FAILED" };
                    case "gc-control-watch-error": {
                        syncHandler.cancel();
                        await syncHandler;
                        this.syncStatus = "ERRORED";
                        this.updateInfo();
                        this.log(
                            "The CouchDB garbage-collection control could not be monitored during push.",
                            LOG_LEVEL_NOTICE,
                            "sync"
                        );
                        this.log(e, LOG_LEVEL_VERBOSE);
                        return { action: "FAILED", networkFailure: getReplicationNetworkFailure(e) };
                    }
                    case "error": {
                        const gc = this.settleChangedGcAdmission(e);
                        if (gc) {
                            return gc;
                        }
                        const unsupportedFormat = UnsupportedEncryptedDocumentFormatError.findIn(e);
                        this.replicationErrored(unsupportedFormat ?? e, databaseOwner);
                        // The host needs the format rejection to guide recovery.
                        // The reader rejects this representation at any batch size.
                        if (unsupportedFormat) return unsupportedFormat;
                        if (isUnencryptedContentRejectedError(e)) return { action: "FAILED" };
                        const networkFailure = getReplicationNetworkFailure(e);
                        this.log("Replication stopped.", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "sync");
                        if (this.env.services.remote.hadLastPostFailedBySize) {
                            if (e && (e as { status?: number }).status == 413) {
                                this.log(
                                    `Something went wrong during synchronisation. Please check the log!`,
                                    LOG_LEVEL_NOTICE
                                );
                                return { action: "FAILED", networkFailure };
                            }
                            return { action: "NEED_RETRY", networkFailure };
                            // Duplicate settings for smaller batch.
                        } else {
                            this.log("Replication error", LOG_LEVEL_NOTICE, "sync");
                            this.log(e, LOG_LEVEL_VERBOSE);
                        }
                        return { action: "FAILED", networkFailure };
                    }
                    case "paused":
                        if (!pauseReported) {
                            this.replicationPaused();
                            pauseReported = true;
                        }
                        break;
                    case "reconnect":
                        // Stop before PouchDB's scheduled retry issues another request; the outer retry re-admits GC.
                        if (!pauseReported) {
                            this.replicationPaused();
                            pauseReported = true;
                        }
                        return await stopForGCReadmission(syncHandler);
                    case "finally":
                        break;
                    default:
                        this.log(`Unexpected synchronization status:${JSON.stringify(e)}`);
                }
            }
            // External cancellation can end the event stream before a terminal
            // event arrives. The error handlers return their failure directly.
            if (reportCancelledAsDone) {
                return { action: "DONE" };
            }
            return { action: "CANCELLED" };
        } catch (ex) {
            const gc = this.settleChangedGcAdmission(ex);
            if (gc) {
                return gc;
            }
            const unsupportedFormat = UnsupportedEncryptedDocumentFormatError.findIn(ex);
            if (unsupportedFormat || isUnencryptedContentRejectedError(ex)) {
                this.replicationErrored(unsupportedFormat ?? ex, databaseOwner);
                return unsupportedFormat ?? { action: "FAILED" };
            }
            this.requestCurrentDatabaseInspection(ex, databaseOwner);
            this.log(`Unexpected synchronization exception`);
            this.log(ex, LOG_LEVEL_VERBOSE);
            return { action: "FAILED", networkFailure: getReplicationNetworkFailure(ex) };
        } finally {
            progress.dispose();
            controller.abort();
            if (this.controller === controller) this.controller = undefined;
        }
    }

    private settleChangedGcAdmission(error: unknown): SyncTransferResult | undefined {
        if (!(error instanceof Error && error.cause instanceof GcAdmissionChangedError)) {
            return undefined;
        }
        this.syncStatus = "ERRORED";
        this.updateInfo();
        this.log(error.cause.message, LOG_LEVEL_INFO, "sync");
        return { action: this.continuousPhase === "continuous" ? "NEED_RESURRECT" : "FAILED" };
    }

    getEmptyMaxEntry(remoteID: number) {
        return {
            _id: `_local/max_seq_on_chunk-${remoteID}`,
            maxSeq: 0 as number | string,
            remoteID: remoteID,
            seqStatusMap: {} as Record<number, boolean>,
            _rev: undefined as string | undefined,
        };
    }

    async getLastTransferredSeqOfChunks(
        localDB: PouchDB.Database,
        remoteID: number
    ): Promise<ReturnType<typeof this.getEmptyMaxEntry>> {
        const prevMax = {
            _id: `_local/max_seq_on_chunk-${remoteID}`,
            maxSeq: 0 as number | string,
            remoteID: remoteID,
            seqStatusMap: {} as Record<number, boolean>,
            _rev: undefined as string | undefined,
        };
        const previous_max_seq_on_chunk = await wrapException(() => localDB.get<typeof prevMax>(prevMax._id));
        if (previous_max_seq_on_chunk instanceof Error) {
            return prevMax;
        }
        return previous_max_seq_on_chunk;
    }
    async updateMaxTransferredSeqOnChunks(
        localDB: PouchDB.Database,
        remoteID: number,
        seqStatusMap: Record<number, boolean>
    ): Promise<ReturnType<typeof this.getEmptyMaxEntry>> {
        const newMax = {
            _id: "_local/max_seq_on_chunk",
            maxSeq: 0,
            remoteID: remoteID,
            seqStatusMap: seqStatusMap,
            _rev: undefined as string | undefined,
        };
        const seqs = Object.keys(seqStatusMap).map((e) => Number(e));
        let maxSeq = 0;
        for (const seq of seqs) {
            if (!seqStatusMap[seq]) {
                break;
            }
            maxSeq = seq;
        }
        this.log(`Updating max seq on chunk to ${maxSeq}`, LOG_LEVEL_VERBOSE);
        newMax.maxSeq = maxSeq;
        const previous_max_seq_on_chunk = await wrapException(() => localDB.get<typeof newMax>(newMax._id));
        if (previous_max_seq_on_chunk instanceof Error) {
            delete newMax._rev;
        } else {
            newMax._rev = previous_max_seq_on_chunk._rev;
            newMax.seqStatusMap = { ...previous_max_seq_on_chunk.seqStatusMap, ...seqStatusMap };
        }
        await wrapException(() => localDB.put(newMax));
        return newMax;
    }

    // Used for sending chunks in bulk before replication.
    override async sendChunks(
        setting: RemoteDBSettings,
        remoteDB: PouchDB.Database<EntryDoc> | undefined,
        showResult: boolean,
        fromSeq?: number | string
    ): Promise<boolean> {
        const trench = new Trench(
            this.env.services.keyValueDB.openSimpleStore<{
                seq: string | number;
                doc: PouchDB.Core.ExistingDocument<EntryDoc & PouchDB.Core.ChangesMeta> | undefined;
                id: DocumentID;
            }>("sc-"),
            false
        );
        await trench.eraseAllEphemerals();
        if (!remoteDB) {
            const d = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
            if (typeof d === "string") {
                this.log(
                    this.translate("liveSyncReplicator.couldNotConnectToRemoteDb", { d }),
                    showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                    "fetch"
                );
                return false;
            }
            return await this.withRemoteConnection(d, async (db) => this.sendChunks(setting, db, showResult, fromSeq));
        }
        // To create salt
        const connectivity = await this.checkReplicationConnectivity(setting, false, false, false, false);
        if (connectivity === false) return false;
        await this.closeRemoteConnection(connectivity);
        this.log(`Bulk sending chunks to remote database...`, showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "fetch");
        const remoteMilestone = await remoteDB.get(MILESTONE_DOCID);
        const remoteID = (remoteMilestone as { created?: number })?.created ?? 0;
        const localOwner = this.env.services.database.localDatabase;
        const localDB = localOwner.localDatabase;
        const gcRemote = remoteDB as IdentifiedDatabase & { type?: () => string };
        type ManualGcChunkSendAdmission = {
            binding: GcLocalBinding;
            controlRevision: string | null;
            deviceIds: readonly string[];
            completedGeneration: number | undefined;
            deferredChunkIds: ReadonlySet<string>;
        };
        let gcChunkSendAdmission: ManualGcChunkSendAdmission | undefined;
        if (gcRemote.type?.() === "http") {
            const options = {
                mode: "knownEnrolments",
                compatibility: { setting },
            } satisfies GCConnectionAdmissionOptions;
            let admission = await this.readGcAdmission(localOwner, localDB, gcRemote, options);
            let state = await this.readLocalDatabase(localOwner, (pouch) =>
                readGcLocalState(pouch, admission.binding)
            );
            const plan = planGcGeneration(admission.authority, admission.binding, state);
            if (plan.kind === "catch-up") {
                throw new Error(
                    "The local CouchDB garbage collection position must catch up before manual Chunk sending."
                );
            }
            if (admission.authority.gc !== undefined && plan.kind === "baseline") {
                state = await this.readLocalDatabase(localOwner, (pouch) =>
                    writeGcLocalState(pouch, admission.binding, state, { lastAppliedGC: 0, rechecks: new Map() })
                );
                const confirmed = await this.readGcAdmission(localOwner, localDB, gcRemote, options);
                if (
                    !sameGcLocalBinding(confirmed.binding, admission.binding) ||
                    confirmed.authority.revision !== admission.authority.revision ||
                    confirmed.authority.gc?.state !== "open" ||
                    confirmed.authority.gc.completedGeneration !== 0 ||
                    JSON.stringify([...confirmed.authority.deviceIds].sort()) !==
                        JSON.stringify([...admission.authority.deviceIds].sort())
                ) {
                    throw new Error(
                        "The CouchDB garbage collection control changed while establishing the manual Chunk baseline."
                    );
                }
                admission = confirmed;
            }
            gcChunkSendAdmission = {
                binding: admission.binding,
                controlRevision: admission.authority.revision,
                deviceIds: [...admission.authority.deviceIds].sort(),
                completedGeneration: admission.authority.gc?.completedGeneration,
                deferredChunkIds: new Set(state ? state.rechecks.keys() : []),
            };
        }
        const checkManualGcChunkSendBoundary = async () => {
            if (!gcChunkSendAdmission) {
                return;
            }
            const current = await this.readGcAdmission(localOwner, localDB, gcRemote, {
                mode: "knownEnrolments",
                compatibility: { setting },
            });
            if (
                !sameGcLocalBinding(current.binding, gcChunkSendAdmission.binding) ||
                current.authority.revision !== gcChunkSendAdmission.controlRevision ||
                JSON.stringify([...current.authority.deviceIds].sort()) !==
                    JSON.stringify(gcChunkSendAdmission.deviceIds) ||
                (gcChunkSendAdmission.completedGeneration === undefined
                    ? current.authority.gc !== undefined
                    : current.authority.gc?.state !== "open" ||
                      current.authority.gc.completedGeneration !== gcChunkSendAdmission.completedGeneration)
            ) {
                throw new Error("The CouchDB garbage collection control changed during manual Chunk sending.");
            }
        };
        const te = new TextEncoder();
        this.log(
            this.translate("liveSyncReplicator.checkingLastSyncPoint"),
            showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
            "fetch"
        );
        this.syncStatus = "CONNECTED";
        const limitOneBatch = 250;

        // 1. Collecting all chunks to send and store them into the trench with the sequence number.
        const prev = await this.getLastTransferredSeqOfChunks(localDB, remoteID);
        const seq = fromSeq ?? prev.maxSeq;
        const localScannedDocs = [] as { id: DocumentID; seq: number }[];
        // const docsToCheck = [] as typeof localScannedDocs;
        const sentMap = {} as Record<number, boolean>;
        const diffChunks = localDB
            .changes({
                since: seq as number,
                live: false,
                include_docs: true,
                return_docs: false,
                selector: { type: "leaf" },
                // limit: limitOneBatch,
            })
            .on("change", (e) => {
                const numSeq = Number(e.seq);
                if (prev.seqStatusMap[numSeq]) {
                    return;
                }
                localScannedDocs.push({ id: e.id as DocumentID, seq: Number(e.seq) });
            });
        await diffChunks;

        localScannedDocs.sort((a, b) => a.seq - b.seq);
        const idSeqMap = Object.fromEntries(localScannedDocs.map((e) => [e.id, e.seq]));
        for (const checkDocs of arrayToChunkedArray(localScannedDocs, limitOneBatch)) {
            const remoteDocs = await remoteDB.allDocs({ keys: checkDocs.map((e) => e.id), include_docs: false });
            const remoteDocMap = Object.fromEntries(
                remoteDocs.rows.map((e) => [e.key, "error" in e ? e.error : e.value])
            );
            const missingDocs = checkDocs.filter((e) => remoteDocMap[e.id] == "not_found");
            const deferredDocs = missingDocs.filter((e) => gcChunkSendAdmission?.deferredChunkIds.has(e.id));
            const sendDocs = missingDocs.filter((e) => !gcChunkSendAdmission?.deferredChunkIds.has(e.id));
            const sentDocs = checkDocs.filter((e) => remoteDocMap[e.id] != "not_found");
            deferredDocs.forEach((e) => (sentMap[e.seq] = false));
            sendDocs.forEach((e) => (sentMap[e.seq] = false));
            sentDocs.forEach((e) => (sentMap[e.seq] = true));
            const sendDocsMap = Object.fromEntries(sendDocs.map((e) => [e.id, e.seq]));
            if (sendDocs.length > 0) {
                const localDocs = await localDB.allDocs({ keys: sendDocs.map((e) => e.id), include_docs: true });
                await trench.queue(
                    "send-chunks",
                    localDocs.rows
                        .filter((e) => "id" in e)
                        .map((e) => ({ seq: sendDocsMap[e.id], doc: e.doc, id: e.id }))
                );
            }
        }

        // console.dir(sendAllDocs);
        const maxBatchSizeBytes = setting.sendChunksBulkMaxSize * 1024 * 1024;
        const maxBatchSizeCount = 200;

        const semaphore = Semaphore(4);
        let sendingDocs = 0;
        let sentDocsCount = 0;

        const sendChunks = async (bulkDocs: EntryLeaf[], bulkDocsSize: number, seq: number | string) => {
            this.log(
                `Sending ${bulkDocs.length} (${bulkDocsSize} => ${sizeToHumanReadable(bulkDocsSize)} in plain) chunks to remote database...`,
                LOG_LEVEL_VERBOSE
            );
            const releaser = await semaphore.acquire(1);
            sendingDocs += bulkDocs.length;
            this.log(
                `↑ Uploading chunks \n${sendingDocs}/(${sentDocsCount} done)`,
                showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                "send"
            );
            try {
                await checkManualGcChunkSendBoundary();
                const uploadBulkDocTasks = bulkDocs.map((e) => preprocessOutgoing(e));
                const uploadBulkDocs = (await Promise.all(uploadBulkDocTasks)) as EntryLeaf[];
                await remoteDB.bulkDocs(uploadBulkDocs, { new_edits: false });
                uploadBulkDocs.forEach((e) => (sentMap[idSeqMap[e._id]] = true));
                await this.updateMaxTransferredSeqOnChunks(localDB, remoteID, sentMap);
                sentDocsCount += bulkDocs.length;
                this.log(
                    `↑ Uploading chunks \n${sendingDocs}/(${sentDocsCount} done)`,
                    showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                    "send"
                );
            } catch (ex) {
                this.log("Bulk sending failed.", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "send");
                this.log(ex, LOG_LEVEL_VERBOSE);
                return false;
            } finally {
                releaser();
            }
            return true;
        };

        do {
            const nowSendChunks = await trench.dequeue<
                {
                    seq: string | number;
                    doc: PouchDB.Core.ExistingDocument<EntryDoc & PouchDB.Core.ChangesMeta> | undefined;
                    id: DocumentID;
                }[]
            >("send-chunks");
            if (!nowSendChunks || nowSendChunks.length == 0) {
                break;
            }
            let bulkDocs: EntryLeaf[] = [];
            let bulkDocsSizeBytes = 0;
            let bulkDocsSizeCount = 0;
            let maxSeq: number | string = 0;
            const tasks: Promise<boolean>[] = [];
            for (const chunk of nowSendChunks) {
                const jsonLength = te.encode(JSON.stringify(chunk.doc)).byteLength + 32; // (Not sure but means overhead);
                if (
                    (bulkDocsSizeBytes + jsonLength > maxBatchSizeBytes || bulkDocsSizeCount + 1 > maxBatchSizeCount) &&
                    bulkDocs.length > 0
                ) {
                    tasks.push(sendChunks([...bulkDocs], bulkDocsSizeBytes, maxSeq));
                    bulkDocs = [];
                    bulkDocsSizeBytes = 0;
                    bulkDocsSizeCount = 0;
                }
                bulkDocs.push(chunk.doc as EntryLeaf);
                maxSeq = chunk.seq;
                bulkDocsSizeBytes += jsonLength;
                bulkDocsSizeCount += 1;
            }
            if (bulkDocs.length > 0) {
                tasks.push(sendChunks([...bulkDocs], bulkDocsSizeBytes, maxSeq));
            }
            const results = await Promise.all(
                tasks.map(async (e) => {
                    try {
                        return await e;
                    } catch (ex) {
                        this.log("Bulk sending failed.", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "send");
                        this.log(ex, LOG_LEVEL_VERBOSE);
                        return false;
                    }
                })
            );
            if (results.some((e) => e === false)) {
                return false;
            }
        } while (true);
        // Logger(`${sendAllDocs.length} chunks Uploaded`, showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "send");
        return true;
    }

    /** Run one finite transfer through the legacy boolean settlement contract. */
    async openOneShotReplication(
        setting: RemoteDBSettings,
        showResult: boolean,
        retrying: boolean,
        syncMode: "sync" | "pullOnly" | "pushOnly",
        ignoreCleanLock = false,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder,
        cancellationRequested: () => boolean = () => false
    ): Promise<boolean> {
        const result = await this.runOneShotReplication(
            setting,
            showResult,
            retrying,
            syncMode,
            ignoreCleanLock,
            recordCompatibilityDecision,
            cancellationRequested
        );
        return result === true;
    }

    /**
     * Run one finite CouchDB transfer and close its owned remote connection.
     *
     * The caller which enters the shared task owns Security Seed preparation,
     * transfer, and any retry or resurrection continuation. A joining caller
     * waits for the shared step only so it cannot race the owner, then receives
     * the internal non-admission result without running that continuation.
     *
     * Continuous catch-up supplies `cancellationRequested` so a stop observed
     * during awaited preparation cannot proceed to a later connection or
     * controller. The admitted owner retains the established transfer behaviour.
     */
    private async runOneShotReplication(
        setting: RemoteDBSettings,
        showResult: boolean,
        retrying: boolean,
        syncMode: "sync" | "pullOnly" | "pushOnly",
        ignoreCleanLock = false,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder,
        cancellationRequested: () => boolean = () => false,
        freshFetch?: CouchDBGcFreshFetchScope
    ): Promise<OneShotReplicationExecution> {
        if (cancellationRequested() || (freshFetch && syncMode !== "pullOnly")) {
            return COUCHDB_REPLICATION_FAILED;
        }
        const retryWithSmallerBatches = (failure?: ContinuousReplicationNetworkFailure): OneShotReplicationStep => {
            const reducedSetting = this.reducedBatchSettings(setting, showResult);
            if (!reducedSetting) {
                return couchDBReplicationFailure(failure);
            }
            return () =>
                this.runOneShotReplication(
                    reducedSetting,
                    showResult,
                    true,
                    syncMode,
                    ignoreCleanLock,
                    recordCompatibilityDecision,
                    cancellationRequested,
                    freshFetch
                );
        };
        let ownsSharedAttempt = false;
        let next: OneShotReplicationStep;
        try {
            next = await shareRunningResult("oneShotReplication", async (): Promise<OneShotReplicationStep> => {
                ownsSharedAttempt = true;
                if (cancellationRequested()) {
                    return COUCHDB_REPLICATION_FAILED;
                }
                const seed = await this.prepareOneShotSecuritySeed(setting, showResult);
                if (cancellationRequested()) {
                    return COUCHDB_REPLICATION_FAILED;
                }
                if (seed.ready === false) {
                    return couchDBReplicationFailureFromError(seed.error);
                }
                if (this.controller) {
                    this.log(
                        this.translate("liveSyncReplicator.replicationInProgress"),
                        showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                        "sync"
                    );
                    return COUCHDB_REPLICATION_FAILED;
                }
                const localOwner = this.env.services.database.localDatabase;
                const localDB = localOwner.localDatabase;
                this.log(this.translate("liveSyncReplicator.oneShotSyncBegin", { syncMode }));
                const ret = await this.checkOneShotReplicationConnectivity(
                    setting,
                    false,
                    showResult,
                    ignoreCleanLock,
                    recordCompatibilityDecision,
                    freshFetch
                );
                if ("status" in ret) {
                    if (!cancellationRequested()) {
                        this.log(
                            this.translate("liveSyncReplicator.couldNotConnectToServer"),
                            showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                            "sync"
                        );
                    }
                    return ret;
                }
                const { db, syncOptionBase } = ret;
                const gcSession = new AbortController();
                let gcControlWatch: GCControlChangeWatch | undefined;
                try {
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (!retrying) {
                        this.originalSetting = setting;
                    }
                    this.maxPullSeq = Number(`${ret.info.update_seq}`.split("-")[0]);
                    this.maxPushSeq = Number(
                        `${(await this.readLocalDatabase(localOwner, (pouch) => pouch.info())).update_seq}`.split(
                            "-"
                        )[0]
                    );
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const gc = freshFetch
                        ? await this.prepareCouchDBGcFreshFetch(
                              setting, localOwner, localDB, db, freshFetch, gcSession.signal
                          )
                        : await this.prepareGcTransfer(
                              setting,
                              localOwner,
                              localDB,
                              db,
                              {
                                  signal: gcSession.signal,
                                  cancellationRequested,
                                  pullForGC:
                                      syncMode === "pushOnly"
                                          ? undefined
                                          : (controlRevision) =>
                                                this.pullForGCTransition(
                                                    localDB,
                                                    db,
                                                    syncOptionBase,
                                                    showResult && syncMode === "pullOnly",
                                                    controlRevision
                                                ),
                              }
                          );
                    if ("status" in gc) {
                        return gc;
                    }
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (syncMode === "pullOnly" && gc.pullCompleted) {
                        await this.notifyFiniteReplicationCompleted();
                        return true;
                    }
                    const push = syncMode === "pullOnly" ? {} : await this.readGCPushOptions(localOwner, gc.remoteId);
                    if (syncMode === "pushOnly" && typeof gc.controlRevision === "string") {
                        // Seed before GC admission above, then observe only later control revisions on this connection.
                        gcControlWatch = watchGCControlChanges(db, ret.info.update_seq, gc.controlRevision);
                    }
                    if (showResult) {
                        this.log(this.translate("liveSyncReplicator.checkingLastSyncPoint"), LOG_LEVEL_NOTICE, "sync");
                    }
                    this.syncStatus = "STARTED";
                    this.updateInfo();
                    const docArrivedOnStart = this.docArrived;
                    const docSentOnStart = this.docSent;
                    this.abortController();
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const syncHandler: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc> =
                        syncMode == "sync"
                            ? localDB.sync(gc.target, { ...syncOptionBase, push: { ...syncOptionBase.push, ...push } })
                            : syncMode == "pullOnly"
                              ? localDB.replicate.from(gc.target, {
                                    ...syncOptionBase,
                                    ...(setting.readChunksOnline ? selectorOnDemandPull : {}),
                                })
                              : syncMode == "pushOnly"
                                ? localDB.replicate.to(gc.target, { ...syncOptionBase, ...push })
                                : (undefined as never);
                    const syncResult = await this.processSyncWithOutcome(
                        syncHandler,
                        showResult,
                        docSentOnStart,
                        docArrivedOnStart,
                        syncMode,
                        retrying,
                        false,
                        gc.controlRevision,
                        gcControlWatch?.notification
                    );
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (syncResult instanceof UnsupportedEncryptedDocumentFormatError) {
                        return syncResult;
                    }
                    if (syncResult.action === "DONE") {
                        await gc.checkFreshFetch?.();
                        if (syncMode !== "pushOnly") {
                            await this.notifyFiniteReplicationCompleted();
                        }
                        return true;
                    }
                    if (syncResult.action === "CANCELLED") {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (syncResult.action === "FAILED") {
                        return couchDBReplicationFailure(syncResult.networkFailure);
                    }
                    if (syncResult.action === "NEED_RESURRECT") {
                        this.abortController();
                        return async () =>
                            await this.runOneShotReplication(
                                this.originalSetting,
                                showResult,
                                false,
                                syncMode,
                                ignoreCleanLock,
                                recordCompatibilityDecision,
                                cancellationRequested,
                                freshFetch
                            );
                    }
                    if (syncResult.action === "NEED_RETRY") {
                        return retryWithSmallerBatches(syncResult.networkFailure);
                    }
                    return COUCHDB_REPLICATION_FAILED;
                } finally {
                    if (gcControlWatch) {
                        await gcControlWatch.close();
                    }
                    gcSession.abort();
                    await this.closeRemoteConnection(ret);
                }
            });
        } catch (error) {
            if (!ownsSharedAttempt) {
                return ONE_SHOT_REPLICATION_ALREADY_RUNNING;
            }
            if (error instanceof GCTransitionPullRetry) {
                next = retryWithSmallerBatches(error.networkFailure);
            } else if (error instanceof UnsupportedEncryptedDocumentFormatError) {
                return error;
            } else if (error instanceof CouchDBGCTransferBlockedError) {
                this.log(error.message, LOG_LEVEL_NOTICE, "sync");
                return couchDBReplicationFailureFromError(error);
            } else {
                throw error;
            }
        }
        if (!ownsSharedAttempt) {
            return ONE_SHOT_REPLICATION_ALREADY_RUNNING;
        }
        return typeof next === "function" ? await next() : next;
    }

    /** Use the same batch reduction for ordinary transfers and Pulls that apply a GC generation. */
    private reducedBatchSettings(setting: RemoteDBSettings, showResult: boolean): RemoteDBSettings | undefined {
        const reduced: RemoteDBSettings = JSON.parse(JSON.stringify(setting));
        reduced.batch_size = Math.ceil(reduced.batch_size / 2) + 2;
        reduced.batches_limit = Math.ceil(reduced.batches_limit / 2) + 2;
        const level = showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO;
        if (reduced.batch_size <= 5 && reduced.batches_limit <= 5) {
            this.log(this.translate("liveSyncReplicator.cantReplicateLowerValue"), level);
            return undefined;
        }
        this.log(
            this.translate("liveSyncReplicator.retryLowerBatchSize", {
                batch_size: reduced.batch_size.toString(),
                batches_limit: reduced.batches_limit.toString(),
            }),
            level
        );
        return reduced;
    }

    private async prepareOneShotSecuritySeed(
        setting: RemoteDBSettings,
        showResult: boolean
    ): Promise<SecuritySeedPreparationResult> {
        if (this.ensurePBKDF2Salt !== LiveSyncAbstractReplicator.prototype.ensurePBKDF2Salt) {
            const ready = await this.ensurePBKDF2Salt(setting, showResult, false);
            return ready ? { ready } : { ready, error: undefined };
        }
        return await this.prepareSecuritySeed(setting, showResult, false);
    }

    private async checkOneShotReplicationConnectivity(
        setting: RemoteDBSettings,
        skipCheck: boolean,
        showResult: boolean,
        ignoreCleanLock: boolean,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder,
        freshFetch?: CouchDBGcFreshFetchScope
    ) {
        const connect = (...args: Parameters<LiveSyncCouchDBReplicator["checkReplicationConnectivity"]>) => {
            if (!freshFetch) {
                return this.checkReplicationConnectivityWithOutcome(...args);
            }
            const [config, keepAlive, skip, show, ignore, options, record] = args;
            return this.openReplicationConnection(config, keepAlive, skip, show, ignore, options, record, freshFetch);
        };
        // The native request adapter does not expose transport cancellation.
        // Keep its existing behaviour until the host can honour AbortSignal.
        if (setting.useRequestAPI) {
            if (!recordCompatibilityDecision) {
                return await connect(setting, false, skipCheck, showResult, ignoreCleanLock);
            }
            return await connect(
                setting,
                false,
                skipCheck,
                showResult,
                ignoreCleanLock,
                undefined,
                recordCompatibilityDecision
            );
        }

        const timeoutMs = this.env.oneShotConnectivityTimeoutMs ?? DEFAULT_ONE_SHOT_CONNECTIVITY_TIMEOUT_MS;
        const controller = new AbortController();
        const timeout = compatGlobal.setTimeout(
            () => controller.abort(new OneShotConnectivityPreflightTimeoutError(timeoutMs)),
            timeoutMs
        );
        try {
            return await connect(
                setting,
                false,
                skipCheck,
                showResult,
                ignoreCleanLock,
                {
                    signal: controller.signal,
                    allowNativeFallback: false,
                },
                recordCompatibilityDecision
            );
        } finally {
            compatGlobal.clearTimeout(timeout);
        }
    }

    private async closeRemoteConnection<T extends object>(connection: Pick<OwnedCouchDBConnection<T>, "close">) {
        try {
            await connection.close();
        } catch (ex) {
            this.log("Failed to close remote database.", LOG_LEVEL_INFO, "sync");
            this.log(ex, LOG_LEVEL_VERBOSE, "sync");
        }
    }

    private async notifyFiniteReplicationCompleted(): Promise<void> {
        const handler = this.env.services.replication?.onFiniteReplicationCompleted;
        if (typeof handler !== "function") {
            return;
        }
        try {
            await handler();
        } catch (error) {
            this.log("A finite-replication completion observer failed.", LOG_LEVEL_VERBOSE, "sync");
            this.log(error, LOG_LEVEL_VERBOSE, "sync");
        }
    }

    private async withRemoteConnection<T extends object, R>(
        connection: OwnedCouchDBConnection<T>,
        task: (db: PouchDB.Database<T>) => Promise<R>
    ): Promise<R> {
        try {
            return await task(connection.db);
        } finally {
            await this.closeRemoteConnection(connection);
        }
    }

    replicateAllToServer(setting: RemoteDBSettings, showingNotice?: boolean) {
        return this.openOneShotReplication(setting, showingNotice ?? false, false, "pushOnly");
    }

    replicateAllToServerWithOutcome(setting: RemoteDBSettings, showingNotice?: boolean) {
        return this.runOneShotReplicationWithOutcome(setting, showingNotice ?? false, "pushOnly");
    }

    replicateAllFromServer(setting: RemoteDBSettings, showingNotice?: boolean) {
        return this.openOneShotReplication(setting, showingNotice ?? false, false, "pullOnly");
    }

    replicateAllFromServerWithOutcome(setting: RemoteDBSettings, showingNotice?: boolean) {
        return this.runOneShotReplicationWithOutcome(setting, showingNotice ?? false, "pullOnly");
    }

    private reportConnectivityPreflightTimeout(
        connectionOptions: RemoteConnectionOpenOptions | undefined,
        showResult: boolean,
        error?: unknown
    ): boolean {
        if (
            !connectionOptions?.signal?.aborted ||
            !(connectionOptions.signal.reason instanceof OneShotConnectivityPreflightTimeoutError)
        ) {
            return false;
        }
        this.log("The remote connectivity check timed out.", showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "sync");
        if (error !== undefined) {
            this.log(error, LOG_LEVEL_VERBOSE, "sync");
        }
        return true;
    }

    async checkReplicationConnectivity(
        setting: RemoteDBSettings,
        keepAlive: boolean,
        skipCheck: boolean,
        showResult: boolean,
        ignoreCleanLock = false,
        connectionOptions?: RemoteConnectionOpenOptions,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder
    ): Promise<false | CouchDBReplicationConnection> {
        const opened = await this.openReplicationConnection(
            setting,
            keepAlive,
            skipCheck,
            showResult,
            ignoreCleanLock,
            connectionOptions,
            recordCompatibilityDecision
        );
        return "status" in opened ? false : opened;
    }

    private async checkReplicationConnectivityWithOutcome(
        ...args: Parameters<LiveSyncCouchDBReplicator["checkReplicationConnectivity"]>
    ): Promise<CouchDBReplicationConnection | CouchDBReplicationFailure> {
        if (this.checkReplicationConnectivity !== LiveSyncCouchDBReplicator.prototype.checkReplicationConnectivity) {
            const connection = await this.checkReplicationConnectivity(...args);
            return connection === false ? COUCHDB_REPLICATION_FAILED : connection;
        }
        return await this.openReplicationConnection(...args);
    }

    private async openReplicationConnection(
        setting: RemoteDBSettings,
        keepAlive: boolean,
        skipCheck: boolean,
        showResult: boolean,
        ignoreCleanLock = false,
        connectionOptions?: RemoteConnectionOpenOptions,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder,
        freshFetch?: CouchDBGcFreshFetchScope
    ): Promise<CouchDBReplicationConnection | CouchDBReplicationFailure> {
        recordCompatibilityDecision?.(CENTRAL_COMPATIBILITY_NOT_ASSESSED);
        if (setting.versionUpFlash != "") {
            this.log(this.translate("Replicator.Message.VersionUpFlash"), LOG_LEVEL_NOTICE);
            return COUCHDB_REPLICATION_FAILED;
        }
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        if (this.controller) {
            this.log("Another replication running.");
            return COUCHDB_REPLICATION_FAILED;
        }

        let dbRet: CouchDBConnectionOpenResult<EntryDoc>;
        try {
            dbRet = await this.connectRemoteCouchDBWithOutcome(
                setting,
                this.isMobile(),
                true,
                false,
                connectionOptions
            );
        } catch (ex) {
            if (this.reportConnectivityPreflightTimeout(connectionOptions, showResult, ex)) {
                return couchDBReplicationFailureFromError(ex);
            }
            throw ex;
        }
        if ("error" in dbRet) {
            if (!this.reportConnectivityPreflightTimeout(connectionOptions, showResult)) {
                this.log(
                    this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet: dbRet.error.message }),
                    showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO
                );
            }
            return couchDBReplicationFailureFromError(dbRet.error);
        }
        // Keep ownership here until the fully checked connection is returned.
        let ownershipTransferred = false;
        try {
            try {
                await assertDatabasePathIdentity(dbRet.db, setting);
                const localOwner = this.env.services.database.localDatabase;
                await assertDatabasePathIdentity(localOwner.localDatabase, setting, false, (operation) =>
                    this.readLocalDatabase(localOwner, () => operation())
                );
            } catch (error) {
                recordCompatibilityDecision?.(
                    centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.INCOMPATIBLE_VERSION)
                );
                this.log(error, LOG_LEVEL_NOTICE);
                return couchDBReplicationFailureFromError(error);
            }
            if (!skipCheck) {
                this.remoteCleaned = false;
                this.remoteLocked = false;
                this.remoteLockedAndDeviceNotAccepted = false;
                this.tweakSettingsMismatched = false;
                this.preferredTweakValue = undefined;
                const idCompatibility = await assessRemoteDocumentIds(dbRet.db, setting, (path) =>
                    this.env.services.path.path2idWithSettings(path, setting)
                );
                if (idCompatibility === "mismatched") {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.ID_DERIVATION_MISMATCH)
                    );
                    this.log("The remote document IDs do not match the configured ID key.", LOG_LEVEL_NOTICE);
                    return COUCHDB_REPLICATION_FAILED;
                }
                if (
                    idCompatibility === "unverified" &&
                    setting.idDerivationVersion === 1 &&
                    setting.usePathObfuscation
                ) {
                    this.log("No remote document was available to verify the configured ID key.", LOG_LEVEL_INFO);
                }
                if (!(await checkRemoteVersion(dbRet.db, this.migrate.bind(this), VER))) {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.INCOMPATIBLE_VERSION)
                    );
                    this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                    return COUCHDB_REPLICATION_FAILED;
                }
                const progress = `${dbRet.info.update_seq}`;
                const info = {
                    app_version: this.env.services.API.getAppVersion(),
                    plugin_version: this.env.services.API.getPluginVersion(),
                    vault_name: this.env.services.vault.vaultName(),
                    device_name: this.env.services.vault.getVaultName(),
                    progress: progress,
                    platform: this.env.services.API.getPlatform(),
                } satisfies DeviceInfo;

                let tweakAssessment: TweakAssessment | undefined;
                const recordAssessment = (assessment: TweakAssessment) => {
                    tweakAssessment = assessment;
                };
                let ensure;
                if (freshFetch) {
                    const localOwner = this.database;
                    const remote = dbRet.db as IdentifiedDatabase;
                    await this.checkCouchDBGcFreshFetch(
                        setting, localOwner, localOwner.localDatabase, remote, freshFetch
                    );
                    ensure = await ensureRemoteIsCompatible(
                        await remote.get<EntryMilestoneInfo>(MILESTONE_DOCID),
                        setting,
                        freshFetch.binding.deviceId,
                        currentVersionRange,
                        info,
                        async () => {},
                        recordAssessment
                    );
                } else {
                    const deviceId = this.nodeid;
                    try {
                        ensure = await ensureDatabaseIsCompatible(
                            dbRet.db,
                            setting,
                            deviceId,
                            currentVersionRange,
                            info,
                            recordAssessment,
                            (registeringDevice) =>
                                this.checkCouchDBGCBeforeMilestoneWrite(setting, dbRet.db, deviceId, registeringDevice)
                        );
                    } catch (error) {
                        if (error instanceof GcAdmissionChangedError || error instanceof CouchDBGCTransferBlockedError) {
                            this.log(error, LOG_LEVEL_NOTICE, "sync");
                            return couchDBReplicationFailureFromError(error);
                        }
                        throw error;
                    }
                }
                if (ensure == "INCOMPATIBLE") {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.INCOMPATIBLE_VERSION)
                    );
                    this.log(
                        "The remote database has no compatibility with the running version. Please upgrade the plugin.",
                        LOG_LEVEL_NOTICE
                    );
                    return COUCHDB_REPLICATION_FAILED;
                } else if (ensure == "NODE_LOCKED") {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED)
                    );
                    this.log(
                        "The remote database has been rebuilt or corrupted since we have synchronized last time. Fetch rebuilt DB, explicit unlocking or chunk clean-up is required.",
                        LOG_LEVEL_NOTICE
                    );
                    this.remoteLockedAndDeviceNotAccepted = true;
                    this.remoteLocked = true;
                    return COUCHDB_REPLICATION_FAILED;
                } else if (ensure == "LOCKED") {
                    this.remoteLocked = true;
                } else if (ensure == "NODE_CLEANED") {
                    if (ignoreCleanLock) {
                        this.remoteLocked = true;
                    } else {
                        recordCompatibilityDecision?.(
                            centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_CLEANED)
                        );
                        this.log(
                            "The remote database has been cleaned up. Fetch rebuilt DB, explicit unlocking or chunk clean-up is required.",
                            LOG_LEVEL_NOTICE
                        );
                        this.remoteLockedAndDeviceNotAccepted = true;
                        this.remoteLocked = true;
                        this.remoteCleaned = true;
                        return COUCHDB_REPLICATION_FAILED;
                    }
                } else if (ensure == "ID_KEY_MISMATCH") {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.ID_DERIVATION_MISMATCH)
                    );
                    return COUCHDB_REPLICATION_FAILED;
                } else if (ensure == "OK") {
                    // NO OP: FOR NARROWING TYPE
                } else if (ensure[0] == "MISMATCHED") {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(
                            CENTRAL_COMPATIBILITY_REJECTION_REASONS.TWEAK_MISMATCH,
                            ensure[1],
                            tweakAssessment
                        )
                    );
                    this.log(this.translate("liveSyncReplicator.mismatchedTweakDetected"), LOG_LEVEL_NOTICE);
                    this.tweakSettingsMismatched = true;
                    this.preferredTweakValue = ensure[1];
                    return COUCHDB_REPLICATION_FAILED;
                }
                const requiredFeatures = requiredRemoteFeatures(setting);
                if (requiredFeatures.length > 0 && !(await declareRemoteFeatures(dbRet.db, requiredFeatures))) {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.INCOMPATIBLE_VERSION)
                    );
                    return COUCHDB_REPLICATION_FAILED;
                }
                recordCompatibilityDecision?.(CENTRAL_COMPATIBILITY_ACCEPTED);
            }
            const syncOptionBase: PouchDB.Replication.SyncOptions = {
                batches_limit: setting.batches_limit,
                batch_size: setting.batch_size,
            };
            syncOptionBase.push = {};

            if (setting.readChunksOnline) {
                syncOptionBase.pull = { ...selectorOnDemandPull };
            }
            if (this.reportConnectivityPreflightTimeout(connectionOptions, showResult)) {
                return COUCHDB_REPLICATION_FAILED;
            }
            const syncOption: PouchDB.Replication.SyncOptions = keepAlive
                ? { live: true, retry: true, heartbeat: setting.useTimeouts ? false : 30000, ...syncOptionBase }
                : { ...syncOptionBase };
            const connection: CouchDBReplicationConnection = {
                ...dbRet,
                syncOptionBase,
                syncOption,
            };
            ownershipTransferred = true;
            return connection;
        } catch (ex) {
            if (this.reportConnectivityPreflightTimeout(connectionOptions, showResult, ex)) {
                return couchDBReplicationFailureFromError(ex);
            }
            throw ex;
        } finally {
            if (!ownershipTransferred) {
                await this.closeRemoteConnection(dbRet);
            }
        }
    }

    openContinuousReplication(
        setting: RemoteDBSettings,
        showResult: boolean,
        retrying: boolean,
        onStartSettled?: SettleContinuousStart
    ): Promise<boolean> {
        if (this.continuousTask && this.continuousStart) {
            const start = this.continuousStopRequested
                ? Promise.resolve<ContinuousReplicationStartResult>({ status: "cancelled" })
                : this.continuousStart.promise;
            this.observeContinuousStart(start, onStartSettled);
            return this.continuousTask;
        }

        this.continuousStopRequested = false;
        this.continuousStopWaiter = undefined;
        const start = promiseWithResolvers<ContinuousReplicationStartResult>();
        const task = promiseWithResolvers<boolean>();
        this.continuousTask = task.promise;
        this.continuousStart = start;
        this.observeContinuousStart(start.promise, onStartSettled);
        void task.promise.then(
            () => this.clearContinuousTask(task.promise),
            () => this.clearContinuousTask(task.promise)
        );

        const reportIncompleteStart = (failure: CouchDBReplicationFailure) => {
            start.resolve(this.continuousStopRequested ? { status: "cancelled" } : failure);
        };
        void this.runContinuousReplication(setting, showResult, retrying, start.resolve).then(
            (result) => {
                task.resolve(result === true);
                if (result !== true) {
                    reportIncompleteStart(result);
                }
            },
            (error: unknown) => {
                task.reject(error);
                reportIncompleteStart(couchDBReplicationFailureFromError(error));
            }
        );
        return task.promise;
    }

    private observeContinuousStart(
        start: Promise<ContinuousReplicationStartResult>,
        onStartSettled?: SettleContinuousStart
    ): void {
        if (!onStartSettled) return;
        void start.then(onStartSettled).catch((error: unknown) => {
            this.log(error, LOG_LEVEL_VERBOSE, "sync");
        });
    }

    private clearContinuousTask(task: Promise<boolean>): void {
        if (this.continuousTask !== task) {
            return;
        }
        this.finishReplicationProgress();
        this.continuousPhase = undefined;
        this.continuousTask = undefined;
        this.continuousStart = undefined;
        this.continuousStopWaiter = undefined;
        this.continuousStopRequested = false;
    }

    private async runContinuousCatchUp(
        setting: RemoteDBSettings,
        showResult: boolean
    ): Promise<OneShotReplicationExecution> {
        const args: Parameters<LiveSyncCouchDBReplicator["openOneShotReplication"]> = [
            setting,
            showResult,
            false,
            "pullOnly",
            false,
            undefined,
            () => this.continuousStopRequested,
        ];
        if (this.openOneShotReplication !== LiveSyncCouchDBReplicator.prototype.openOneShotReplication) {
            const caughtUp = await this.openOneShotReplication(...args);
            return caughtUp ? true : COUCHDB_REPLICATION_FAILED;
        }
        return await this.runOneShotReplication(...args);
    }

    private async runContinuousReplication(
        setting: RemoteDBSettings,
        showResult: boolean,
        retrying: boolean,
        settleStart?: SettleContinuousStart
    ): Promise<ContinuousExecution> {
        const retryWithSmallerBatches = (failure?: ContinuousReplicationNetworkFailure): ContinuousStep => {
            const reducedSetting = this.reducedBatchSettings(setting, showResult);
            if (!reducedSetting) {
                return couchDBReplicationFailure(failure);
            }
            return async () => {
                if (this.continuousStopRequested) {
                    return COUCHDB_REPLICATION_FAILED;
                }
                return await this.runContinuousReplication(reducedSetting, showResult, true, settleStart);
            };
        };
        let ownsSharedAttempt = false;
        const shared = shareRunningResult("continuousReplication", async (): Promise<ContinuousStep> => {
            ownsSharedAttempt = true;
            if (this.continuousStopRequested || this.controller) {
                this.log(
                    this.translate("liveSyncReplicator.replicationInProgress"),
                    showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO
                );
                return COUCHDB_REPLICATION_FAILED;
            }
            this.publishPreparationPhase("catch-up");
            const localOwner = this.env.services.database.localDatabase;
            const localDB = localOwner.localDatabase;
            this.log(this.translate("liveSyncReplicator.beforeLiveSync"));
            const caughtUp = await this.env.services.replicator.runFiniteReplicationActivity(
                () => this.runContinuousCatchUp(setting, showResult),
                { label: "replication" }
            );
            if (caughtUp === true && !this.continuousStopRequested) {
                this.publishPreparationPhase("continuous");
                this.log(this.translate("liveSyncReplicator.liveSyncBegin"));
                const ret = await this.checkReplicationConnectivityWithOutcome(setting, true, false, showResult);
                if ("status" in ret) {
                    if (!this.continuousStopRequested) {
                        this.log(
                            this.translate("liveSyncReplicator.couldNotConnectToServer"),
                            showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO
                        );
                    }
                    return ret;
                }
                const { db, syncOption, syncOptionBase } = ret;
                const gcSession = new AbortController();
                try {
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (!retrying) {
                        this.originalSetting = setting;
                    }
                    const gc = await this.prepareGcTransfer(
                        setting,
                        localOwner,
                        localDB,
                        db,
                        {
                            signal: gcSession.signal,
                            cancellationRequested: () => this.continuousStopRequested,
                            pullForGC: (controlRevision) =>
                                this.pullForGCTransition(localDB, db, syncOptionBase, false, controlRevision),
                        }
                    );
                    if ("status" in gc) {
                        return gc;
                    }
                    const push = await this.readGCPushOptions(localOwner, gc.remoteId);
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (showResult) {
                        this.log(this.translate("liveSyncReplicator.checkingLastSyncPoint"), LOG_LEVEL_NOTICE, "sync");
                    }
                    this.syncStatus = "STARTED";
                    this.maxPullSeq = Number(`${ret.info.update_seq}`.split("-")[0]);
                    this.maxPushSeq = Number(
                        `${(await this.readLocalDatabase(localOwner, (pouch) => pouch.info())).update_seq}`.split(
                            "-"
                        )[0]
                    );
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    this.updateInfo();
                    const docArrivedOnStart = this.docArrived;
                    const docSentOnStart = this.docSent;
                    this.abortController();
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const syncHandler = localDB.sync<EntryDoc>(gc.target, {
                        ...syncOption,
                        push: { ...syncOption.push, ...push },
                    });
                    settleStart?.({ status: "started" });
                    const syncMode = "sync";
                    const syncResult = await this.processSync(
                        syncHandler,
                        showResult,
                        docSentOnStart,
                        docArrivedOnStart,
                        syncMode,
                        retrying,
                        true,
                        gc.controlRevision
                    );

                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (syncResult == "DONE") {
                        return true;
                    }
                    if (syncResult == "FAILED") {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (syncResult == "NEED_RESURRECT") {
                        this.abortController();
                        return async () => {
                            if (this.continuousStopRequested) {
                                return COUCHDB_REPLICATION_FAILED;
                            }
                            return await this.runContinuousReplication(this.originalSetting, showResult, false);
                        };
                    }
                    if (syncResult == "NEED_RETRY") {
                        return retryWithSmallerBatches();
                    }
                } finally {
                    gcSession.abort();
                    await this.closeRemoteConnection(ret);
                }
            }
            return caughtUp === true ||
                caughtUp === ONE_SHOT_REPLICATION_ALREADY_RUNNING ||
                caughtUp instanceof UnsupportedEncryptedDocumentFormatError
                ? COUCHDB_REPLICATION_FAILED
                : caughtUp;
        });
        // The shared lock enters the owner synchronously. A competing instance
        // cannot use that owner's result or execute its retry continuation.
        if (!ownsSharedAttempt) {
            return COUCHDB_REPLICATION_FAILED;
        }
        let next: ContinuousStep;
        try {
            next = await shared;
        } catch (error) {
            if (!(error instanceof GCTransitionPullRetry)) {
                throw error;
            }
            next = retryWithSmallerBatches(error.networkFailure);
        }
        return typeof next === "function" ? await next() : next;
    }

    closeReplication(): Promise<void> {
        const hadController = !!this.controller;
        const stopped = this.terminateSync();
        if (!hadController) {
            return stopped;
        }
        this.syncStatus = "CLOSED";
        this.log(this.translate("liveSyncReplicator.replicationClosed"));
        this.updateInfo();
        return stopped;
    }

    async tryResetRemoteDatabase(setting: RemoteDBSettings) {
        // Cancellation may precede creation of the live controller. Settle the
        // provider-owned task before starting exclusive remote maintenance.
        await this.closeReplication();
        const con = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof con == "string") {
            throw new Error(con);
        }
        try {
            await con.db.destroy();
            this.log(this.translate("liveSyncReplicator.remoteDbDestroyed"), LOG_LEVEL_NOTICE);
        } catch (ex) {
            this.log(this.translate("liveSyncReplicator.remoteDbDestroyError"), LOG_LEVEL_NOTICE);
            this.log(ex, LOG_LEVEL_NOTICE);
            throw ex;
        } finally {
            await this.closeRemoteConnection(con);
        }
        await this.tryCreateRemoteDatabase(setting);
    }
    async tryCreateRemoteDatabase(setting: RemoteDBSettings) {
        await this.closeReplication();
        const con2 = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);

        if (typeof con2 === "string") {
            throw new Error(con2);
        }
        await this.closeRemoteConnection(con2);
        // Recreate salt
        clearHandlers();
        if (!(await this.ensurePBKDF2Salt(setting, true, false))) {
            throw new Error("Could not ensure PBKDF2 salt (Security Seed)");
        }
        this.log(this.translate("liveSyncReplicator.remoteDbCreatedOrConnected"), LOG_LEVEL_NOTICE);
    }
    async markRemoteLocked(setting: RemoteDBSettings, locked: boolean, lockByClean: boolean) {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            throw new Error(dbRet);
        }

        await this.withRemoteConnection(dbRet, async (db) => {
            if (!(await checkRemoteVersion(db, this.migrate.bind(this), VER))) {
                this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                throw new Error("The remote database version is not compatible");
            }
            const defInitPoint: EntryMilestoneInfo = {
                _id: MILESTONE_DOCID,
                type: "milestoneinfo",
                created: Date.now(),
                locked: locked,
                cleaned: lockByClean,
                accepted_nodes: [this.nodeid],
                node_chunk_info: { [this.nodeid]: currentVersionRange },
                node_info: {},
                tweak_values: {},
            };

            const remoteMilestone: EntryMilestoneInfo = {
                ...defInitPoint,
                ...(await resolveWithIgnoreKnownError(db.get(MILESTONE_DOCID), defInitPoint)),
            };
            remoteMilestone.node_chunk_info = { ...defInitPoint.node_chunk_info, ...remoteMilestone.node_chunk_info };
            remoteMilestone.accepted_nodes = [this.nodeid];
            remoteMilestone.locked = locked;
            remoteMilestone.cleaned = remoteMilestone.cleaned || lockByClean;
            if (locked) {
                this.log(this.translate("liveSyncReplicator.lockRemoteDb"), LOG_LEVEL_NOTICE);
            } else {
                this.log(this.translate("liveSyncReplicator.unlockRemoteDb"), LOG_LEVEL_NOTICE);
            }
            const result = await db.put(remoteMilestone);
            if (!result.ok) {
                throw new Error("Could not update the remote database lock state");
            }
        });
    }
    async markRemoteResolved(setting: RemoteDBSettings) {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            throw new Error(dbRet);
        }

        await this.withRemoteConnection(dbRet, async (db) => {
            if (!(await checkRemoteVersion(db, this.migrate.bind(this), VER))) {
                this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                throw new Error("The remote database version is not compatible");
            }
            const defInitPoint: EntryMilestoneInfo = {
                _id: MILESTONE_DOCID,
                type: "milestoneinfo",
                created: Date.now(),
                locked: false,
                accepted_nodes: [this.nodeid],
                node_info: {},
                node_chunk_info: { [this.nodeid]: currentVersionRange },
                tweak_values: {},
            };
            // check local database hash status and remote replicate hash status
            const remoteMilestone: EntryMilestoneInfo = {
                ...defInitPoint,
                ...(await resolveWithIgnoreKnownError(db.get(MILESTONE_DOCID), defInitPoint)),
            };
            remoteMilestone.node_chunk_info = { ...defInitPoint.node_chunk_info, ...remoteMilestone.node_chunk_info };
            remoteMilestone.accepted_nodes = Array.from(new Set([...remoteMilestone.accepted_nodes, this.nodeid]));
            this.log(this.translate("liveSyncReplicator.markDeviceResolved"), LOG_LEVEL_NOTICE);
            const result = await db.put(remoteMilestone);
            if (result.ok) {
                this.log(this.translate("liveSyncReplicator.remoteDbMarkedResolved"), LOG_LEVEL_VERBOSE);
            } else {
                this.log(this.translate("liveSyncReplicator.couldNotMarkResolveRemoteDb"), LOG_LEVEL_NOTICE);
                throw new Error("Could not mark the remote database as resolved");
            }
        });
    }

    async connectRemoteCouchDBWithSetting(
        settings: RemoteDBSettings,
        isMobile: boolean,
        performSetup: boolean = false,
        skipInfo: boolean = false,
        connectionOptions?: RemoteConnectionOpenOptions
    ): Promise<string | OwnedCouchDBConnection<EntryDoc>> {
        const opened = await this.openRemoteCouchDBWithSetting(
            settings,
            isMobile,
            performSetup,
            skipInfo,
            connectionOptions
        );
        return "error" in opened ? opened.error.message : opened;
    }

    private async connectRemoteCouchDBWithOutcome(
        ...args: Parameters<LiveSyncCouchDBReplicator["connectRemoteCouchDBWithSetting"]>
    ): Promise<CouchDBConnectionOpenResult<EntryDoc>> {
        if (
            this.connectRemoteCouchDBWithSetting !== LiveSyncCouchDBReplicator.prototype.connectRemoteCouchDBWithSetting
        ) {
            const opened = await this.connectRemoteCouchDBWithSetting(...args);
            return typeof opened === "string" ? { error: new Error(opened) } : opened;
        }
        return await this.openRemoteCouchDBWithSetting(...args);
    }

    private async openRemoteCouchDBWithSetting(
        settings: RemoteDBSettings,
        isMobile: boolean,
        performSetup: boolean = false,
        skipInfo: boolean = false,
        connectionOptions?: RemoteConnectionOpenOptions
    ): Promise<CouchDBConnectionOpenResult<EntryDoc>> {
        if (settings.encrypt && settings.passphrase === "" && !settings.permitEmptyPassphrase) {
            return { error: new Error("Empty passphrases cannot be used without explicit permission") };
        }
        const customHeaders = parseHeaderValues(settings.couchDB_CustomHeaders);
        const auth = (
            settings.useJWT
                ? {
                      jwtAlgorithm: settings.jwtAlgorithm,
                      jwtKey: settings.jwtKey,
                      jwtExpDuration: settings.jwtExpDuration,
                      jwtKid: settings.jwtKid,
                      jwtSub: settings.jwtSub,
                      type: "jwt",
                  }
                : {
                      username: settings.couchDB_USER,
                      password: settings.couchDB_PASSWORD,
                      type: "basic",
                  }
        ) satisfies CouchDBCredentials;
        const args: Parameters<IRemoteService["connect"]> = [
            settings.couchDB_URI.replace(/\/+$/, "") +
                (settings.couchDB_DBNAME == "" ? "" : "/" + settings.couchDB_DBNAME),
            auth,
            settings.disableRequestURI || isMobile,
            settings.encrypt ? settings.passphrase : false,
            settings.useDynamicIterationCount,
            performSetup,
            skipInfo,
            settings.enableCompression,
            customHeaders,
            settings.useRequestAPI,
            async () => await this.getReplicationPBKDF2Salt(settings),
            {
                ...connectionOptions,
                encryptionAlgorithm: settings.E2EEAlgorithm,
                encryptInternalMetadata: usesEncryptedInternalMetadata(settings),
                acceptUnencryptedContent: settings.acceptUnencryptedContent === true,
                useCouchDBCacheControlHeadersOnly: settings.useCouchDBCacheControlHeadersOnly === true,
            },
        ];
        const remote = this.env.services.remote;
        if (remote.openCouchDBConnection) {
            return await remote.openCouchDBConnection(...args);
        }
        const opened = await remote.connect(...args);
        return typeof opened === "string" ? { error: new Error(opened) } : opened;
    }

    private async openOwnedConnection<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        performSetup: boolean = false
    ): Promise<OwnedCouchDBConnection<T>> {
        const ret = await this.connectRemoteCouchDBWithOutcome(settings, this.isMobile(), performSetup, true);
        if ("error" in ret) {
            throw new Error(`${this.translate("liveSyncReplicator.couldNotConnectToServer")}:${ret.error.message}`, {
                cause: ret.error,
            });
        }
        return ret as unknown as OwnedCouchDBConnection<T>;
    }

    /**
     * Opens a raw PouchDB handle for compatibility with earlier Commonlib
     * consumers.
     *
     * @deprecated Use {@link connectRemoteCouchDBWithSetting} and close the
     * complete owned connection after use.
     */
    async _ensureConnection<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        performSetup: boolean = false
    ): Promise<PouchDB.Database<T>> {
        return (await this.openOwnedConnection<T>(settings, performSetup)).db;
    }

    private createVaultRemoteLocalDocuments(settings: RemoteDBSettings, db: PouchDB.Database<DatabaseEntry>) {
        return createVaultRemoteLocalDocuments(db, settings, async () => {
            // The default local-document format bootstraps encryption. This read never provisions a Seed.
            const parameters = await this.fetchRemoteDocument(settings, DOCID_SYNC_PARAMETERS, db);
            if (!parameters || !("pbkdf2salt" in parameters) || typeof parameters.pbkdf2salt !== "string") {
                throw new Error("The Security Seed is unavailable for remote local documents.");
            }
            const seed = base64ToArrayBufferInternalBrowser(parameters.pbkdf2salt);
            if (seed.byteLength !== SECURITY_SEED_BYTES) {
                throw new Error("The Security Seed is invalid for remote local documents.");
            }
            return new Uint8Array(seed);
        });
    }

    /**
     * Fetch a document from the remote database directly.
     * @param settings RemoteDBSettings for the connection.
     * @param id Document ID to fetch.
     * @param db Optional PouchDB instance to use instead of opening a connection.
     * @param options Follow the Vault's encryption settings for local documents when requested.
     * @returns The fetched document or false if the document does not exist.
     * @throws {Error} Other errors that may occur during the fetch operation.
     */
    async fetchRemoteDocument<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        id: string,
        db?: PouchDB.Database<T>,
        options?: RemoteDocumentOptions
    ): Promise<T | false> {
        const connection = db === undefined ? await this.openOwnedConnection<T>(settings) : undefined;
        const connDB = db ?? connection!.db;
        try {
            if (options?.followVaultEncryption) {
                return (await this.createVaultRemoteLocalDocuments(settings, connDB).read<T>(id)) ?? false;
            }
            return await connDB.get(id);
        } catch (ex: unknown) {
            if (!options?.followVaultEncryption && isErrorOfMissingDoc(ex)) {
                return false;
            }
            throw ex;
        } finally {
            if (connection) {
                await this.closeRemoteConnection(connection);
            }
        }
    }
    /**
     * Put a document to the remote database directly.
     * @param settings RemoteDBSettings for the connection.
     * @param doc Document to put.
     * @param db Optional PouchDB instance to use instead of opening a connection.
     * @param options Follow the Vault's encryption settings for local documents when requested.
     * @returns Response from the remote database.
     * @throws {Error} If the document could not be put.
     */
    async putRemoteDocument<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        doc: T,
        db?: PouchDB.Database<T>,
        options?: RemoteDocumentOptions
    ): Promise<PouchDB.Core.Response> {
        // The default path also writes synchronisation parameters during remote setup.
        const connection =
            db === undefined ? await this.openOwnedConnection<T>(settings, !options?.followVaultEncryption) : undefined;
        const connDB = db ?? connection!.db;
        try {
            if (options?.followVaultEncryption) {
                const prepared = await this.createVaultRemoteLocalDocuments(settings, connDB).prepare(doc);
                return await prepared.write();
            }
            return await connDB.put(doc);
        } finally {
            if (connection) {
                await this.closeRemoteConnection(connection);
            }
        }
    }

    async fetchRemoteChunks(
        missingChunks: string[],
        showResult: boolean,
        setting: RemoteDBSettings = this.currentSettings
    ): Promise<false | EntryLeaf[]> {
        const ret = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), false, true);
        if (typeof ret === "string") {
            this.log(
                `${this.translate("liveSyncReplicator.couldNotConnectToServer")} ${ret} `,
                showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                "fetch"
            );
            throw new RemoteRequestError(ret);
        }
        return await this.withRemoteConnection(ret, async (db) => {
            const compatible = await checkRemoteVersion(db, this.migrate.bind(this), VER);
            if (!compatible) {
                throw new RemoteRequestError("Remote database version is incompatible");
            }
            const remoteChunks = await db.allDocs({ keys: missingChunks, include_docs: true });
            const errorRows = remoteChunks.rows.filter((e) => "error" in e);
            if (errorRows.length > 0) {
                this.log(
                    `Some requested chunks were not found in the remote database.`,
                    showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                    "fetch"
                );
                this.log(`Requested chunks: ${missingChunks.join(",")}`, LOG_LEVEL_VERBOSE);
                this.log(
                    `Error chunks: ${errorRows.map((e) => (e as { key?: string }).key).join(",")}`,
                    LOG_LEVEL_VERBOSE
                );
            }

            return remoteChunks.rows
                .filter((e) => !("error" in e))
                .map((e) => (e as { doc?: EntryLeaf }).doc)
                .filter((e): e is EntryLeaf => e !== undefined);
        });
    }

    async tryConnectRemote(setting: RemoteDBSettings, showResult: boolean = true): Promise<boolean> {
        const db = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof db === "string") {
            this.log(
                this.translate("liveSyncReplicator.couldNotConnectTo", {
                    uri: setting.couchDB_URI,
                    name: setting.couchDB_DBNAME,
                    db,
                }),
                LOG_LEVEL_NOTICE
            );
            return false;
        }
        return await this.withRemoteConnection(db, async () => {
            this.log(`Connected to ${db.info.db_name} successfully`, LOG_LEVEL_NOTICE);
            return true;
        });
    }

    async resetRemoteTweakSettings(setting: RemoteDBSettings): Promise<void> {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return;
        }

        await this.withRemoteConnection(dbRet, async (db) => {
            if (!(await checkRemoteVersion(db, this.migrate.bind(this), VER))) {
                this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                return;
            }
            // check local database hash status and remote replicate hash status
            try {
                const remoteMilestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
                remoteMilestone.tweak_values = {};
                await db.put(remoteMilestone);
                this.log(`tweak values on the remote database have been cleared`, LOG_LEVEL_VERBOSE);
            } catch (ex) {
                // While trying unlocking and not exist on the remote, it is not normal.
                this.log(`Could not retrieve remote milestone`, LOG_LEVEL_NOTICE);
                throw ex;
            }
        });
    }

    async setPreferredRemoteTweakSettings(setting: RemoteDBSettings): Promise<void> {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            throw new Error(dbRet);
        }

        await this.withRemoteConnection(dbRet, async (db) => {
            if (!(await checkRemoteVersion(db, this.migrate.bind(this), VER))) {
                this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                throw new Error("The remote database version is not compatible");
            }
            // check local database hash status and remote replicate hash status
            try {
                const remoteMilestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
                remoteMilestone.tweak_values[DEVICE_ID_PREFERRED] = getEffectiveTweakValues(setting);
                await db.put(remoteMilestone);
                this.log(`Preferred tweak values has been registered`, LOG_LEVEL_VERBOSE);
            } catch (ex) {
                // While trying unlocking and not exist on the remote, it is not normal.
                this.log(`Could not retrieve remote milestone`, LOG_LEVEL_NOTICE);
                throw ex;
            }
        });
    }

    async getRemotePreferredTweakValues(setting: RemoteDBSettings): Promise<RemotePreferredTweakResult> {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        let dbRet: Awaited<ReturnType<typeof this.connectRemoteCouchDBWithSetting>>;
        try {
            dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        } catch (ex) {
            this.log(`Could not connect to the remote database`, LOG_LEVEL_NOTICE);
            this.log(ex, LOG_LEVEL_VERBOSE);
            return {
                status: RemotePreferredTweakStatuses.UNAVAILABLE,
                error: ex,
            };
        }
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return {
                status: RemotePreferredTweakStatuses.UNAVAILABLE,
                error: new Error(dbRet),
            };
        }
        return await this.withRemoteConnection(dbRet, async (db) => {
            try {
                if (!(await checkRemoteVersion(db, this.migrate.bind(this), VER))) {
                    const error = new Error("The remote database version is not compatible");
                    this.log(this.translate("liveSyncReplicator.remoteDbCorrupted"), LOG_LEVEL_NOTICE);
                    return {
                        status: RemotePreferredTweakStatuses.UNAVAILABLE,
                        error,
                    };
                }
            } catch (ex) {
                this.log(`Could not check the remote database version`, LOG_LEVEL_NOTICE);
                this.log(ex, LOG_LEVEL_VERBOSE);
                return {
                    status: RemotePreferredTweakStatuses.UNAVAILABLE,
                    error: ex,
                };
            }

            try {
                const remoteMilestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
                if (!remoteMilestone) {
                    return {
                        status: RemotePreferredTweakStatuses.NOT_CONFIGURED,
                        reason: RemotePreferredTweakNotConfiguredReasons.MILESTONE_MISSING,
                    };
                }
                const preferred = remoteMilestone.tweak_values?.[DEVICE_ID_PREFERRED];
                if (!preferred) {
                    return {
                        status: RemotePreferredTweakStatuses.NOT_CONFIGURED,
                        reason: RemotePreferredTweakNotConfiguredReasons.PREFERRED_VALUES_MISSING,
                    };
                }
                return {
                    status: RemotePreferredTweakStatuses.AVAILABLE,
                    values: preferred,
                };
            } catch (ex) {
                if (isErrorOfMissingDoc(ex)) {
                    return {
                        status: RemotePreferredTweakStatuses.NOT_CONFIGURED,
                        reason: RemotePreferredTweakNotConfiguredReasons.MILESTONE_MISSING,
                    };
                }
                this.log(`Could not retrieve remote milestone`, LOG_LEVEL_NOTICE);
                this.log(ex, LOG_LEVEL_VERBOSE);
                return {
                    status: RemotePreferredTweakStatuses.UNAVAILABLE,
                    error: ex,
                };
            }
        });
    }

    async compactRemote(setting: RemoteDBSettings): Promise<boolean> {
        const uri =
            setting.couchDB_URI.replace(/\/+$/, "") +
            (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return false;
        }

        return await this.withRemoteConnection(dbRet, async (db) => (await db.compact({ interval: 1000 })).ok);
    }

    async getRemoteStatus(setting: RemoteDBSettings): Promise<RemoteDBStatus | false> {
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            const uri =
                setting.couchDB_URI.replace(/\/+$/, "") +
                (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return false;
        }
        return await this.withRemoteConnection(dbRet, async (db) => {
            const info = await db.info();
            return {
                ...info,
                estimatedSize: (info as { sizes?: { file?: number } })?.sizes?.file || 0,
            };
        });
    }

    async countCompromisedChunks(setting: RemoteDBSettings = this.currentSettings): Promise<number | boolean> {
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            const uri =
                setting.couchDB_URI.replace(/\/+$/, "") +
                (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return false;
        }
        return await this.withRemoteConnection(dbRet, countCompromisedChunks);
    }

    private async connectForJoinedDevices(setting: RemoteDBSettings): Promise<OwnedCouchDBConnection<EntryDoc>> {
        let result: string | OwnedCouchDBConnection<EntryDoc>;
        try {
            result = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), false);
        } catch {
            throw new Error("Could not connect to remote CouchDB for joined-device management.");
        }
        if (typeof result === "string") {
            throw new Error("Could not connect to remote CouchDB for joined-device management.");
        }
        return result;
    }

    private async getOwnJoinedDeviceId(): Promise<string> {
        const nodeInfo = await this.rawDatabase.get<EntryNodeInfo>(NODEINFO_DOCID);
        const nodeId = nodeInfo?.nodeid;
        if (typeof nodeId !== "string" || nodeId.trim().length === 0) {
            throw new Error("The local node identity is unavailable.");
        }
        return nodeId;
    }

    private async readGcAdmission(
        localOwner: LiveSyncLocalDB,
        local: PouchDB.Database<EntryDoc>,
        remote: IdentifiedDatabase,
        { mode = "strict", controlRows, compatibility }: GCConnectionAdmissionOptions = {}
    ) {
        const [milestone, remoteDatabaseId, databaseId, node, rows] = await Promise.all([
            remote.get<EntryMilestoneInfo>(MILESTONE_DOCID),
            remote.id(),
            this.readLocalDatabase(localOwner, (pouch) => (pouch as IdentifiedDatabase).id()),
            this.readLocalDatabase(localOwner, (pouch) => pouch.get<EntryNodeInfo>(NODEINFO_DOCID)),
            controlRows ?? readGcControlRows(remote),
        ]);
        if (
            this.rawDatabase !== local ||
            !isPositiveSafeInteger(milestone.created) ||
            !databaseId ||
            !remoteDatabaseId ||
            !node.nodeid
        ) {
            throw new Error("The CouchDB garbage collection binding could not be verified.");
        }
        const binding: GcLocalBinding = {
            remoteId: remoteSummaryInstanceId(remoteDatabaseId, milestone.created),
            deviceId: node.nodeid,
            databaseId,
        };
        const deviceIds = agreementMilestoneDeviceIds(milestone);
        const authority = projectGcAuthority(rows, binding, deviceIds, mode);
        if (compatibility) {
            requireCouchDBGCFullPull(
                compatibility.setting,
                compatibility.gcOperation === true || authority.gc !== undefined
            );
            if (mode !== "freshFetchDiscovery") {
                requireCouchDBGCPhysicalBinding(
                    await this.readLocalDatabase(localOwner, readPhysicalGCPosition),
                    binding.remoteId
                );
            }
        }
        const forFreshFetch = mode === "freshFetch" || mode === "freshFetchDiscovery";
        if (forFreshFetch && authority.gc && milestone.locked !== false) {
            throw new Error("The CouchDB database is locked for Fetch.");
        }
        return { binding, authority, deviceIds };
    }

    private async checkCouchDBGCBeforeMilestoneWrite(
        setting: RemoteDBSettings,
        db: PouchDB.Database<EntryDoc>,
        deviceId: string,
        registeringDevice: boolean
    ): Promise<void> {
        const remote = db as IdentifiedDatabase & { type?: () => string };
        if (remote.type?.() !== "http") {
            return;
        }
        try {
            const localOwner = this.database;
            const rows = await readGcControlRows(remote);
            if (isMissingDeviceAgreementControl(rows)) {
                requireCouchDBGCPhysicalBinding(await this.readLocalDatabase(localOwner, readPhysicalGCPosition));
                return;
            }
            const { authority, binding } = await this.readGcAdmission(
                localOwner,
                localOwner.localDatabase,
                remote,
                { mode: "knownEnrolments", controlRows: rows, compatibility: { setting } }
            );
            if (
                registeringDevice &&
                (binding.deviceId !== deviceId ||
                    !authority.members?.some(
                        (member) => member.deviceId === deviceId && member.databaseId === binding.databaseId
                    ))
            ) {
                throw new Error("The local CouchDB garbage collection enrolment could not be verified.");
            }
        } catch (cause) {
            if (cause instanceof CouchDBGCTransferBlockedError) {
                throw cause;
            }
            throw new GcAdmissionChangedError(
                "The CouchDB garbage collection device registration could not be verified.",
                {
                    cause,
                }
            );
        }
    }

    private async readGCPushOptions(
        localOwner: LiveSyncLocalDB,
        remoteId?: string
    ): Promise<Pick<PouchDB.Replication.ReplicateOptions, "filter">> {
        if (!remoteId) {
            return {};
        }
        const rows = await this.readLocalDatabase(localOwner, readGcControlRows);
        return requiresGCControlPushFilter(rows, remoteId) ? { filter: excludesGCControl } : {};
    }

    private async checkCouchDBGcFreshFetch(
        setting: RemoteDBSettings,
        localOwner: LiveSyncLocalDB,
        local: PouchDB.Database<EntryDoc>,
        remote: IdentifiedDatabase,
        scope: CouchDBGcFreshFetchScope
    ): Promise<string | null> {
        try {
            const { authority, binding } = await this.readGcAdmission(localOwner, local, remote, {
                mode: "freshFetch",
                compatibility: { setting },
            });
            const state = checkGcFreshFetchScope(getGcFreshFetchState(binding, authority), scope);
            if (state.membership !== "new") {
                throw new Error("An explicit CouchDB Fetch requires a new local database and node ID.");
            }
            return authority.revision;
        } catch (cause) {
            if (cause instanceof CouchDBGCTransferBlockedError) {
                throw cause;
            }
            throw new GcAdmissionChangedError("The CouchDB garbage collection Fetch admission could not be verified.", {
                cause,
            });
        }
    }

    private async prepareCouchDBGcFreshFetch(
        setting: RemoteDBSettings,
        localOwner: LiveSyncLocalDB,
        local: PouchDB.Database<EntryDoc>,
        remote: PouchDB.Database<EntryDoc>,
        scope: CouchDBGcFreshFetchScope,
        signal: AbortSignal
    ): Promise<PreparedGcTransfer> {
        const checkFreshFetch = async () => {
            signal.throwIfAborted();
            const revision = await this.checkCouchDBGcFreshFetch(
                setting,
                localOwner,
                local,
                remote as IdentifiedDatabase,
                scope
            );
            signal.throwIfAborted();
            return revision;
        };
        const controlRevision = await checkFreshFetch();
        await this.reserveFreshGCPosition(localOwner, local, scope);
        return { controlRevision, target: remote, checkFreshFetch };
    }

    private async reserveFreshGCPosition(
        localOwner: LiveSyncLocalDB,
        local: PouchDB.Database<EntryDoc>,
        { binding, completedGeneration }: CouchDBGcFreshFetchScope
    ): Promise<void> {
        if (completedGeneration === 0) {
            return;
        }
        await localOwner.managers.entryManager.withGCTransition(async () => {
            const [databaseId, node] = await this.readLocalDatabase(localOwner, (pouch) =>
                Promise.all([(pouch as IdentifiedDatabase).id(), pouch.get<EntryNodeInfo>(NODEINFO_DOCID)])
            );
            if (this.rawDatabase !== local || databaseId !== binding.databaseId || node.nodeid !== binding.deviceId) {
                throw new GcAdmissionChangedError("The local database changed before Coordinated GC Fetch.");
            }
            const existing = await this.readLocalDatabase(localOwner, (pouch) => readGcLocalState(pouch, binding));
            await reserveGCGeneration(local, binding, existing, completedGeneration);
        });
    }

    private async prepareGcTransfer(
        setting: RemoteDBSettings,
        localOwner: LiveSyncLocalDB,
        local: PouchDB.Database<EntryDoc>,
        db: PouchDB.Database<EntryDoc>,
        {
            signal,
            cancellationRequested,
            pullForGC,
        }: {
            signal: AbortSignal;
            cancellationRequested: () => boolean;
            pullForGC?: (controlRevision: string | null) => Promise<void>;
        }
    ): Promise<PreparedGcTransfer | CouchDBReplicationFailure> {
        const remote = db as IdentifiedDatabase & { type?: () => string };
        if (remote.type?.() !== "http") {
            return { target: db };
        }
        const checkActive = () => {
            if (signal.aborted || cancellationRequested() || this.rawDatabase !== local) {
                throw new Error("The CouchDB garbage collection transfer has stopped.");
            }
        };
        try {
            const resultPages = this.createVaultRemoteLocalDocuments(setting, remote);
            const withSameManagementBinding = <T>(binding: GcLocalBinding, use: (context: CouchDBGcContext) => Promise<T>) =>
                this.withCouchDBGcManagement(setting, signal, (context) => {
                    checkActive();
                    if (!sameGcLocalBinding(context.binding, binding)) {
                        throw new GcAdmissionChangedError("The CouchDB garbage collection binding has changed.");
                    }
                    return use({
                        ...context,
                        checkActive: () => {
                            checkActive();
                            context.checkActive();
                        },
                    });
                });
            const prepared = await prepareGcTransfer(
                setting,
                {
                    db: local,
                    read: (operation) => this.readLocalDatabase(localOwner, operation),
                    get managers() {
                        return localOwner.managers;
                    },
                },
                remote,
                {
                    readLocalMergeSettings: () => this.env.services.setting?.currentSettings() ?? setting,
                    readAdmission: () =>
                        this.readGcAdmission(localOwner, local, remote, {
                            mode: "knownEnrolments",
                            compatibility: { setting },
                        }),
                    resultPages,
                    serviceRepairs: async (binding) => {
                        const retained = await this.readLocalDatabase(localOwner, (pouch) =>
                            createGcCollectorRecoveryStore(
                                pouch,
                                binding,
                                createGcChunkVerifier(setting, localOwner.managers.hashManager)
                            ).read()
                        );
                        if (!retained) {
                            return false;
                        }
                        await withSameManagementBinding(binding, (context) => serviceCouchDBGcRepairs(context));
                        return true;
                    },
                    requestRepair: (binding, deletion) =>
                        withSameManagementBinding(binding, (context) => requestCouchDBGcChunkRepair(context, deletion)),
                    checkActive,
                    withP2PPausedForGC: (operation) => withP2PPausedForGC(this.env.services.replication, operation),
                    withLocalGCTransition: (operation) =>
                        localOwner.managers.entryManager.withGCTransition(operation),
                    pullForGC,
                }
            );
            if (prepared.applied) {
                this.notifyCouchDBGcApplied(prepared.applied);
            }
            return prepared;
        } catch (error) {
            if (error instanceof UnsupportedEncryptedDocumentFormatError || error instanceof GCTransitionPullRetry) {
                throw error;
            }
            if (!signal.aborted && !cancellationRequested()) {
                this.log(error, LOG_LEVEL_NOTICE, "sync");
            }
            return couchDBReplicationFailureFromError(error);
        }
    }

    /** Route the GC Pull through the same receive queue and checkpoint as ordinary replication. */
    private async pullForGCTransition(
        local: PouchDB.Database<EntryDoc>,
        remote: PouchDB.Database<EntryDoc>,
        syncOptions: PouchDB.Replication.SyncOptions,
        showResult: boolean,
        controlRevision: string | null
    ): Promise<void> {
        const pull = local.replicate.from(remote, syncOptions);
        const result = await this.processSyncWithOutcome(
            pull,
            showResult,
            this.docSent,
            this.docArrived,
            "pullOnly",
            false,
            false,
            controlRevision
        );
        if (result instanceof UnsupportedEncryptedDocumentFormatError) {
            throw result;
        }
        if (result.action === "NEED_RETRY") {
            throw new GCTransitionPullRetry(result.networkFailure);
        }
        if (result.action === "DONE") {
            const completion = await pull;
            if (completion.status === "complete" && completion.doc_write_failures === 0) {
                return;
            }
        }
        const message = "The Pull required to apply the Coordinated GC generation did not complete.";
        if ("networkFailure" in result && result.networkFailure) {
            throw new ReplicationNetworkError(message, result.networkFailure);
        }
        throw new Error(message);
    }

    private notifyCouchDBGcApplied(position: GcLocalBinding & { lastAppliedGC: number }): void {
        const notify = this.env.services.replication?.onCouchDBGcApplied;
        if (notify) {
            void Promise.resolve()
                .then(() => notify(position))
                .catch((error: unknown) => this.log(error, LOG_LEVEL_VERBOSE, "sync"));
        }
    }

    private async withCouchDBGcManagement<T>(
        setting: RemoteDBSettings,
        signal: AbortSignal | undefined,
        use: (context: CouchDBGcMembershipContext) => Promise<T>,
        mode: Exclude<DeviceAgreementProjectionMode, "freshFetchDiscovery"> = "strict",
        intent: "participate" | "inspect" = "participate"
    ): Promise<T> {
        const settings = { ...setting, acceptUnencryptedContent: false };
        const options: GCConnectionAdmissionOptions = { mode };
        if (intent !== "inspect") {
            options.compatibility = { setting: settings, gcOperation: true };
        }
        const localOwner = this.database;
        const local = localOwner.localDatabase;
        const checkActive = () => {
            signal?.throwIfAborted();
            if (this.rawDatabase !== local) {
                throw new Error("The collector's local database changed during CouchDB garbage collection.");
            }
        };
        checkActive();
        const connection = await this.openOwnedConnection<EntryDoc>(settings);
        return await this.withRemoteConnection(connection, async (db) => {
            const remote = db as IdentifiedDatabase & { type?: () => string };
            if (remote.type?.() !== "http") {
                throw new Error("CouchDB garbage collection requires a CouchDB connection.");
            }
            const { binding } = await this.readGcAdmission(localOwner, local, remote, options);
            const readAuthority = async () => {
                checkActive();
                const current = await this.readGcAdmission(localOwner, local, remote, options);
                if (!sameGcLocalBinding(current.binding, binding)) {
                    throw new Error("The collector's database enrolment changed during CouchDB garbage collection.");
                }
                checkActive();
                return current.authority;
            };
            const documents = this.createVaultRemoteLocalDocuments(settings, remote);
            return await use({
                binding,
                local,
                remote,
                documents,
                summaries: createDeviceSyncSummaryStore(documents, checkActive, async () => {
                    await readAuthority();
                }),
                readAuthority,
                readAppliedPosition: async () => {
                    checkActive();
                    const state = await this.readLocalDatabase(localOwner, (pouch) => readGcLocalState(pouch, binding));
                    checkActive();
                    return state?.lastAppliedGC ?? null;
                },
                ensureOwnMilestoneRecord: async () => {
                    const milestone = await remote.get<EntryMilestoneInfo>(MILESTONE_DOCID);
                    assertSummaryReadmissionOpen(milestone);
                    if (agreementMilestoneDeviceIds(milestone).includes(binding.deviceId)) {
                        return;
                    }
                    const status = await ensureRemoteIsCompatible(
                        milestone,
                        settings,
                        binding.deviceId,
                        currentVersionRange,
                        {
                            app_version: this.env.services.API.getAppVersion(),
                            plugin_version: this.env.services.API.getPluginVersion(),
                            vault_name: this.env.services.vault.vaultName(),
                            device_name: this.env.services.vault.getVaultName(),
                            progress: "",
                            platform: this.env.services.API.getPlatform(),
                        },
                        async (updated) => {
                            await readAuthority();
                            await remote.put(updated);
                        }
                    );
                    if (
                        status !== "OK" ||
                        !agreementMilestoneDeviceIds(await remote.get<EntryMilestoneInfo>(MILESTONE_DOCID)).includes(
                            binding.deviceId
                        )
                    ) {
                        throw new Error("The local device could not restore its remote Milestone record.");
                    }
                },
                verifyChunk: createGcChunkVerifier(settings, localOwner.managers.hashManager),
                checkActive,
            });
        });
    }

    /** Execute one explicitly confirmed, bounded collection on the configured remote. */
    async enrolCouchDBGc(
        setting: RemoteDBSettings,
        request: CouchDBGcEnrolmentRequest = {}
    ): Promise<CouchDBGcEnrolmentResult> {
        return this.withCouchDBGcManagement(setting, request.signal, enrolCouchDBGcControl);
    }

    async getCouchDBGcFreshFetchState(setting: RemoteDBSettings): Promise<CouchDBGcFreshFetchState | undefined> {
        const localOwner = this.database;
        const local = localOwner.localDatabase;
        const connection = await this.openOwnedConnection<EntryDoc>({ ...setting, acceptUnencryptedContent: false });
        return await this.withRemoteConnection(connection, async (db) => {
            const remote = db as IdentifiedDatabase;
            const rows = await readGcControlRows(remote);
            if (isMissingDeviceAgreementControl(rows)) {
                return undefined;
            }
            const { binding, authority } = await this.readGcAdmission(
                localOwner,
                local,
                remote,
                { mode: "freshFetchDiscovery", controlRows: rows, compatibility: { setting } }
            );
            return getGcFreshFetchState(binding, authority);
        });
    }

    async pullCouchDBGcFreshFetch(setting: RemoteDBSettings, scope: CouchDBGcFreshFetchScope): Promise<boolean> {
        const result = await this.runOneShotReplication(
            setting,
            true,
            false,
            "pullOnly",
            false,
            undefined,
            undefined,
            scope
        );
        return result === true;
    }

    /** Reserve the verified scope on the fresh database before the streaming Fetch begins. */
    async reserveCouchDBGcFreshPull(scope: CouchDBGcFreshFetchScope): Promise<void> {
        const localOwner = this.database;
        await this.reserveFreshGCPosition(localOwner, localOwner.localDatabase, scope);
    }

    async completeCouchDBGcFreshFetch(setting: RemoteDBSettings, scope: CouchDBGcFreshFetchScope): Promise<void> {
        const localOwner = this.database;
        await this.withCouchDBGcManagement(
            setting,
            undefined,
            async (context) => {
                await completeGcFreshFetch(
                    {
                        ...context,
                        initialiseFreshPosition: (generation, allowCreate) =>
                            this.readLocalDatabase(localOwner, (pouch) => {
                                context.checkActive();
                                return initialiseGcFreshFetchPosition(pouch, context.binding, generation, allowCreate);
                            }),
                        compareAndSwap: (revision, members, gc) =>
                            writeCouchDBGcControl(context, revision, members, gc),
                    },
                    scope
                );
                context.checkActive();
                this.notifyCouchDBGcApplied({ ...context.binding, lastAppliedGC: scope.completedGeneration });
            },
            "freshFetch"
        );
    }

    getCouchDBGcMembership(setting: RemoteDBSettings, signal?: AbortSignal): Promise<CouchDBGcMembershipSnapshot> {
        return this.withCouchDBGcManagement(
            setting,
            signal,
            async (context) => {
                const authority = await context.readAuthority();
                const lastAppliedGC = await context.readAppliedPosition().catch((): null => null);
                context.checkActive();
                return { binding: context.binding, authority, lastAppliedGC };
            },
            "knownEnrolments",
            "inspect"
        );
    }

    removeCouchDBGcDevice(setting: RemoteDBSettings, request: CouchDBGcRemoveDeviceRequest): Promise<void> {
        return this.withCouchDBGcManagement(
            setting,
            request.signal,
            (context) => removeCouchDBGcDevice(context, request),
            "knownEnrolments"
        );
    }

    async rejoinCouchDBGcDevice(setting: RemoteDBSettings, request: CouchDBGcRejoinDeviceRequest): Promise<void> {
        return this.withCouchDBGcManagement(
            setting,
            request.signal,
            (context) => rejoinCouchDBGcDevice(context, request),
            "knownEnrolments"
        );
    }

    async collectCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCollectionRequest) {
        return this.withCouchDBGcManagement(setting, request.signal, (context) =>
            withP2PPausedForGC(this.env.services.replication, () => collectCouchDBGcBatch(context, request))
        );
    }

    async resumeCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcResumeRequest) {
        return this.withCouchDBGcManagement(setting, request.signal, (context) =>
            withP2PPausedForGC(this.env.services.replication, () => resumeCouchDBGcBatch(context, request))
        );
    }

    cancelCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCancelRequest) {
        return this.withCouchDBGcManagement(setting, request.signal, (context) => cancelCouchDBGcBatch(context, request));
    }

    /** Restore an exact retained deletion from this collector's private recovery source. */
    restoreCouchDBGcChunk(setting: RemoteDBSettings, request: CouchDBGcChunkRestoreRequest): Promise<void> {
        return this.withCouchDBGcManagement(setting, undefined, (context) => restoreCouchDBGcChunk(context, request));
    }

    serviceCouchDBGcRepairs(setting: RemoteDBSettings, signal?: AbortSignal) {
        return this.withCouchDBGcManagement(setting, signal, (context) => serviceCouchDBGcRepairs(context));
    }

    releaseCouchDBGcRecovery(setting: RemoteDBSettings, request: CouchDBGcReleaseRequest = {}) {
        return this.withCouchDBGcManagement(setting, request.signal, (context) => releaseCouchDBGcRecovery(context, request));
    }

    /** Use the existing remote Milestone without creating a remote or updating membership. */
    async withDeviceSyncSummaryStore<T>(
        setting: RemoteDBSettings,
        use: (session: DeviceSyncSummarySession) => Promise<T>
    ): Promise<T> {
        const settings = { ...setting };
        const localOwner = this.database;
        const local = localOwner.localDatabase;
        const deviceId = await this.getOwnJoinedDeviceId();
        const connection = await this.connectForJoinedDevices(settings);
        return await this.withRemoteConnection(connection, async (db) => {
            const readMilestone = () => db.get<EntryMilestoneInfo>(MILESTONE_DOCID);
            const milestone = await readMilestone();
            if (!isPositiveSafeInteger(milestone.created)) {
                throw new Error("The remote Milestone does not identify a database instance.");
            }
            const remote = db as PouchDB.Database<EntryDoc> & { id(): Promise<string> };
            const remoteId = remoteSummaryInstanceId(await remote.id(), milestone.created);
            const documents = this.createVaultRemoteLocalDocuments(settings, db);

            const checkCurrentDatabase = async () => {
                const current = await readMilestone();
                if (this.rawDatabase !== local || current.created !== milestone.created) {
                    throw new Error("The local or remote database changed during Device Sync Summary publication.");
                }
                return current;
            };
            const boundLocal = local as typeof local & { id?: () => Promise<string> };
            let authorityLocalDatabaseId: string | undefined;
            const readAgreementState = async () => {
                const databaseId = await boundLocal.id?.();
                if (
                    typeof databaseId !== "string" ||
                    databaseId.length === 0 ||
                    (authorityLocalDatabaseId !== undefined && authorityLocalDatabaseId !== databaseId) ||
                    this.rawDatabase !== local
                ) {
                    throw new Error("The local agreement membership binding changed.");
                }
                authorityLocalDatabaseId = databaseId;
                const rows = await readGcControlRows(remote);
                const [current, remoteDatabaseId, localDatabaseId, localDeviceId] = await Promise.all([
                    readMilestone(),
                    remote.id(),
                    boundLocal.id?.(),
                    this.getOwnJoinedDeviceId(),
                ]);
                if (
                    this.rawDatabase !== local ||
                    localDatabaseId !== databaseId ||
                    localDeviceId !== deviceId ||
                    remoteSummaryInstanceId(remoteDatabaseId, current.created) !== remoteId
                ) {
                    throw new Error("The local or remote agreement membership binding changed.");
                }
                const authority = projectDeviceAgreementAuthority(
                    rows,
                    remoteId,
                    agreementMilestoneDeviceIds(current),
                    {
                        deviceId,
                        databaseId,
                    }
                );
                return { current, authority };
            };
            const readAgreementAuthority = async () => (await readAgreementState()).authority;
            const authority = await readAgreementAuthority().catch((): undefined => undefined);
            const deviceIds = authority?.deviceIds ?? [];
            const assertSummaryMembership = (ids: readonly string[]) => {
                if (!ids.includes(deviceId)) {
                    throw new Error("The local device is not admitted to write a Device Sync Summary.");
                }
            };
            const requireCurrentPhysicalBinding = async () => {
                requireCouchDBGCPhysicalBinding(
                    await this.readLocalDatabase(localOwner, readPhysicalGCPosition),
                    remoteId
                );
            };
            const store = createDeviceSyncSummaryStore(
                documents,
                () => {
                    assertSummaryWriteAdmission(milestone, deviceId);
                    assertSummaryMembership(deviceIds);
                },
                async () => {
                    const { current, authority } = await readAgreementState();
                    assertSummaryWriteAdmission(current, deviceId);
                    assertSummaryMembership(authority.deviceIds);
                    await requireCurrentPhysicalBinding();
                }
            );
            return await use({
                remoteId,
                deviceId,
                deviceIds,
                store,
                readAppliedGC: async () => {
                    const { binding, authority } = await this.readGcAdmission(localOwner, local, remote);
                    if (binding.remoteId !== remoteId || binding.deviceId !== deviceId) {
                        throw new Error("The Device Sync Summary garbage collection binding has changed.");
                    }
                    const state = await this.readLocalDatabase(localOwner, (pouch) => readGcLocalState(pouch, binding));
                    return planGcGeneration(authority, binding, state).kind === "current"
                        ? (state?.lastAppliedGC ?? null)
                        : null;
                },
                readAgreementAuthority,
                publishForReadmission: async (evidence, previous, check) => {
                    const databaseId = evidence.databaseId;
                    const checkBinding = async () => {
                        check?.();
                        const [localId, ownDeviceId, remoteDatabaseId] = await Promise.all([
                            boundLocal.id?.(),
                            this.getOwnJoinedDeviceId(),
                            remote.id(),
                        ]);
                        const current = await checkCurrentDatabase();
                        assertSummaryReadmissionOpen(current);
                        if (
                            localId !== databaseId ||
                            ownDeviceId !== deviceId ||
                            remoteSummaryInstanceId(remoteDatabaseId, current.created) !== remoteId
                        ) {
                            throw new Error("The Device Sync Summary readmission binding changed.");
                        }
                        await requireCurrentPhysicalBinding();
                        check?.();
                    };
                    const checkSnapshot = () => assertSummaryReadmissionOpen(milestone);
                    checkSnapshot();
                    await checkBinding();
                    const managementStore = createDeviceSyncSummaryStore(documents, checkSnapshot, checkBinding);
                    const { publishOwnerSummaryForReadmission } = await import("./GC/deviceSyncSummary.ts");
                    return await publishOwnerSummaryForReadmission(
                        { remoteId, deviceId, store: managementStore },
                        { ...evidence, databaseId },
                        previous,
                        { check, checkBinding }
                    );
                },
            });
        });
    }

    async getJoinedDevices(setting: RemoteDBSettings): Promise<JoinedDevicesSnapshot> {
        const connection = await this.connectForJoinedDevices(setting);
        return await this.withRemoteConnection(connection, async (db) => {
            let milestone: EntryMilestoneInfo | undefined;
            try {
                milestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
            } catch (ex) {
                if (!isErrorOfMissingDoc(ex)) throw ex;
            }
            return projectJoinedDevices(milestone);
        });
    }

    async forgetJoinedDevice(setting: RemoteDBSettings, deviceId: string): Promise<ForgetJoinedDeviceResult> {
        const ownDeviceId = await this.getOwnJoinedDeviceId();
        const connection = await this.connectForJoinedDevices(setting);
        return await this.withRemoteConnection(connection, async (db) => {
            const store: JoinedDevicesStore = {
                read: async () => {
                    let milestone: EntryMilestoneInfo;
                    try {
                        milestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
                    } catch (ex) {
                        if (isErrorOfMissingDoc(ex)) return undefined;
                        throw ex;
                    }
                    return { milestone, revision: milestone._rev };
                },
                write: async (milestone, revision) => {
                    try {
                        await db.put({ ...milestone, _rev: revision });
                    } catch (ex) {
                        if (ex && typeof ex === "object" && (ex as { status?: number }).status === 409) {
                            return "conflict";
                        }
                        throw ex;
                    }

                    let verifiedMilestone: EntryMilestoneInfo;
                    try {
                        verifiedMilestone = (await db.get(MILESTONE_DOCID)) as EntryMilestoneInfo;
                    } catch {
                        throw new Error("Could not verify joined-device removal.");
                    }
                    if (projectJoinedDevices(verifiedMilestone).devices.some((device) => device.id === deviceId)) {
                        throw new Error("Could not verify joined-device removal.");
                    }
                    return "updated";
                },
            };
            return await forgetJoinedDeviceFromStore(store, deviceId, ownDeviceId);
        });
    }

    async getConnectedDeviceList(
        setting: RemoteDBSettings = this.currentSettings
    ): Promise<false | { node_info: Record<string, NodeData>; accepted_nodes: string[] }> {
        const dbRet = await this.connectRemoteCouchDBWithSetting(setting, this.isMobile(), true);
        if (typeof dbRet === "string") {
            const uri =
                setting.couchDB_URI.replace(/\/+$/, "") +
                (setting.couchDB_DBNAME == "" ? "" : "/" + setting.couchDB_DBNAME);
            this.log(this.translate("liveSyncReplicator.couldNotConnectToURI", { uri, dbRet }), LOG_LEVEL_NOTICE);
            return false;
        }
        return await this.withRemoteConnection(dbRet, async (db) => {
            const milestoneDoc = await db.get(MILESTONE_DOCID);
            if (!milestoneDoc) {
                this.log("Could not retrieve remote milestone", LOG_LEVEL_NOTICE);
                return false;
            }
            const nodeInfo = (milestoneDoc as EntryMilestoneInfo).node_info;
            const acceptedNodes = (milestoneDoc as EntryMilestoneInfo).accepted_nodes || [];
            return { node_info: nodeInfo, accepted_nodes: acceptedNodes };
        });
    }
}
import { assertDatabasePathIdentity } from "@lib/pouchdb/pathIdentityCompatibility";
