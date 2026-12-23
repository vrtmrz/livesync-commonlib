import type { PathIdentityInspection } from "@lib/pouchdb/pathIdentityCompatibility.ts";
import {
    type EntryMilestoneInfo,
    NODEINFO_DOCID,
    type EntryNodeInfo,
    type RemoteDBSettings,
    LOG_LEVEL_NOTICE,
    type ChunkVersionRange,
    type DocumentID,
    LOG_LEVEL_VERBOSE,
    DEVICE_ID_PREFERRED,
    type TweakValues,
    type NodeData,
    RemotePreferredTweakNotConfiguredReasons,
    type RemotePreferredTweakResult,
    RemotePreferredTweakStatuses,
    type TweakAssessment,
} from "@lib/common/types.ts";
import { Logger } from "@lib/common/logger.ts";

import { JournalSyncCore } from "./JournalSyncCore.ts";
import { MinioStorageAdapter } from "./objectstore/MinioStorageAdapter.ts";

import { LiveSyncAbstractReplicator, type RemoteDBStatus } from "@lib/replication/LiveSyncAbstractReplicator.ts";
import { ensureRemoteIsCompatible, type ENSURE_DB_RESULT } from "@lib/pouchdb/LiveSyncDBFunctions.ts";
import type {
    CheckPointInfo,
    JournalHistoryScope,
    JournalMaintenanceResult,
    JournalRescanDirection,
    JournalRescanResult,
    StoppedJournal,
} from "./JournalSyncTypes.ts";
import type { SimpleStore } from "@lib/common/utils.ts";

import { getEffectiveTweakValues } from "@lib/pouchdb/LiveSyncDBFunctions.ts";
import { readJoinedDeviceName } from "@lib/replication/joinedDeviceName.ts";
import { assertSupportedPathNormalizationVersion } from "@lib/common/pathNormalization.ts";
import type { LiveSyncJournalReplicatorEnv } from "./LiveSyncJournalReplicatorEnv.ts";
import { JournalStorageReadStatuses } from "./objectstore/JournalStorageAdapter.ts";
import { computeKeyedId, configuredIdKey } from "@lib/common/idDerivation.ts";
import { decryptString, encryptString } from "@lib/encryption/stringEncryption.ts";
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
    replicationFailed,
    type ReplicationOutcome,
} from "@lib/replication/ReplicatorProvider.ts";
import {
    forgetJoinedDevice as forgetJoinedDeviceFromStore,
    projectJoinedDevices,
    type ForgetJoinedDeviceResult,
    type JoinedDevicesSnapshot,
    type JoinedDevicesStore,
} from "@lib/replication/joinedDevices.ts";

import {
    journalVersionRange,
    hasJournalNodeDeclarations,
    matchesJournalPathIdentity,
    inspectJournalPathIdentity,
} from "./journalCompatibility.ts";

const MILSTONE_DOCID = "_00000000-milestone.json";

type JournalMilestoneReadClient = Pick<JournalSyncCore, "downloadJsonWithResult">;

/** Read a central milestone without converting remote uncertainty into absence. */
async function readRemoteMilestone(client: JournalMilestoneReadClient): Promise<EntryMilestoneInfo | undefined> {
    const result = await client.downloadJsonWithResult<EntryMilestoneInfo>(MILSTONE_DOCID);
    if (result.status === JournalStorageReadStatuses.AVAILABLE) return result.value;
    if (result.status === JournalStorageReadStatuses.NOT_FOUND) return undefined;
    throw result.error;
}

export class LiveSyncJournalReplicator extends LiveSyncAbstractReplicator {
    declare env: LiveSyncJournalReplicatorEnv;

    get client() {
        return this.setupJournalSyncClient();
    }

    get simpleStore() {
        return this.env.services.keyValueDB.simpleStore as SimpleStore<CheckPointInfo>;
    }
    _client?: JournalSyncCore;
    /** Whether this instance has entered a Journal transfer since its last close. */
    private hasEnteredReplication = false;
    /** Transfers whose settlement must be observed by an admitted Stop request. */
    private activeJournalTransfers?: Set<Promise<boolean>>;
    private journalMaintenanceActive = false;
    /** Shared settlement for repeated Stop requests at the same boundary. */
    private journalTransferStopSettlement?: Promise<void>;
    /** Monotonic fence which prevents a preflight crossing a later Stop boundary. */
    private journalTransferStopGeneration = 0;

    async getReplicationPBKDF2Salt(setting: RemoteDBSettings, refresh?: boolean): Promise<Uint8Array<ArrayBuffer>> {
        return await this.setupJournalSyncClient(setting).getReplicationPBKDF2Salt(refresh);
    }

