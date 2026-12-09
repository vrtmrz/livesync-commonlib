import { withScope } from "octagonal-wheels/resource/scope";
import { onAbort } from "@lib/common/cancellation.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { getUnencryptedContentRejectionMessage } from "@lib/replication/unencryptedContentMessages.ts";
import {
    getUnencryptedContentRejection,
    isUnencryptedContentRejectedError,
} from "@lib/replication/UnencryptedContentRejectedError.ts";
import { UnsupportedEncryptedDocumentFormatError } from "@lib/replication/UnsupportedEncryptedDocumentFormatError.ts";
import { GCSettingsIncompatibleError } from "@lib/replication/GC/errors.ts";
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
import {
    NOOP_COUCHDB_TRANSFER_PARTICIPANT,
    NOOP_COUCHDB_CONNECTION_POLICY,
    type CouchDBConnection,
    type CouchDBTransfer,
    type CouchDBTransferMode,
    type CouchDBTransferSession,
    type CouchDBReceivedBatchObserver,
} from "./transferParticipant.ts";
import type { InitialFetchFastForwardResource } from "../RemoteResource.ts";
import {
    ContentReadError,
    LiveSyncError,
    RemoteRequestError,
    ReplicationReceivePolicyError,
} from "@lib/common/LSError.ts";

import { ensureDatabaseIsCompatible, getEffectiveTweakValues } from "@lib/pouchdb/LiveSyncDBFunctions.ts";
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
    CouchDBConnectionOpenResult as HostConnectionResult,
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
} from "@lib/replication/remoteTransportFailure.ts";
import {
    forgetJoinedDevice as forgetJoinedDeviceFromStore,
    projectJoinedDevices,
    type ForgetJoinedDeviceResult,
    type JoinedDevicesSnapshot,
    type JoinedDevicesStore,
} from "@lib/replication/joinedDevices.ts";

export type { OwnedCouchDBConnection, RemoteConnectionOpenOptions } from "@lib/services/base/RemoteConnection.ts";

const currentVersionRange: ChunkVersionRange = {
    min: 0,
    max: 2400,
    current: 2,
};

const selectorOnDemandPull = { selector: { type: { $ne: "leaf" } } };
const DEFAULT_ONE_SHOT_CONNECTIVITY_TIMEOUT_MS = 60_000;
const ONE_SHOT_REPLICATION_ALREADY_RUNNING = Symbol("one-shot-replication-already-running");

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
type CouchDBReplicationFailure = Extract<ContinuousReplicationStartResult, { status: "failed" }>;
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

function couchDBReplicationFailure(
    networkFailure: ContinuousReplicationNetworkFailure | undefined
): CouchDBReplicationFailure {
    return networkFailure ? { status: "failed", networkFailure } : COUCHDB_REPLICATION_FAILED;
}

function couchDBReplicationFailureFromError(error: unknown): CouchDBReplicationFailure {
    return couchDBReplicationFailure(getReplicationNetworkFailure(error));
}