    setupJournalSyncClient(settings: RemoteDBSettings = this.currentSettings) {
        assertSupportedPathNormalizationVersion(settings.pathNormalizationVersion);
        if (this._client) {
            this._client.applyNewConfig(settings, this.simpleStore, this.env);
        } else {
            this._client = new JournalSyncCore(
                settings,
                this.simpleStore,
                this.env,
                new MinioStorageAdapter(settings, this.env),
                (piece) => this.database.computeChunkID(piece)
            );
        }
        return this._client;
    }

    private async isBucketPathIdentityCompatible(
        setting: RemoteDBSettings,
        milestone: EntryMilestoneInfo | undefined,
        client: Pick<JournalSyncCore, "hasRemoteJournals">
    ): Promise<boolean> {
        if (!matchesJournalPathIdentity(setting, milestone)) return false;
        if (!hasJournalNodeDeclarations(milestone) && (await client.hasRemoteJournals())) {
            throw new Error(
                "The Journal compatibility milestone is missing. Rebuild from the authoritative Vault before synchronising."
            );
        }
        return true;
    }

    private async isBucketIdDerivationCompatible(
        setting: RemoteDBSettings,
        milestone: EntryMilestoneInfo | undefined
    ): Promise<boolean> {
        const idKey = configuredIdKey(setting);
        const usesKeyedDocumentIds = !!idKey && setting.encrypt && setting.usePathObfuscation;
        const preferred = milestone?.tweak_values?.[DEVICE_ID_PREFERRED];
        const stored = milestone?.encrypted_id_derivation_proof;
        if (!usesKeyedDocumentIds) {
            return !stored && !(preferred?.idDerivationVersion === 1 && preferred.usePathObfuscation === true);
        }
        if (!milestone) return true;
        if (!stored) return false;
        const expected = await computeKeyedId(idKey, "remote-agreement", "journal-milestone-v1");
        try {
            return (await decryptString(stored, setting.passphrase)) === expected;
        } catch {
            return false;
        }
    }

    private async assertBucketIdentity(
        setting: RemoteDBSettings,
        milestone: EntryMilestoneInfo | undefined,
        client: Pick<JournalSyncCore, "hasRemoteJournals">
    ): Promise<void> {
        if (!(await this.isBucketPathIdentityCompatible(setting, milestone, client))) {
            throw new Error(
                "The Journal and settings use different path identity versions. Rebuild from the authoritative Vault or Fetch with matching settings before synchronising."
            );
        }
        if (!(await this.isBucketIdDerivationCompatible(setting, milestone))) {
            throw new Error(
                "The Journal and settings use different document ID derivation modes or keys. Rebuild from the authoritative Vault or Fetch with matching settings before synchronising."
            );
        }
    }

    /** Inspect identity without publishing this node, preparing a seed, or changing checkpoints. */
    async assertRemotePathIdentity(setting: RemoteDBSettings): Promise<void> {
        const client = this.setupJournalSyncClient(setting);
        await this.assertBucketIdentity(setting, await readRemoteMilestone(client), client);
    }

    /** Read path identity for initial setup without publishing a node or preparing a seed. */
    async inspectRemotePathIdentity(setting: RemoteDBSettings): Promise<PathIdentityInspection> {
        const client = this.setupJournalSyncClient(setting);
        const milestone = await readRemoteMilestone(client);
        const identity = inspectJournalPathIdentity(milestone);
        if (!hasJournalNodeDeclarations(milestone) && (await client.hasRemoteJournals())) {
            throw new Error(
                "The Journal path identity declaration is missing. Use matching settings or Rebuild from the authoritative Vault."
            );
        }
        return identity;
    }

    /** Lock existing journals for replacement without declaring the replacement's identity. */
    async markRemoteLockedForRebuild(setting: RemoteDBSettings): Promise<void> {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const client = this.setupJournalSyncClient(setting);
        const milestone = await readRemoteMilestone(client);
        // A missing declaration must remain missing if deletion fails or is interrupted.
        if (!milestone) return;
        // Older clients inspect accepted nodes only. Keep the existing range
        // visible there until deletion succeeds, including during recovery.
        const previousRange = Object.values(milestone.node_chunk_info ?? {}).sort((a, b) => b.min - a.min)[0];
        const lockedMilestone: EntryMilestoneInfo = {
            ...milestone,
            locked: true,
            accepted_nodes: previousRange ? [this.nodeid] : [],
            node_chunk_info: previousRange
                ? { ...milestone.node_chunk_info, [this.nodeid]: { ...previousRange } }
                : milestone.node_chunk_info,
        };
        if (!(await client.uploadJson(MILSTONE_DOCID, lockedMilestone))) {
            throw new Error("Could not upload remote milestone");
        }
    }

    async ensureBucketIsCompatible(
        deviceNodeID: string,
        currentVersionRange: ChunkVersionRange,
        setting: RemoteDBSettings = this.currentSettings,
        client: Pick<
            JournalSyncCore,
            "downloadJsonWithResult" | "getCheckpointInfo" | "uploadJson" | "hasRemoteJournals"
        > = this.setupJournalSyncClient(setting),
        recordTweakAssessment?: (assessment: TweakAssessment) => void
    ): Promise<ENSURE_DB_RESULT> {
        const downloadedMilestone = (await readRemoteMilestone(client)) ?? false;
        if (!(await this.isBucketPathIdentityCompatible(setting, downloadedMilestone || undefined, client))) {
            return "INCOMPATIBLE";
        }
        if (!(await this.isBucketIdDerivationCompatible(setting, downloadedMilestone || undefined))) {
            return "ID_KEY_MISMATCH";
        }
        const encryptedProof = downloadedMilestone ? undefined : await this.createInitialIdDerivationProof(setting);
        const cPointInfo = await client.getCheckpointInfo();
        const progress = [...(cPointInfo?.receivedFiles || [])].sort().pop() || "";
        return await ensureRemoteIsCompatible(
            downloadedMilestone,
            setting,
            deviceNodeID,
            currentVersionRange,
            {
                app_version: this.env.services.API.getAppVersion(),
                plugin_version: this.env.services.API.getPluginVersion(),
                vault_name: this.env.services.vault.vaultName(),
                device_name: this.env.services.vault.getVaultName(),
                progress: progress,
                platform: this.env.services.API.getPlatform(),
                display_name: await readJoinedDeviceName(this.env.services.config),
            },
            async (info) => {
                if (encryptedProof) info.encrypted_id_derivation_proof = encryptedProof;
                if (!(await client.uploadJson(MILSTONE_DOCID, info))) {
                    throw new Error("Could not upload remote milestone");
                }
            },
            recordTweakAssessment
        );
    }

    constructor(env: LiveSyncJournalReplicatorEnv) {
        super(env);
        this.env = env;
    }

    async migrate(from: number, to: number): Promise<boolean> {
        Logger(`Database updated from ${from} to ${to}`, LOG_LEVEL_NOTICE);
        // no op now,
        return Promise.resolve(true);
    }

    /**
     * Run one Replicator-owned Journal transfer after any earlier Stop boundary.
     *
     * The client owns transfer mechanics, while this Replicator owns the
     * settlement required by its active-transfer cancellation contract.
     */
    private runJournalTransfer(run: (stopGeneration: number) => Promise<boolean>, exclusive = false): Promise<boolean> {
        if (this.journalMaintenanceActive) return Promise.resolve(false);
        if (exclusive && (this.isJournalTransferActive() || this.journalTransferStopSettlement)) {
            return Promise.resolve(false);
        }
        this.journalMaintenanceActive = exclusive;
        const stopGeneration = this.journalTransferStopGeneration;
        let resolveTask!: (value: boolean | PromiseLike<boolean>) => void;
        let rejectTask!: (reason?: unknown) => void;
        const task = new Promise<boolean>((resolve, reject) => {
            resolveTask = resolve;
            rejectTask = reject;
        });
        const activeTransfers = (this.activeJournalTransfers ??= new Set());
        activeTransfers.add(task);
        const release = () => {
            activeTransfers.delete(task);
            if (exclusive) this.journalMaintenanceActive = false;
        };
        void task.then(release, release);

        // Register settlement before starting setup: a synchronous client hook
        // may re-enter Stop, which must still observe this admitted transfer.
        void (async () => {
            const stopping = this.journalTransferStopSettlement;
            if (stopping) {
                await stopping;
            }
            return await run(stopGeneration);
        })().then(resolveTask, rejectTask);
        return task;
    }