function startFiniteCouchDBTransfer(
    mode: CouchDBTransferMode,
    local: PouchDB.Database<EntryDoc>,
    remote: PouchDB.Database<EntryDoc>,
    options: PouchDB.Replication.SyncOptions
): CouchDBTransfer {
    switch (mode) {
        case "sync":
            return local.sync(remote, { ...options });
        case "pullOnly":
            return local.replicate.from(remote, { ...options, ...options.pull });
        case "pushOnly":
            return local.replicate.to(remote, { ...options, ...options.push });
    }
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
    | ["finally"];

/** Recognise receive-policy errors before PouchDB re-enters its retry loop. */
function handleReplicationRequestError(
    transfer: Pick<PouchDB.Replication.Replication<EntryDoc>, "cancel">,
    error: unknown,
    report: (failure: unknown) => void
): void {
    const policy = ReplicationReceivePolicyError.findIn(error);
    if (!policy && !isUnencryptedContentRejectedError(error) &&
        !UnsupportedEncryptedDocumentFormatError.findIn(error)) {
        return;
    }
    report(policy ?? error);
    if (policy?.cancelTransfer) {
        transfer.cancel();
    }
}

async function* genReplication(
    s: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>,
    signal: AbortSignal,
    log: LogFunction
) {
    const inbox = new StreamInbox<EventParamArray<EntryDoc>>({ capacity: 10000 });
    const push = function (e: EventParamArray<EntryDoc>) {
        if (signal.aborted || inbox.isClosed) return;
        if (inbox.post(e)) return;
        log(`Replication event queue is full: ${e[0]}`, LOG_LEVEL_VERBOSE);
        if (e[0] === "error" || e[0] === "denied") {
            inbox.error(e[1]);
        } else if (e[0] === "complete" || e[0] === "finally") {
            inbox.close();
        }
    };

    //@ts-ignore
    void s.on("complete", (result) => push(["complete", result]));
    //@ts-ignore
    void s.on("change", (result) => push(["change", result]));
    void s.on("active", () => push(["active"]));
    void s.on("denied", (err) => push(["denied", err]));
    void s.on("error", (err) => push(["error", err]));
    void s.on("paused", (err) => push(["paused", err]));
    // With retries enabled, PouchDB emits requestError before pausing. The
    // combined Sync forwards the pause without the child error. Listen on the
    // pull itself to settle a receive-policy rejection before PouchDB retries.
    const requestSource = (s as { pull?: PouchDB.Replication.Replication<EntryDoc> }).pull ?? s;
    let policyFailureReported = false;
    const onRequestError = (error: unknown) => {
        if (!policyFailureReported) {
            handleReplicationRequestError(s, error, (failure) => {
                policyFailureReported = true;
                push(["error", failure]);
            });
        }
    };
    requestSource.addListener("requestError", onRequestError);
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

type CouchDBConnectionOpenResult<T extends object> = CouchDBConnection<T> | { readonly error: Error };
type MaintenancePullWork = (
    processPull: (
        pull: PouchDB.Replication.Replication<EntryDoc>,
        observer: CouchDBReceivedBatchObserver,
        signal?: AbortSignal
    ) => Promise<void>,
    connection: OwnedCouchDBConnection<EntryDoc>
) => Promise<boolean>;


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
export interface CouchDBReplicationConnection extends CouchDBConnection<EntryDoc> {
    /** Base options shared by finite and continuous replication. */
    readonly syncOptionBase: PouchDB.Replication.SyncOptions;

    /** Options selected for the requested finite or continuous replication. */
    readonly syncOption: PouchDB.Replication.SyncOptions;
}

export class LiveSyncCouchDBReplicator extends LiveSyncAbstractReplicator {
    declare env: LiveSyncCouchDBReplicatorEnv;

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
                value.useEden,
                value.useRequestAPI,
                value.useCouchDBCacheControlHeadersOnly === true,
            ]);
        const binding = identity(snapshot);
        let connection: CouchDBConnection<EntryDoc> | undefined;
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
                        push: connection.transferPolicy.pushOptions,
                        ...(snapshot.readChunksOnline ? { pull: selectorOnDemandPull } : {}),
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
        receivedBatchObserver?: CouchDBReceivedBatchObserver,
        signal?: AbortSignal
    ): Promise<SyncProcessingResult> {
        const outcome = await this.runSyncTransfer(
            syncHandler,
            showResult,
            docSentOnStart,
            docArrivedOnStart,
            syncMode,
            retrying,
            reportCancelledAsDone,
            receivedBatchObserver,
            signal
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
        receivedBatchObserver?: CouchDBReceivedBatchObserver,
        transferSignal?: AbortSignal
    ): Promise<SyncTransferResult> {
        const databaseOwner = this.env.services.database?.localDatabaseDirect;
        const controller = new AbortController();
        if (this.controller) {
            this.controller.abort();
        }
        this.controller = controller;
        let receivePolicyFailure: ReplicationReceivePolicyError | undefined;
        const detachTransferSignal = transferSignal
            ? onAbort(transferSignal, () => controller.abort(transferSignal.reason))
            : () => {};
        const stopForDecision = (decision: Awaited<ReturnType<CouchDBReceivedBatchObserver["observeReceivedBatch"]>>) => {
            if (!decision || this.controller !== controller || controller.signal.aborted) {
                return;
            }
            if (decision.kind === "reject") {
                receivePolicyFailure = decision.error;
                controller.abort(decision.error);
            } else {
                // The receive loop must not await retirement of its own transfer.
                void this.terminateSync();
            }
        };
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
        const gen = genReplication(syncHandler, controller.signal, this.log.bind(this));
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
                                const decision = await receivedBatchObserver?.observeReceivedBatch(e.change.docs);
                                await this.replicationChangeDetected(e, showResult, docSentOnStart, docArrivedOnStart);
                                stopForDecision(decision);
                            } else {
                                this.lastSyncPushSeq = Number(`${e.change.last_seq}`.split("-")[0]);
                                await this.replicationChangeDetected(e, showResult, docSentOnStart, docArrivedOnStart);
                            }
                        } else {
                            if (syncMode == "pullOnly") {
                                this.lastSyncPullSeq = Number(`${e.last_seq}`.split("-")[0]);
                                const docs = e.docs;
                                const decision = await receivedBatchObserver?.observeReceivedBatch(docs);
                                await this.replicationChangeDetected(
                                    { direction: "pull", change: { ...e, docs } },
                                    showResult,
                                    docSentOnStart,
                                    docArrivedOnStart
                                );
                                stopForDecision(decision);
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
                        if (controller.signal.aborted || this.controller !== controller) break;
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
                    case "error": {
                        const policy = ReplicationReceivePolicyError.findIn(e);
                        if (policy) throw policy;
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
                        this.replicationPaused();
                        break;
                    case "finally":
                        break;
                    default:
                        this.log(`Unexpected synchronization status:${JSON.stringify(e)}`);
                }
            }
            const stopReason = receivePolicyFailure ?? ReplicationReceivePolicyError.findIn(controller.signal.reason);
            if (stopReason) {
                throw stopReason;
            }
            // External cancellation can end the event stream before a terminal
            // event arrives. The error handlers return their failure directly.
            if (reportCancelledAsDone) {
                return { action: "DONE" };
            }
            return { action: "CANCELLED" };
        } catch (ex) {
            const policy = receivePolicyFailure
                ?? ReplicationReceivePolicyError.findIn(ex)
                ?? ReplicationReceivePolicyError.findIn(controller.signal.reason);
            if (policy) {
                if (this.controller === controller) {
                    this.syncStatus = "ERRORED";
                    this.updateInfo();
                }
                throw policy;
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
            detachTransferSignal();
            progress.dispose();
            controller.abort();
            if (this.controller === controller) this.controller = undefined;
        }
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
        const local = this.env.services.database?.localDatabaseDirect?.localDatabase;
        await this.transferParticipant.assertCanSendChunks(local, remoteDB);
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
        const trench = new Trench(
            this.env.services.keyValueDB.openSimpleStore<{
                seq: string | number;
                doc: PouchDB.Core.ExistingDocument<EntryDoc & PouchDB.Core.ChangesMeta> | undefined;
                id: DocumentID;
            }>("sc-"),
            false
        );
        await trench.eraseAllEphemerals();
        // To create salt
        const connectivity = await this.checkReplicationConnectivity(setting, false, false, false, false);
        if (connectivity === false) return false;
        await this.closeRemoteConnection(connectivity);
        this.log(`Bulk sending chunks to remote database...`, showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "fetch");
        const remoteMilestone = await remoteDB.get(MILESTONE_DOCID);
        const remoteID = (remoteMilestone as { created?: number })?.created ?? 0;
        const localOwner = this.env.services.database.localDatabase;
        const localDB = localOwner.localDatabase;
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
            const sendDocs = checkDocs.filter((e) => remoteDocMap[e.id] == "not_found");
            const sentDocs = checkDocs.filter((e) => remoteDocMap[e.id] != "not_found");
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
        cancellationRequested: () => boolean = () => false
    ): Promise<OneShotReplicationExecution> {
        if (cancellationRequested()) {
            return COUCHDB_REPLICATION_FAILED;
        }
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
                    recordCompatibilityDecision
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
                return await withScope(ret, async (scope): Promise<OneShotReplicationStep> => {
                    scope.defer(() => this.closeRemoteConnection(ret));
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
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
                    if (showResult) {
                        this.log(this.translate("liveSyncReplicator.checkingLastSyncPoint"), LOG_LEVEL_NOTICE, "sync");
                    }
                    const docArrivedOnStart = this.docArrived;
                    const docSentOnStart = this.docSent;
                    if (!retrying) {
                        // If initial replication, save setting to rollback
                        this.originalSetting = setting;
                    }
                    this.abortController();
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const transferSession = await this.prepareTransfer(localOwner, ret, setting, syncMode);
                    scope.defer(() => transferSession.close());
                    if (cancellationRequested()) return COUCHDB_REPLICATION_FAILED;
                    this.syncStatus = "STARTED";
                    this.updateInfo();
                    const syncHandler = startFiniteCouchDBTransfer(syncMode, localDB, db, syncOptionBase);
                    transferSession.started(syncHandler);
                    const syncResult = await this.processSyncWithOutcome(
                        syncHandler,
                        showResult,
                        docSentOnStart,
                        docArrivedOnStart,
                        syncMode,
                        retrying,
                        false,
                        transferSession
                    );
                    if (cancellationRequested()) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    return await this.finishOneShotTransfer(
                        syncResult, { syncHandler, transferSession, syncMode, setting, showResult },
                        (nextSetting, nextRetry) => this.runOneShotReplication(
                            nextSetting, showResult, nextRetry, syncMode, ignoreCleanLock,
                            recordCompatibilityDecision, cancellationRequested
                        )
                    );
                });
            });
        } catch (error) {
            if (!ownsSharedAttempt) {
                return ONE_SHOT_REPLICATION_ALREADY_RUNNING;
            }
            throw error;
        }
        if (!ownsSharedAttempt) {
            return ONE_SHOT_REPLICATION_ALREADY_RUNNING;
        }
        return typeof next === "function" ? await next() : next;
    }

    /** Settle the session or return a continuation that runs after the connection closes. */
    private async finishOneShotTransfer(
        result: SyncTransferResult,
        { syncHandler, transferSession, syncMode, setting, showResult }: {
            syncHandler: CouchDBTransfer;
            transferSession: CouchDBTransferSession;
            syncMode: CouchDBTransferMode;
            setting: RemoteDBSettings;
            showResult: boolean;
        },
        restart: (setting: RemoteDBSettings, retrying: boolean) => Promise<OneShotReplicationExecution>
    ): Promise<OneShotReplicationStep> {
        if (result instanceof UnsupportedEncryptedDocumentFormatError) {
            return result;
        }
        switch (result.action) {
            case "DONE":
                await transferSession.completed(syncHandler);
                if (syncMode !== "pushOnly") {
                    await this.notifyFiniteReplicationCompleted();
                }
                return true;
            case "CANCELLED":
                return COUCHDB_REPLICATION_FAILED;
            case "FAILED":
                return couchDBReplicationFailure(result.networkFailure);
            case "NEED_RESURRECT":
                this.abortController();
                return () => restart(this.originalSetting, false);
            case "NEED_RETRY": {
                const smaller = this.smallerReplicationBatchSettings(setting, showResult);
                if (!smaller) {
                    return couchDBReplicationFailure(result.networkFailure);
                }
                return () => restart(smaller, true);
            }
        }
    }

    private smallerReplicationBatchSettings(setting: RemoteDBSettings, showResult: boolean): RemoteDBSettings | undefined {
        const smaller: RemoteDBSettings = JSON.parse(JSON.stringify(setting));
        smaller.batch_size = Math.ceil(smaller.batch_size / 2) + 2;
        smaller.batches_limit = Math.ceil(smaller.batches_limit / 2) + 2;
        const logLevel = showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO;
        if (smaller.batch_size <= 5 && smaller.batches_limit <= 5) {
            this.log(this.translate("liveSyncReplicator.cantReplicateLowerValue"), logLevel);
            return undefined;
        }
        this.log(
            this.translate("liveSyncReplicator.retryLowerBatchSize", {
                batch_size: smaller.batch_size.toString(),
                batches_limit: smaller.batches_limit.toString(),
            }),
            logLevel
        );
        return smaller;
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
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder
    ) {
        // The native request adapter does not expose transport cancellation.
        // Keep its existing behaviour until the host can honour AbortSignal.
        if (setting.useRequestAPI) {
            if (!recordCompatibilityDecision) {
                return await this.checkReplicationConnectivityWithOutcome(
                    setting,
                    false,
                    skipCheck,
                    showResult,
                    ignoreCleanLock
                );
            }
            return await this.checkReplicationConnectivityWithOutcome(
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
            return await this.checkReplicationConnectivityWithOutcome(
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

    private get transferParticipant() {
        return this.env.services.remote?.couchDBTransferParticipant ?? NOOP_COUCHDB_TRANSFER_PARTICIPANT;
    }

    private prepareTransfer(
        localOwner: LiveSyncLocalDB,
        connection: CouchDBReplicationConnection,
        settings: RemoteDBSettings,
        mode: CouchDBTransferMode,
        continuous = false
    ): Promise<CouchDBTransferSession> {
        return connection.transferPolicy.prepareTransfer({
            localOwner,
            settings,
            mode,
            continuous,
            getSecuritySeed: () => this.getReplicationPBKDF2Salt(settings),
            log: (error) => this.log(error, LOG_LEVEL_VERBOSE, "sync"),
        });
    }

    /**
     * Admit an explicit maintenance Pull before handing its checked connection to the caller.
     * @param setting - The settings captured by this maintenance operation.
     * @param work - Applies the maintenance change using the admitted connection and finite Pull.
     * @returns Whether the maintenance operation applied a change.
     */
    async runMaintenancePull(setting: RemoteDBSettings, work: MaintenancePullWork): Promise<boolean> {
        let ownsAttempt = false;
        const shared = shareRunningResult("oneShotReplication", () => {
            ownsAttempt = true;
            return this.runOwnedMaintenancePull(setting, work);
        });
        if (!ownsAttempt) {
            void shared.catch(() => {});
            throw new ReplicationReceivePolicyError("CouchDB synchronisation is already in progress.");
        }
        return await shared;
    }

    private async runOwnedMaintenancePull(setting: RemoteDBSettings, work: MaintenancePullWork): Promise<boolean> {
        if (this.controller || this.continuousTask) {
            throw new ReplicationReceivePolicyError("CouchDB synchronisation is already in progress.");
        }
        return await this.env.services.replicator.runFiniteReplicationActivity(
            () => this.runAdmittedMaintenancePull(setting, work),
            { label: "replication" }
        );
    }

    private async runAdmittedMaintenancePull(setting: RemoteDBSettings, work: MaintenancePullWork): Promise<boolean> {
        const seed = await this.prepareOneShotSecuritySeed(setting, true);
        if (seed.ready === false) {
            throw new RemoteRequestError("Could not prepare the Security Seed for the configured CouchDB remote.", {
                cause: seed.error,
            });
        }
        const connection = await this.checkOneShotReplicationConnectivity(setting, false, true, false);
        if ("status" in connection) {
            throw new RemoteRequestError("The configured CouchDB remote did not pass the synchronisation checks. Please check the log.");
        }
        return await this.withRemoteConnection(connection, async () => {
            const applied = await work(
                (pull, observer, signal) => this.processMaintenancePull(pull, observer, signal),
                connection
            );
            if (applied) {
                await this.notifyFiniteReplicationCompleted();
            }
            return applied;
        });
    }

    private async processMaintenancePull(
        pull: PouchDB.Replication.Replication<EntryDoc>,
        observer: CouchDBReceivedBatchObserver,
        signal?: AbortSignal
    ): Promise<void> {
        const result = await this.processSyncWithOutcome(
            pull, true, this.docSent, this.docArrived, "pullOnly", false, false, observer, signal
        );
        if (result instanceof Error) {
            throw result;
        }
        if (result.action !== "DONE") {
            throw new ReplicationReceivePolicyError("The finite Pull was interrupted.");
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
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder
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
                const ensure = await ensureDatabaseIsCompatible(
                    dbRet.db,
                    setting,
                    this.nodeid,
                    currentVersionRange,
                    info,
                    (assessment) => {
                        tweakAssessment = assessment;
                    }
                );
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
            const { transferPolicy } = dbRet;
            await transferPolicy.prepareForReplication();
            if (transferPolicy.pushOptions) {
                syncOptionBase.push = transferPolicy.pushOptions;
            }
            if (setting.readChunksOnline) {
                syncOptionBase.pull = selectorOnDemandPull;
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
                const policy = ReplicationReceivePolicyError.findIn(error);
                if (policy) {
                    this.log(policy.message, showResult ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO, "sync");
                    task.resolve(false);
                } else {
                    task.reject(error);
                }
                reportIncompleteStart(couchDBReplicationFailureFromError(policy ?? error));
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
                const { db, syncOption } = ret;
                return await withScope(ret, async (scope): Promise<ContinuousStep> => {
                    scope.defer(() => this.closeRemoteConnection(ret));
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    if (showResult) {
                        this.log(this.translate("liveSyncReplicator.checkingLastSyncPoint"), LOG_LEVEL_NOTICE, "sync");
                    }
                    this.maxPullSeq = Number(`${ret.info.update_seq}`.split("-")[0]);
                    this.maxPushSeq = Number(
                        `${(await this.readLocalDatabase(localOwner, (pouch) => pouch.info())).update_seq}`.split(
                            "-"
                        )[0]
                    );
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const docArrivedOnStart = this.docArrived;
                    const docSentOnStart = this.docSent;
                    if (!retrying) {
                        //TODO if successfully saved, roll back org setting.
                        this.originalSetting = setting;
                    }
                    this.abortController();
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    const transferSession = await this.prepareTransfer(
                        localOwner, ret, setting, "sync", true
                    );
                    scope.defer(() => transferSession.close());
                    if (this.continuousStopRequested) {
                        return COUCHDB_REPLICATION_FAILED;
                    }
                    this.syncStatus = "STARTED";
                    this.updateInfo();
                    const syncHandler = localDB.sync<EntryDoc>(db, { ...syncOption });
                    transferSession.started(syncHandler);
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
                        transferSession
                    );

                    return this.finishContinuousTransfer(syncResult, setting, showResult);
                });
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
        const next = await shared;
        return typeof next === "function" ? await next() : next;
    }

    /** Decide whether to retry after closing the current connection. */
    private finishContinuousTransfer(
        result: SyncProcessingResult,
        setting: RemoteDBSettings,
        showResult: boolean
    ): ContinuousStep {
        if (this.continuousStopRequested) {
            return COUCHDB_REPLICATION_FAILED;
        }
        const restart = async (next: RemoteDBSettings, retrying: boolean): Promise<ContinuousExecution> => {
            if (this.continuousStopRequested) {
                return COUCHDB_REPLICATION_FAILED;
            }
            return await this.runContinuousReplication(next, showResult, retrying);
        };
        switch (result) {
            case "DONE":
                return true;
            case "NEED_RESURRECT":
                this.abortController();
                return () => restart(this.originalSetting, false);
            case "NEED_RETRY": {
                const smaller = this.smallerReplicationBatchSettings(setting, showResult);
                if (!smaller) {
                    return COUCHDB_REPLICATION_FAILED;
                }
                return () => restart(smaller, true);
            }
            default:
                return COUCHDB_REPLICATION_FAILED;
        }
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

    /**
     * Opens an owned CouchDB connection.
     * @returns The connection, or an error message for a reported connection failure.
     */
    async connectRemoteCouchDBWithSetting(
        settings: RemoteDBSettings,
        isMobile: boolean,
        performSetup: boolean = false,
        skipInfo: boolean = false,
        connectionOptions?: RemoteConnectionOpenOptions
    ): Promise<string | (OwnedCouchDBConnection<EntryDoc> & Partial<Pick<CouchDBConnection<EntryDoc>, "transferPolicy">>)> {
        const opened = await this.openRemoteCouchDBWithSetting(
            settings,
            isMobile,
            performSetup,
            skipInfo,
            connectionOptions
        );
        if ("error" in opened) {
            return opened.error.message;
        }
        return opened;
    }

    private async connectRemoteCouchDBWithOutcome<T extends DatabaseEntry = EntryDoc>(
        ...args: Parameters<LiveSyncCouchDBReplicator["connectRemoteCouchDBWithSetting"]>
    ): Promise<CouchDBConnectionOpenResult<T>> {
        if (
            this.connectRemoteCouchDBWithSetting !== LiveSyncCouchDBReplicator.prototype.connectRemoteCouchDBWithSetting
        ) {
            const opened = await this.connectRemoteCouchDBWithSetting(...args);
            if (typeof opened === "string") {
                return { error: new RemoteRequestError(opened) };
            }
            return {
                ...opened,
                db: this.assumeLegacyDocumentType<T>(opened.db),
                transferPolicy: opened.transferPolicy ?? NOOP_COUCHDB_CONNECTION_POLICY,
            };
        }
        return await this.openRemoteCouchDBWithSetting<T>(...args);
    }

    /** Legacy host overrides expose the same unvalidated remote documents through a fixed EntryDoc signature. */
    private assumeLegacyDocumentType<T extends DatabaseEntry>(database: PouchDB.Database): PouchDB.Database<T> {
        return database as PouchDB.Database<T>;
    }

    private async openRemoteCouchDBWithSetting<T extends DatabaseEntry = EntryDoc>(
        settings: RemoteDBSettings,
        isMobile: boolean,
        performSetup: boolean = false,
        skipInfo: boolean = false,
        connectionOptions?: RemoteConnectionOpenOptions
    ): Promise<CouchDBConnectionOpenResult<T>> {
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
        const opened = await this.openHostCouchDBConnection<T>(remote, args);
        if ("error" in opened) return opened;
        try {
            const transferPolicy = await this.transferParticipant.prepareConnection(
                opened,
                settings,
                this.env.services.database?.localDatabaseDirect?.localDatabase,
                this.nodeid
            );
            return { ...opened, transferPolicy };
        } catch (error) {
            await this.closeRemoteConnection(opened);
            return { error: error instanceof Error ? error : new Error(String(error)) };
        }
    }

    private async openHostCouchDBConnection<T extends DatabaseEntry>(
        remote: IRemoteService,
        args: Parameters<IRemoteService["connect"]>
    ): Promise<HostConnectionResult<T>> {
        if (remote.openCouchDBConnection) {
            return await remote.openCouchDBConnection<T>(...args);
        }
        const legacy = await remote.connect(...args);
        if (typeof legacy === "string") {
            return { error: new Error(legacy) };
        }
        return { ...legacy, db: this.assumeLegacyDocumentType<T>(legacy.db) };
    }

    private async openOwnedConnection<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        performSetup: boolean = false
    ): Promise<CouchDBConnection<T>> {
        const ret = await this.connectRemoteCouchDBWithOutcome<T>(settings, this.isMobile(), performSetup, true);
        if ("error" in ret) {
            throw new Error(`${this.translate("liveSyncReplicator.couldNotConnectToServer")}:${ret.error.message}`, {
                cause: ret.error,
            });
        }
        return ret;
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

    /**
     * Fetch a document from the remote database directly.
     * @param settings RemoteDBSettings for the connection.
     * @param id Document ID to fetch.
     * @param db Optional PouchDB instance to use. If provided, it will use this instance instead of creating a new connection (then settings will be ignored).
     * @returns The fetched document or false if the document does not exist.
     * @throws {Error} Other errors that may occur during the fetch operation.
     */
    async fetchRemoteDocument<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        id: string,
        db?: PouchDB.Database<T>
    ): Promise<T | false> {
        const connection = db === undefined ? await this.openOwnedConnection<T>(settings) : undefined;
        const connDB = db ?? connection!.db;
        try {
            return await connDB.get(id);
        } catch (ex: unknown) {
            if (ex && (ex as { status?: number }).status == 404) {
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
     * Puts a document to the remote database directly
     * @param settings RemoteDBSettings for the connection.
     * @param doc Document to put.
     * @param db Optional PouchDB instance to use. If provided, it will use this instance instead of creating a new connection (then settings will be ignored).
     * @returns Response from the remote database or false if an error occurred.
     * @throws {Error} If the document could not be put.
     */
    async putRemoteDocument<T extends DatabaseEntry>(
        settings: RemoteDBSettings,
        doc: T,
        db?: PouchDB.Database<T>
    ): Promise<PouchDB.Core.Response> {
        // The `putRemoteDocument` function may be called to update the salt,
        // so we cannot skip the setup phase.
        const connection = db === undefined ? await this.openOwnedConnection<T>(settings, true) : undefined;
        const connDB = db ?? connection!.db;
        try {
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
        try {
            const result = await this.connectRemoteCouchDBWithOutcome(setting, this.isMobile(), false);
            if ("error" in result) {
                throw result.error;
            }
            return result;
        } catch (error) {
            if (error instanceof GCSettingsIncompatibleError) {
                throw error;
            }
            throw new Error("Could not connect to remote CouchDB for joined-device management.");
        }
    }

    private async getOwnJoinedDeviceId(): Promise<string> {
        const nodeInfo = await this.rawDatabase.get<EntryNodeInfo>(NODEINFO_DOCID);
        const nodeId = nodeInfo?.nodeid;
        if (typeof nodeId !== "string" || nodeId.trim().length === 0) {
            throw new Error("The local node identity is unavailable.");
        }
        return nodeId;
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