    /** Request client cancellation and await the transfers admitted before this Stop boundary. */
    terminateSync(): Promise<void> {
        // Stop is a control over existing work. It must not acquire the lazy
        // Journal client merely because an unused publication is retiring.
        this.journalTransferStopGeneration += 1;
        const client = this._client;
        client?.requestStop();
        if (this.journalTransferStopSettlement) {
            return this.journalTransferStopSettlement;
        }
        const activeTransfers = [...(this.activeJournalTransfers ?? [])];
        if (activeTransfers.length === 0) return Promise.resolve();

        let settlement!: Promise<void>;
        settlement = Promise.allSettled(activeTransfers).then(() => {
            if (this.journalTransferStopSettlement === settlement) {
                this.journalTransferStopSettlement = undefined;
            }
        });
        this.journalTransferStopSettlement = settlement;
        return settlement;
    }

    async openReplication(
        setting: RemoteDBSettings,
        _: boolean,
        showResult: boolean,
        ignoreCleanLock = false,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder
    ) {
        return await this.runJournalTransfer(async (stopGeneration) => {
            const client = this.setupJournalSyncClient(setting);
            try {
                // Setup may synchronously re-enter Stop while admitting the client.
                // The cancellation fence starts when this attempt enters its
                // connectivity preflight, not while that client is being obtained.
                stopGeneration = this.journalTransferStopGeneration;
                if (
                    !(await this.checkReplicationConnectivity(
                        false,
                        ignoreCleanLock,
                        showResult,
                        setting,
                        client,
                        recordCompatibilityDecision
                    ))
                ) {
                    return false;
                }
                if (stopGeneration !== this.journalTransferStopGeneration) return false;
                this.hasEnteredReplication = true;
                return await client.sync(showResult);
            } finally {
                client.resetAllCaches();
            }
        });
    }

    /**
     * Run one finite Journal attempt against one settings-bound borrowed client.
     *
     * Only a rejection observed by this attempt is projected into recovery;
     * unavailable storage and later transport failures do not reuse old state.
     */
    async openOneShotReplicationWithOutcome(
        setting: RemoteDBSettings,
        showResult: boolean,
        ignoreCleanLock = false
    ): Promise<ReplicationOutcome> {
        let decision: CentralCompatibilityDecision = CENTRAL_COMPATIBILITY_NOT_ASSESSED;
        const recordDecision: CentralCompatibilityDecisionRecorder = (next) => {
            decision = next;
        };
        try {
            const result = await this.openReplication(setting, false, showResult, ignoreCleanLock, recordDecision);
            return outcomeFromFiniteOpenReplication(result, centralCompatibilityRecoveryHint(decision));
        } catch (error) {
            return replicationFailed(error, centralCompatibilityRecoveryHint(decision));
        }
    }

    private async runDirectionalReplication(
        setting: RemoteDBSettings,
        showingNotice: boolean | undefined,
        transfer: (client: JournalSyncCore) => Promise<boolean>,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder,
        rescan = false
    ): Promise<boolean> {
        return await this.runJournalTransfer(async (stopGeneration) => {
            const client = this.setupJournalSyncClient(setting);
            try {
                stopGeneration = this.journalTransferStopGeneration;
                if (
                    !(await this.checkReplicationConnectivity(
                        false,
                        false,
                        !!showingNotice,
                        setting,
                        client,
                        recordCompatibilityDecision
                    ))
                ) {
                    return false;
                }
                if (stopGeneration !== this.journalTransferStopGeneration) return false;
                this.hasEnteredReplication = true;
                return await transfer(client);
            } finally {
                client.resetAllCaches();
            }
        }, rescan);
    }

    /** Capture only the compatibility decision made by this exact borrowed client. */
    private async runDirectionalReplicationWithOutcome(
        setting: RemoteDBSettings,
        showingNotice: boolean | undefined,
        transfer: (client: JournalSyncCore) => Promise<boolean>
    ): Promise<ReplicationOutcome> {
        let decision: CentralCompatibilityDecision = CENTRAL_COMPATIBILITY_NOT_ASSESSED;
        const recordDecision: CentralCompatibilityDecisionRecorder = (next) => {
            decision = next;
        };
        try {
            const result = await this.runDirectionalReplication(setting, showingNotice, transfer, recordDecision);
            return outcomeFromFiniteOpenReplication(result, centralCompatibilityRecoveryHint(decision));
        } catch (error) {
            return replicationFailed(error, centralCompatibilityRecoveryHint(decision));
        }
    }

    /** A history change must not overlap an admitted transfer, including its connectivity checks. */
    isJournalTransferActive(): boolean {
        return !!this.activeJournalTransfers?.size;
    }

    /** Reserve the current checkpoint for a host history change. A busy request does not run. */
    runJournalMaintenance(operation: () => Promise<void>): Promise<boolean> {
        return this.runJournalTransfer(async () => {
            await operation();
            return true;
        }, true);
    }

    /** Reset local history for this connection. No remote preflight or transfer is needed. */
    async resetJournalHistory(
        setting: RemoteDBSettings,
        scope: JournalHistoryScope
    ): Promise<JournalMaintenanceResult> {
        try {
            const completed = await this.runJournalMaintenance(() =>
                this.setupJournalSyncClient(setting).resetJournalHistory(scope)
            );
            return completed ? "completed" : "busy";
        } catch (error) {
            Logger(error, LOG_LEVEL_VERBOSE);
            return "failed";
        }
    }

    /** Scan all retained keys or all local changes, preserving transfer history in both directions. */
    async rescanJournal(
        setting: RemoteDBSettings,
        direction: JournalRescanDirection,
        showingNotice = true
    ): Promise<JournalRescanResult> {
        if (this.isJournalTransferActive() || this.journalTransferStopSettlement) return "busy";
        const generation = this.journalTransferStopGeneration;
        let completed = false;
        try {
            completed = await this.runDirectionalReplication(
                setting,
                showingNotice,
                (client) => client.rescanJournal(direction, showingNotice),
                undefined,
                true
            );
        } catch (error) {
            Logger(error, LOG_LEVEL_VERBOSE);
        }
        if (generation !== this.journalTransferStopGeneration) return "stopped";
        return completed ? "completed" : "failed";
    }

    async replicateAllToServer(setting: RemoteDBSettings, showingNotice?: boolean) {
        return await this.runDirectionalReplication(setting, showingNotice, (client) =>
            client.sendLocalJournal(showingNotice)
        );
    }

    async replicateAllToServerWithOutcome(setting: RemoteDBSettings, showingNotice?: boolean) {
        return await this.runDirectionalReplicationWithOutcome(setting, showingNotice, (client) =>
            client.sendLocalJournal(showingNotice)
        );
    }

    /** Return the stopped Journal from the current transfer client without creating another client. */
    getStoppedJournal(): StoppedJournal | undefined {
        return this._client?.getStoppedJournal();
    }

    /** Recheck connectivity and compatibility, skip the confirmed Journal, and resume receipt. */
    async skipStoppedJournalAndResume(
        setting: RemoteDBSettings,
        stopped: StoppedJournal,
        showingNotice = true
    ): Promise<boolean> {
        return await this.runDirectionalReplication(setting, showingNotice, (client) =>
            client.skipStoppedJournalAndResume(stopped, showingNotice)
        );
    }

    async replicateAllFromServer(setting: RemoteDBSettings, showingNotice?: boolean) {
        return await this.runDirectionalReplication(setting, showingNotice, (client) =>
            client.receiveRemoteJournal(showingNotice)
        );
    }

    async replicateAllFromServerWithOutcome(setting: RemoteDBSettings, showingNotice?: boolean) {
        return await this.runDirectionalReplicationWithOutcome(setting, showingNotice, (client) =>
            client.receiveRemoteJournal(showingNotice)
        );
    }

    async checkReplicationConnectivity(
        skipCheck: boolean,
        ignoreCleanLock = false,
        showMessage = false,
        setting: RemoteDBSettings = this.currentSettings,
        client?: JournalSyncCore,
        recordCompatibilityDecision?: CentralCompatibilityDecisionRecorder
    ) {
        recordCompatibilityDecision?.(CENTRAL_COMPATIBILITY_NOT_ASSESSED);
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const activeClient = client ?? this.setupJournalSyncClient(setting);
        if (!(await activeClient.isAvailable())) {
            return false;
        }
        if (!skipCheck) {
            // Keep compatibility result semantics strict: epoch/cache policy is handled as a separate preflight.
            await activeClient.ensureCheckpointCachesAreFresh();
            this.remoteCleaned = false;
            this.remoteLocked = false;
            this.remoteLockedAndDeviceNotAccepted = false;
            this.tweakSettingsMismatched = false;
            this.preferredTweakValue = undefined;
            let tweakAssessment: TweakAssessment | undefined;
            const ensure = await this.ensureBucketIsCompatible(
                this.nodeid,
                journalVersionRange(setting),
                setting,
                activeClient,
                (assessment) => {
                    tweakAssessment = assessment;
                }
            );
            if (ensure == "INCOMPATIBLE") {
                recordCompatibilityDecision?.(
                    centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.INCOMPATIBLE_VERSION)
                );
                Logger(
                    "The remote database has no compatibility with the running version. Please upgrade the plugin.",
                    LOG_LEVEL_NOTICE
                );
                return false;
            } else if (ensure == "ID_KEY_MISMATCH") {
                recordCompatibilityDecision?.(
                    centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.ID_DERIVATION_MISMATCH)
                );
                Logger("The remote ID derivation key does not match this device.", LOG_LEVEL_NOTICE);
                return false;
            } else if (ensure == "NODE_LOCKED") {
                recordCompatibilityDecision?.(
                    centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED)
                );
                Logger(
                    "The remote database has been rebuilt or corrupted since we have synchronized last time. Fetch rebuilt DB, explicit unlocking or chunk clean-up is required.",
                    LOG_LEVEL_NOTICE
                );
                this.remoteLockedAndDeviceNotAccepted = true;
                this.remoteLocked = true;
                return false;
            } else if (ensure == "LOCKED") {
                this.remoteLocked = true;
            } else if (ensure == "NODE_CLEANED") {
                if (ignoreCleanLock) {
                    this.remoteLocked = true;
                } else {
                    recordCompatibilityDecision?.(
                        centralCompatibilityRejected(CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_CLEANED)
                    );
                    Logger(
                        "The remote database has been cleaned up. Fetch rebuilt DB, explicit unlocking or chunk clean-up is required.",
                        LOG_LEVEL_NOTICE
                    );
                    this.remoteLockedAndDeviceNotAccepted = true;
                    this.remoteLocked = true;
                    this.remoteCleaned = true;
                    return false;
                }
            } else if (ensure == "OK") {
                /* NO OP FOR NARROWING */
            } else if (ensure[0] == "MISMATCHED") {
                recordCompatibilityDecision?.(
                    centralCompatibilityRejected(
                        CENTRAL_COMPATIBILITY_REJECTION_REASONS.TWEAK_MISMATCH,
                        ensure[1],
                        tweakAssessment
                    )
                );
                Logger(this.translate("liveSyncReplicator.mismatchedTweakDetected"), LOG_LEVEL_NOTICE);
                this.tweakSettingsMismatched = true;
                this.preferredTweakValue = ensure[1];
                return false;
            }
            recordCompatibilityDecision?.(CENTRAL_COMPATIBILITY_ACCEPTED);
        }
        return true;
    }
    closeReplication() {
        // A never-used trial Replicator owns no Journal client. Closing it must
        // not construct the resource which this method is meant to release.
        const reportClosure = this.hasEnteredReplication;
        this.hasEnteredReplication = false;
        const client = this._client;
        // Detach before disposal so a later lazy access cannot reconfigure and
        // reuse a client whose storage adapter has already been retired.
        this._client = undefined;
        client?.dispose();
        this.syncStatus = "CLOSED";
        if (reportClosure) {
            Logger("Replication closed");
        }
        this.updateInfo();
    }

    async tryResetRemoteDatabase(setting: RemoteDBSettings) {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        this.closeReplication();
        try {
            if (!(await this.client.resetBucket())) {
                throw new Error("Could not reset remote bucket");
            }
            Logger("Remote Bucket Cleared", LOG_LEVEL_NOTICE);
            await this.tryCreateRemoteDatabase(setting);
        } catch (ex) {
            Logger("Something happened on Remote Bucket Clear", LOG_LEVEL_NOTICE);
            Logger(ex, LOG_LEVEL_NOTICE);
            throw ex;
        }
    }

    async tryCreateRemoteDatabase(setting: RemoteDBSettings) {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        this.closeReplication();
        Logger("Remote Database Created or Connected", LOG_LEVEL_NOTICE);
        if (!(await this.ensurePBKDF2Salt(setting, true, false))) {
            throw new Error("Could not ensure PBKDF2 salt (Security Seed)");
        }
        return await Promise.resolve();
    }

    private async createInitialIdDerivationProof(setting: RemoteDBSettings): Promise<string | undefined> {
        const idKey = configuredIdKey(setting);
        if (!idKey || !setting.encrypt || !setting.usePathObfuscation) return undefined;
        const proof = await computeKeyedId(idKey, "remote-agreement", "journal-milestone-v1");
        return await encryptString(proof, setting.passphrase);
    }

    async markRemoteLocked(setting: RemoteDBSettings, locked: boolean, lockByClean: boolean) {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const defInitPoint: EntryMilestoneInfo = {
            _id: MILSTONE_DOCID as DocumentID,
            type: "milestoneinfo",
            created: Date.now(),
            locked: locked,
            cleaned: lockByClean,
            accepted_nodes: [this.nodeid],
            node_chunk_info: { [this.nodeid]: journalVersionRange(setting) },
            node_info: {},
            tweak_values: {},
        };

        const client = this.setupJournalSyncClient(setting);
        const existingMilestone = await readRemoteMilestone(client);
        await this.assertBucketIdentity(setting, existingMilestone, client);
        const initialProof = existingMilestone ? undefined : await this.createInitialIdDerivationProof(setting);
        const remoteMilestone: EntryMilestoneInfo = {
            ...defInitPoint,
            ...(existingMilestone ?? {}),
            ...(initialProof ? { encrypted_id_derivation_proof: initialProof } : {}),
        };
        remoteMilestone.node_chunk_info = { ...defInitPoint.node_chunk_info, ...remoteMilestone.node_chunk_info };
        remoteMilestone.accepted_nodes = [this.nodeid];
        remoteMilestone.locked = locked;
        remoteMilestone.cleaned = remoteMilestone.cleaned || lockByClean;
        if (locked) {
            Logger("Lock remote bucket to prevent data corruption", LOG_LEVEL_NOTICE);
        } else {
            Logger("Unlock remote bucket to prevent data corruption", LOG_LEVEL_NOTICE);
        }
        if (!(await client.uploadJson(MILSTONE_DOCID, remoteMilestone))) {
            throw new Error("Could not upload remote milestone");
        }
    }
    async markRemoteResolved(setting: RemoteDBSettings) {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const defInitPoint: EntryMilestoneInfo = {
            _id: MILSTONE_DOCID as DocumentID,
            type: "milestoneinfo",
            created: Date.now(),
            locked: false,
            accepted_nodes: [this.nodeid],
            node_chunk_info: { [this.nodeid]: journalVersionRange(setting) },
            node_info: {},
            tweak_values: {},
        };

        const client = this.setupJournalSyncClient(setting);
        const existingMilestone = await readRemoteMilestone(client);
        await this.assertBucketIdentity(setting, existingMilestone, client);
        const initialProof = existingMilestone ? undefined : await this.createInitialIdDerivationProof(setting);
        const remoteMilestone: EntryMilestoneInfo = {
            ...defInitPoint,
            ...(existingMilestone ?? {}),
            ...(initialProof ? { encrypted_id_derivation_proof: initialProof } : {}),
        };
        remoteMilestone.node_chunk_info = { ...defInitPoint.node_chunk_info, ...remoteMilestone.node_chunk_info };
        remoteMilestone.accepted_nodes = Array.from(new Set([...remoteMilestone.accepted_nodes, this.nodeid]));
        Logger("Mark this device as 'resolved'.", LOG_LEVEL_NOTICE);
        if (!(await client.uploadJson(MILSTONE_DOCID, remoteMilestone))) {
            throw new Error("Could not upload remote milestone");
        }
    }

    async tryConnectRemote(setting: RemoteDBSettings, showResult: boolean = true): Promise<boolean> {
        const endpoint = setting.endpoint;
        let testClient: MinioStorageAdapter | undefined;
        try {
            assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
            testClient = new MinioStorageAdapter(setting, this.env);
            await testClient.listFiles("", 1);
            Logger(`Connected to ${endpoint} successfully!`, LOG_LEVEL_NOTICE);
            return true;
        } catch (ex) {
            Logger(`Error! Could not connected to ${endpoint}\n${(ex as Error).message}`, LOG_LEVEL_NOTICE);
            Logger(ex, LOG_LEVEL_NOTICE);
            return false;
        } finally {
            testClient?.dispose();
        }
    }

    async resetRemoteTweakSettings(setting: RemoteDBSettings) {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        try {
            const remoteMilestone = await this.client.downloadJson<EntryMilestoneInfo>(MILSTONE_DOCID);
            if (!remoteMilestone) {
                throw new Error("Missing remote milestone");
            }
            await this.assertBucketIdentity(setting, remoteMilestone, this.client);
            remoteMilestone.tweak_values = {};
            Logger(`tweak values on the remote database have been cleared`, LOG_LEVEL_VERBOSE);
            await this.client.uploadJson(MILSTONE_DOCID, remoteMilestone);
        } catch (ex) {
            Logger(`Could not retrieve remote milestone`, LOG_LEVEL_NOTICE);
            throw ex;
        }
    }

    async setPreferredRemoteTweakSettings(setting: RemoteDBSettings): Promise<void> {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        // Preferred-tweak writes are finite trial-settings operations. Do not
        // borrow or reconfigure the active Journal client.
        const trialClient = new JournalSyncCore(
            setting,
            this.simpleStore,
            this.env,
            new MinioStorageAdapter(setting, this.env)
        );
        try {
            const remoteMilestone = await trialClient.downloadJson<EntryMilestoneInfo>(MILSTONE_DOCID);
            if (!remoteMilestone) {
                throw new Error("Missing remote milestone");
            }
            await this.assertBucketIdentity(setting, remoteMilestone, trialClient);
            remoteMilestone.tweak_values[DEVICE_ID_PREFERRED] = getEffectiveTweakValues(setting) satisfies TweakValues;
            Logger(`Preferred tweak values have been registered`, LOG_LEVEL_VERBOSE);
            if (!(await trialClient.uploadJson(MILSTONE_DOCID, remoteMilestone))) {
                throw new Error("Could not upload remote milestone");
            }
        } catch (ex) {
            Logger(`Could not update remote preferred tweak values`, LOG_LEVEL_NOTICE);
            throw ex;
        } finally {
            trialClient.dispose();
        }
    }

    async getRemotePreferredTweakValues(setting: RemoteDBSettings): Promise<RemotePreferredTweakResult> {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        // Preferred-tweak inspection is a finite trial-settings operation. Do
        // not borrow or reconfigure the active Journal client.
        const trialClient = new JournalSyncCore(
            setting,
            this.simpleStore,
            this.env,
            new MinioStorageAdapter(setting, this.env)
        );
        try {
            const result = await trialClient.downloadJsonWithResult<EntryMilestoneInfo>(MILSTONE_DOCID);
            if (result.status === JournalStorageReadStatuses.NOT_FOUND) {
                return {
                    status: RemotePreferredTweakStatuses.NOT_CONFIGURED,
                    reason: RemotePreferredTweakNotConfiguredReasons.MILESTONE_MISSING,
                };
            }
            if (result.status === JournalStorageReadStatuses.UNAVAILABLE) {
                return {
                    status: RemotePreferredTweakStatuses.UNAVAILABLE,
                    error: result.error,
                };
            }
            const preferred = result.value.tweak_values?.[DEVICE_ID_PREFERRED];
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
        } finally {
            trialClient.dispose();
        }
    }

    async getRemoteStatus(setting: RemoteDBSettings): Promise<false | RemoteDBStatus> {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const testClient = new MinioStorageAdapter(setting, this.env);
        try {
            return await testClient.getUsage();
        } finally {
            testClient.dispose();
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
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const trialClient = new JournalSyncCore(
            setting,
            this.simpleStore,
            this.env,
            new MinioStorageAdapter(setting, this.env)
        );
        try {
            const result = await trialClient.downloadJsonWithResult<EntryMilestoneInfo>(MILSTONE_DOCID);
            if (result.status === JournalStorageReadStatuses.NOT_FOUND) return projectJoinedDevices(undefined);
            if (result.status === JournalStorageReadStatuses.UNAVAILABLE) throw result.error;
            return projectJoinedDevices(result.value);
        } finally {
            trialClient.dispose();
        }
    }

    async forgetJoinedDevice(setting: RemoteDBSettings, deviceId: string): Promise<ForgetJoinedDeviceResult> {
        assertSupportedPathNormalizationVersion(setting.pathNormalizationVersion);
        const ownDeviceId = await this.getOwnJoinedDeviceId();
        const trialClient = new JournalSyncCore(
            setting,
            this.simpleStore,
            this.env,
            new MinioStorageAdapter(setting, this.env)
        );
        try {
            const store: JoinedDevicesStore = {
                read: async () => {
                    const result = await trialClient.downloadJsonWithResult<EntryMilestoneInfo>(MILSTONE_DOCID);
                    if (result.status === JournalStorageReadStatuses.NOT_FOUND) return undefined;
                    if (result.status === JournalStorageReadStatuses.UNAVAILABLE) throw result.error;
                    await this.assertBucketIdentity(setting, result.value, trialClient);
                    return { milestone: result.value, revision: result.revision };
                },
                write: async (milestone, revision) =>
                    await trialClient.uploadJsonIfUnchanged(MILSTONE_DOCID, milestone, revision),
            };
            return await forgetJoinedDeviceFromStore(store, deviceId, ownDeviceId);
        } finally {
            trialClient.dispose();
        }
    }

    getConnectedDeviceList(
        setting?: RemoteDBSettings
    ): Promise<false | { node_info: Record<string, NodeData>; accepted_nodes: string[] }> {
        return Promise.resolve(false);
    }
}

export function isLiveSyncJournalReplicator(value: unknown): value is LiveSyncJournalReplicator {
    return value instanceof LiveSyncJournalReplicator;
}
