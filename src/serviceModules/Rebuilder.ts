import { getUnencryptedContentRejectionMessage } from "@lib/replication/unencryptedContentMessages.ts";
import { FlagFilesHumanReadable } from "@lib/common/models/redflag.const";
import { REMOTE_COUCHDB, REMOTE_MINIO, REMOTE_P2P } from "@lib/common/models/setting.const";
import { DEFAULT_SETTINGS } from "@lib/common/models/setting.const.defaults";
import type { IFileHandler } from "@lib/interfaces/FileHandler";
import type { APIService } from "@lib/services/base/APIService";
import type { AppLifecycleService } from "@lib/services/base/AppLifecycleService";
import type { DatabaseEventService } from "@lib/services/base/DatabaseEventService";
import type { DatabaseService } from "@lib/services/base/DatabaseService";
import type { RemoteService } from "@lib/services/base/RemoteService";
import type { ReplicationService } from "@lib/services/base/ReplicationService";
import type { ReplicatorService } from "@lib/services/base/ReplicatorService";
import type { SettingService } from "@lib/services/base/SettingService";
import type { VaultService } from "@lib/services/base/VaultService";
import type { UIService } from "@lib/services/implements/base/UIService";
import type { FetchCompletionOptions, Rebuilder } from "@lib/interfaces/DatabaseRebuilder";
import type { StorageAccess } from "@lib/interfaces/StorageAccess";
import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "octagonal-wheels/common/logger";
import { delay } from "octagonal-wheels/promises";
import type { LiveSyncEventHub } from "@lib/hub/hub";
import { EVENT_DATABASE_REBUILT } from "@lib/events/coreEvents";
import { ServiceModuleBase } from "@lib/serviceModules/ServiceModuleBase";
import type { ControlService } from "@lib/services/base/ControlService";
import type { IFileProcessingService, IPathService } from "@lib/services/base/IService";
import { getPathNormalizationVersion } from "@lib/common/pathNormalization";
import { assertMetadataPathIdentities, assertUniqueStoragePathIdentities } from "@lib/common/pathIdentity";
import { VERSIONING_DOCID, type EntryDoc } from "@lib/common/types";
import { assertDatabasePathIdentity, assertMatchingPathIdentityFeature } from "@lib/pouchdb/pathIdentityCompatibility";
import {
    assessRemoteFeatureDocument,
    COUCHDB_GC_GENERATION_LOCKS_FEATURE,
    describeRemoteFeatureRejection,
} from "@lib/pouchdb/remoteFeatureCompatibility";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb";
import {
    checkRemoteFeaturesForInitialSync,
    fetchChangesForInitialSync,
    isRetryableStreamingFetchFailure,
} from "@lib/pouchdb/StreamingFetch";
import { getConfiguredFunctionsForEncryption } from "@lib/pouchdb/encryption";
import { AuthorizationHeaderGenerator, generateCredentialObject } from "@lib/replication/httplib";
import {
    getUnencryptedContentRejection,
    isUnencryptedContentRejectedError,
} from "@lib/replication/UnencryptedContentRejectedError";
import { isRemediationModeActive, parseHeaderValues } from "@lib/common/utils";
import { sizeToHumanReadable } from "octagonal-wheels/number";
import { REMOTE_RESOURCE_KINDS } from "@lib/replication";
import { sameGcLocalBinding } from "@lib/replication/GC/localBinding.ts";
import type { ReplicatorInstance } from "@lib/replication/ReplicatorInstance.ts";
import type {
    CouchDBGcFreshFetchScope,
    CouchDBGcFreshFetchState,
    InitialFetchFastForward,
    InitialFetchFastForwardResource,
} from "@lib/replication";
import { VaultScanResults } from "@lib/services/base/VaultScanResult";
import {
    canResumeGcFetch,
    isGcFetchScope,
    requireFreshGcFetchScope,
    withGcFreshFetchProvider,
} from "./rebuilderGcFetch.ts";

const FAST_FETCH_CHECKPOINT_KEY = "fast-fetch-checkpoint";
const FAST_FETCH_RETRY_DELAYS = [2000, 5000, 10000, 20000];

type Settings = ReturnType<SettingService["currentSettings"]>;

type FetchCheckpoint =
    | { remote: string; sequence: number | string; gc?: CouchDBGcFreshFetchScope; complete?: never }
    | { remote: string; complete: true; gc: CouchDBGcFreshFetchScope; sequence?: never };

function couchDBFetchURL(settings: Settings): string {
    return (
        settings.couchDB_URI.replace(/\/+$/, "") + (settings.couchDB_DBNAME === "" ? "" : "/" + settings.couchDB_DBNAME)
    );
}

/** Legacy reset facet used only by the central-remote rebuild workflow. */
interface CentralRemoteResetter extends ReplicatorInstance {
    tryResetRemoteDatabase(setting: ReturnType<SettingService["currentSettings"]>): Promise<void>;
}

function canResetCentralRemote(replicator: ReplicatorInstance): replicator is CentralRemoteResetter {
    return "tryResetRemoteDatabase" in replicator && typeof replicator.tryResetRemoteDatabase === "function";
}

/** Read-only Journal facet used before Fetch replaces the local database. */
interface JournalPathIdentityChecker extends ReplicatorInstance {
    assertRemotePathIdentity(setting: ReturnType<SettingService["currentSettings"]>): Promise<void>;
}

function canCheckJournalPathIdentity(replicator: ReplicatorInstance): replicator is JournalPathIdentityChecker {
    return "assertRemotePathIdentity" in replicator && typeof replicator.assertRemotePathIdentity === "function";
}

/** Pre-reset lock which preserves the identity of the journals being replaced. */
interface JournalRebuildLocker extends CentralRemoteResetter {
    markRemoteLockedForRebuild(setting: ReturnType<SettingService["currentSettings"]>): Promise<void>;
}

function canLockJournalForRebuild(replicator: ReplicatorInstance): replicator is JournalRebuildLocker {
    return (
        canResetCentralRemote(replicator) &&
        "markRemoteLockedForRebuild" in replicator &&
        typeof replicator.markRemoteLockedForRebuild === "function"
    );
}

export interface ServiceRebuilderDependencies {
    events: LiveSyncEventHub;
    appLifecycle: AppLifecycleService;
    API: APIService;
    UI: UIService;
    setting: SettingService;
    remote: RemoteService;
    databaseEvents: DatabaseEventService;
    storageAccess: StorageAccess;
    replicator: ReplicatorService;
    vault: VaultService;
    replication: ReplicationService;
    database: DatabaseService;
    fileHandler: IFileHandler;
    fileProcessing: IFileProcessingService;
    control: ControlService;
    path: IPathService;
}

export class ServiceRebuilder extends ServiceModuleBase<ServiceRebuilderDependencies> implements Rebuilder {
    private events: LiveSyncEventHub;
    private appLifecycle: AppLifecycleService;
    private API: APIService;
    private UI: UIService;
    private setting: SettingService;
    private remote: RemoteService;
    private databaseEvents: DatabaseEventService;
    private storageAccess: StorageAccess;
    private replicator: ReplicatorService;
    private vault: VaultService;
    private replication: ReplicationService;
    private database: DatabaseService;
    private fileHandler: IFileHandler;
    private fileProcessing: IFileProcessingService;
    private control: ControlService;
    private path: IPathService;
    private pendingGcFetch: CouchDBGcFreshFetchScope | undefined;
    constructor(services: ServiceRebuilderDependencies) {
        super(services);
        this.events = services.events;
        this.appLifecycle = services.appLifecycle;
        this.API = services.API;
        this.UI = services.UI;
        this.setting = services.setting;
        this.remote = services.remote;
        this.databaseEvents = services.databaseEvents;
        this.storageAccess = services.storageAccess;
        this.replicator = services.replicator;
        this.vault = services.vault;
        this.replication = services.replication;
        this.database = services.database;
        this.fileHandler = services.fileHandler;
        this.fileProcessing = services.fileProcessing;
        this.control = services.control;
        this.path = services.path;
        services.database.onDatabaseReset.addHandler(this._onResetLocalDatabase.bind(this));
        // services.remote.tryResetDatabase.setHandler(this._tryResetRemoteDatabase.bind(this));
        // services.remote.tryCreateDatabase.setHandler(this._tryCreateRemoteDatabase.bind(this));
        services.setting.suspendAllSync.addHandler(this._allSuspendAllSync.bind(this));
    }

    async $performRebuildDB(
        method: "localOnly" | "remoteOnly" | "rebuildBothByThisDevice" | "localOnlyWithChunks"
    ): Promise<void> {
        if (method == "localOnly") {
            await this.$fetchLocal();
        }
        if (method == "localOnlyWithChunks") {
            await this.$fetchLocal(true);
        }
        if (method == "remoteOnly") {
            await this.$rebuildRemote();
        }
        if (method == "rebuildBothByThisDevice") {
            await this.$rebuildEverything();
        }
    }

    async informOptionalFeatures() {
        await this.UI.showMarkdownDialog(
            "All optional features are disabled",
            `Customisation Sync and Hidden File Sync will all be disabled.
Please enable them from the settings screen after setup is complete.`,
            ["OK"]
        );
    }
    async rebuildRemote() {
        await this.checkPathIdentitiesBeforeReconstruction(true);
        await this.replicator.runBoundedRemoteActivity(() => this.performRemoteRebuild(), {
            label: "rebuild-remote",
        });
        await this.informOptionalFeatures();
    }

    private async performRemoteRebuild() {
        await this.setting.suspendExtraSync();
        await this.setting.applyPartial({
            isConfigured: true,
            notifyThresholdOfRemoteStorageSize: DEFAULT_SETTINGS.notifyThresholdOfRemoteStorageSize,
        });
        // this.core.settings.isConfigured = true;
        // this.core.settings.notifyThresholdOfRemoteStorageSize = DEFAULT_SETTINGS.notifyThresholdOfRemoteStorageSize;
        await this.control.applySettings();
        await this.markRemoteLockedForRebuild();
        await this._tryResetRemoteDatabase();
        await this.replication.markLocked();
        await delay(500);
        await delay(1000);
        await this.replication.replicateAllToRemote(true);
        await delay(1000);
        // The second standard pass predates the removed bulk pre-send path. It converges follow-up
        // writes and conflict resolutions which the first pass may produce after a remote reset.
        await this.replication.replicateAllToRemote(true);
    }
    $rebuildRemote(): Promise<void> {
        return this.rebuildRemote();
    }

    async rebuildEverything() {
        await this.checkPathIdentitiesBeforeReconstruction(false);
        await this.replicator.runBoundedRemoteActivity(() => this.performRebuildEverything(), {
            label: "rebuild-everything",
        });
        await this.informOptionalFeatures();
    }

    private async performRebuildEverything() {
        if (isRemediationModeActive(this.setting.currentSettings())) {
            // Rebuilding publishes the current storage as the remote, which is the opposite of
            // restoring an earlier state. Refuse before the local database is reset.
            // The caller may report only a generic failure, so state the reason here.
            this._log(
                `Rebuilding has been refused: remediation mode is active. Clear the modification-time limit to rebuild.`,
                LOG_LEVEL_NOTICE
            );
            throw new Error(
                "Rebuilding is not available while remediation mode is active. Clear the modification-time limit first."
            );
        }
        this.appLifecycle.resetIsReady();
        await this.setting.suspendExtraSync();
        // await this.askUseNewAdapter();
        await this.setting.applyPartial({
            isConfigured: true,
            notifyThresholdOfRemoteStorageSize: DEFAULT_SETTINGS.notifyThresholdOfRemoteStorageSize,
        });
        await this.control.applySettings();
        await this.resetLocalDatabase();
        await delay(1000);
        await this.prepareLocalDatabaseForRebuild();
        if (this.setting.currentSettings().remoteType === REMOTE_P2P) {
            // P2P has no central remote database to lock, reset, or seed. The
            // first device still needs the same local database initialisation
            // as other new-user workflows before it can host a peer session.
            if (!(await this.completePreparedRebuild())) {
                throw new Error("The local P2P rebuild could not be finalised.");
            }
            return;
        }
        await this.markRemoteLockedForRebuild();
        await this._tryResetRemoteDatabase();
        await this.replication.markLocked();
        await delay(500);
        // We do not have any other devices' data, so we do not need to ask for overwriting.
        await delay(1000);
        if (!(await this.replication.replicateAllToRemoteForRebuild(true))) {
            throw new Error("The first rebuild upload did not complete.");
        }
        await delay(1000);
        // Preserve the same convergence pass used by a remote-only rebuild.
        if (!(await this.replication.replicateAllToRemoteForRebuild(true))) {
            throw new Error("The final rebuild upload did not complete.");
        }
        if (!(await this.completePreparedRebuild())) {
            throw new Error("The rebuild could not be finalised.");
        }
    }

    $rebuildEverything(): Promise<void> {
        return this.rebuildEverything();
    }

    private async checkPathIdentitiesBeforeReconstruction(requireMatchingIds: boolean): Promise<void> {
        const settings = this.setting.currentSettings();
        if (requireMatchingIds && this.database.isDatabaseReady()) {
            await assertDatabasePathIdentity(this.database.localDatabase.localDatabase, settings);
        }
        if (getPathNormalizationVersion(settings) === 0) return;
        const paths = await this.storageAccess.getFileNames({ fresh: true });
        const selected = [];
        const databaseReady = this.database.isDatabaseReady();
        for (const path of paths) {
            if (!databaseReady || (await this.vault.isTargetFile(path, { skipCaseCollisionCheck: true })))
                selected.push(path);
        }
        await assertUniqueStoragePathIdentities(selected, this.path);
        if (databaseReady) {
            await assertMetadataPathIdentities(
                this.database.localDatabase.findAllDocs({ conflicts: true }),
                this.path,
                requireMatchingIds
            );
        }
    }

    private async checkRemotePathIdentityBeforeFetch(): Promise<boolean> {
        const settings = this.setting.currentSettings();
        if (settings.remoteType === REMOTE_MINIO) {
            const trial = await this.replicator.getNewReplicator(settings);
            if (!trial) throw new Error("Could not create a Journal replicator for the Fetch identity check.");
            try {
                if (!canCheckJournalPathIdentity(trial)) {
                    throw new Error("The Journal replicator does not support the Fetch identity check.");
                }
                await trial.assertRemotePathIdentity(settings);
            } finally {
                await trial.closeReplication();
            }
            return false;
        }
        if (settings.remoteType !== REMOTE_COUCHDB) return false;
        const remote = couchDBFetchURL(settings);
        const connection = await this.remote.connect(
            remote,
            generateCredentialObject(settings),
            settings.disableRequestURI || this.API.isMobile(),
            false,
            false,
            false,
            true,
            false,
            parseHeaderValues(settings.couchDB_CustomHeaders),
            settings.useRequestAPI,
            async () => {
                throw new Error("A version document does not require decryption.");
            },
            { useCouchDBCacheControlHeadersOnly: settings.useCouchDBCacheControlHeadersOnly === true }
        );
        if (typeof connection === "string") throw new Error(connection);
        try {
            let document;
            try {
                document = await connection.db.get(VERSIONING_DOCID);
            } catch (error) {
                if (!isErrorOfMissingDoc(error) || (await connection.db.info()).doc_count !== 0) throw error;
                return false;
            }
            const assessment = assessRemoteFeatureDocument(document);
            if (assessment.status !== "supported" && assessment.status !== "older-generation") {
                throw new Error(describeRemoteFeatureRejection(assessment));
            }
            assertMatchingPathIdentityFeature(document, settings);
            return (
                assessment.status === "supported" &&
                assessment.usedFeatures.includes(COUCHDB_GC_GENERATION_LOCKS_FEATURE)
            );
        } finally {
            await connection.close();
        }
    }

    $fetchLocal(
        makeLocalChunkBeforeSync?: boolean,
        preventMakeLocalFilesBeforeSync?: boolean,
        onCompleted?: () => Promise<void>
    ): Promise<void> {
        return this.fetchLocal(makeLocalChunkBeforeSync, preventMakeLocalFilesBeforeSync, true, onCompleted);
    }

    $fetchLocalDBFast(autoResume: boolean): Promise<void> {
        return this.fetchLocalDBFast(autoResume);
    }

    private async scheduleInitialisation(flag: string, prepareBeforeRestart?: () => Promise<void>): Promise<boolean> {
        try {
            await this.storageAccess.writeFileAuto(flag, "");
        } catch (ex) {
            this._log(`Could not create ${flag}`, LOG_LEVEL_NOTICE);
            this._log(ex, LOG_LEVEL_VERBOSE);
            return false;
        }

        this.appLifecycle.setSuspended(true);
        try {
            await prepareBeforeRestart?.();
        } catch (ex) {
            try {
                await this.storageAccess.delete(flag, true);
            } catch (cleanupError) {
                this._log(`Could not remove ${flag} after restart preparation failed`, LOG_LEVEL_NOTICE);
                this._log(cleanupError, LOG_LEVEL_VERBOSE);
            }
            this.appLifecycle.setSuspended(false);
            throw ex;
        }

        this.appLifecycle.performRestart();
        return true;
    }

    scheduleRebuild(prepareBeforeRestart?: () => Promise<void>): Promise<boolean> {
        return this.scheduleInitialisation(FlagFilesHumanReadable.REBUILD_ALL, prepareBeforeRestart);
    }

    scheduleFetch(prepareBeforeRestart?: () => Promise<void>): Promise<boolean> {
        return this.scheduleInitialisation(FlagFilesHumanReadable.FETCH_ALL, prepareBeforeRestart);
    }

    private async markRemoteLockedForRebuild(): Promise<void> {
        const settings = this.setting.currentSettings();
        if (settings.remoteType !== REMOTE_MINIO) {
            await this.replication.markLocked();
            return;
        }
        const replicator = this.replicator.getActiveReplicator();
        if (!replicator || !canLockJournalForRebuild(replicator)) {
            throw new Error("The active Journal replicator does not support safe reconstruction.");
        }
        await replicator.markRemoteLockedForRebuild(settings);
    }

    private async _tryResetRemoteDatabase(): Promise<void> {
        const currentReplicator = this.replicator.getActiveReplicator();
        const settings = this.setting.currentSettings();
        if (!currentReplicator) {
            this._log("No active replicator found when trying to reset remote database.", LOG_LEVEL_NOTICE);
            return;
        }
        if (!canResetCentralRemote(currentReplicator)) {
            throw new Error("The active replicator does not support resetting a central remote database.");
        }
        await currentReplicator.tryResetRemoteDatabase(settings);
    }

    // private async _tryCreateRemoteDatabase(): Promise<void> {
    //     const currentReplicator = this.replicator.getActiveReplicator();
    //     const settings = this.setting.currentSettings();
    //     if (!currentReplicator) {
    //         this._log("No active replicator found when trying to create remote database.", LOG_LEVEL_NOTICE);
    //         return;
    //     }
    //     await currentReplicator.tryCreateRemoteDatabase(settings);
    // }

    private _onResetLocalDatabase(): Promise<boolean> {
        this.storageAccess.clearTouched();
        return Promise.resolve(true);
    }

    async suspendAllSync() {
        await this.setting.applyPartial({
            liveSync: false,
            periodicReplication: false,
            syncOnSave: false,
            syncOnEditorSave: false,
            syncOnStart: false,
            syncOnFileOpen: false,
            syncAfterMerge: false,
        });
        await this.setting.suspendExtraSync();
    }
    async suspendReflectingDatabase(ignoreMinIO: boolean = false) {
        const settings = this.setting.currentSettings();
        if (settings.doNotSuspendOnFetching) return;
        if (!ignoreMinIO && settings.remoteType == REMOTE_MINIO) return;
        this._log(
            `Suspending reflection: Database and storage changes will not be reflected in each other until completely finished the fetching.`,
            LOG_LEVEL_NOTICE
        );
        await this.setting.applyPartial({
            suspendParseReplicationResult: true,
            suspendFileWatching: true,
        });
        await this.setting.saveSettingData();
    }
    /**
     * Stage reflection resumption and perform the final reconciliation checks.
     *
     * File watching is resumed in memory before the final scan so that changes
     * made while the scan is running can enter the storage-event queue. This
     * phase deliberately does not persist the resumed settings. The owning
     * completion boundary persists them only after the scan, replication
     * pre-check, and current batch-wait release have succeeded.
     *
     * @param ignoreMinIO Whether to resume reflection for a MinIO remote.
     * @returns `true` when the applicable reconciliation checks succeeded.
     */
    async resumeReflectingDatabase(ignoreMinIO = false, requireCompleteScan = false): Promise<boolean> {
        const settings = this.setting.currentSettings();
        if (settings.doNotSuspendOnFetching) {
            return !requireCompleteScan || (await this.vault.scanVault(true, true)) === VaultScanResults.COMPLETED;
        }
        if (!ignoreMinIO && settings.remoteType == REMOTE_MINIO) return true;
        this._log(`Database and storage reflection has been resumed!`, LOG_LEVEL_NOTICE);
        await this.setting.applyPartial({
            suspendParseReplicationResult: false,
            suspendFileWatching: false,
        });
        // Remediation mode refuses reconciliation scanning, so requesting a scan can only fail.
        // The fetched state therefore stays in the local database until the limit is cleared and
        // an ordinary scan runs; what is applied meanwhile is decided by the host.
        const inRemediationMode = isRemediationModeActive(this.setting.currentSettings());
        if (inRemediationMode) {
            if (requireCompleteScan) return false;
        } else {
            const scan = await this.vault.scanVault(true);
            if (!scan || (requireCompleteScan && scan !== VaultScanResults.COMPLETED)) return false;
        }
        if (!(await this.replication.onBeforeReplicate(false))) return false;
        return true;
    }

    private async prepareLocalDatabaseForRebuild(): Promise<void> {
        if (!this.database.isDatabaseReady()) {
            throw new Error("The selected local database is not ready for rebuild preparation.");
        }
        if (!(await this.vault.scanVault(true, true))) {
            throw new Error("The Vault could not be scanned for rebuild preparation.");
        }
        if (!(await this.databaseEvents.onDatabaseInitialised(true))) {
            throw new Error("The local database completion hooks failed during rebuild preparation.");
        }
        if (!(await this.fileProcessing.commitPendingFileEvents())) {
            throw new Error("The current file-event batch could not be released for rebuild preparation.");
        }
    }

    private async completePreparedRebuild(): Promise<boolean> {
        this.appLifecycle.resetIsReady();
        if (!this.database.isDatabaseReady()) return false;
        if (!(await this.fileProcessing.commitPendingFileEvents())) return false;
        this.appLifecycle.markIsReady();
        return true;
    }

    async fetchLocal(
        makeLocalChunkBeforeSync?: boolean,
        preventMakeLocalFilesBeforeSync?: boolean,
        autoResume = true,
        onCompleted?: () => Promise<void>
    ) {
        this.pendingGcFetch = undefined;
        await this.checkPathIdentitiesBeforeReconstruction(false);
        const managedGc = await this.checkRemotePathIdentityBeforeFetch();
        await this.setting.suspendExtraSync();
        // await this.askUseNewAdapter();
        await this.setting.applyPartial({
            isConfigured: true,
            notifyThresholdOfRemoteStorageSize: DEFAULT_SETTINGS.notifyThresholdOfRemoteStorageSize,
        });
        const settings = this.setting.currentSettings();
        if (isRemediationModeActive(settings)) {
            const date = new Date(settings.maxMTimeForReflectEvents);

            const ask = `Your settings restrict file reflection times to no later than ${date.toLocaleString()}.

**This is a recovery configuration.**

This operation should only be performed on an empty vault.
Are you sure you wish to proceed?`;
            const PROCEED = "I understand, proceed";
            const CANCEL = "Cancel operation";
            const CLEARANDPROCEED = "Clear restriction and proceed";
            const choices = [PROCEED, CLEARANDPROCEED, CANCEL] as const;
            const ret = await this.UI.confirm.askSelectStringDialogue(ask, choices, {
                title: "Confirm restricted fetch",
                defaultAction: CANCEL,
                timeout: 0,
            });
            if (ret == CLEARANDPROCEED) {
                await this.setting.applyPartial({ maxMTimeForReflectEvents: 0 });
                await this.setting.saveSettingData();
            }
            if (ret == CANCEL) {
                if (!managedGc) await onCompleted?.();
                return;
            }
        }
        await this.replicator.runBoundedRemoteActivity(
            () =>
                this.performFetchLocal({
                    makeLocalChunkBeforeSync,
                    preventMakeLocalFilesBeforeSync,
                    autoResume,
                    managedGc,
                    onCompleted,
                }),
            { label: "rebuild-fetch" }
        );
    }

    private async performFetchLocal({
        makeLocalChunkBeforeSync,
        preventMakeLocalFilesBeforeSync,
        autoResume,
        managedGc,
        onCompleted,
    }: {
        makeLocalChunkBeforeSync?: boolean;
        preventMakeLocalFilesBeforeSync?: boolean;
        autoResume: boolean;
        managedGc: boolean;
        onCompleted?: () => Promise<void>;
    }) {
        this.appLifecycle.resetIsReady();
        // If autoResume is disabled, do not suspend reflection even for Minio.
        await this.suspendReflectingDatabase(!autoResume);
        await this.control.applySettings();
        const settings = this.setting.currentSettings();
        const initial = managedGc ? await this.readGcFetchState(settings) : undefined;
        const checkpoint = initial ? await this.getFastFetchCheckpoint(couchDBFetchURL(settings)) : undefined;
        if (!(await this.resumeCompletedGcFetch(initial, checkpoint))) {
            const scope = await this.resetForFetch(settings, initial);
            await this.clearFastFetchCheckpoint();
            await delay(1000);
            await this.pullStandardFetch(settings, scope, makeLocalChunkBeforeSync, preventMakeLocalFilesBeforeSync);
            if (scope) await this.saveCompletedGcFetch(settings, scope);
        }
        if (autoResume && !(await this.finishRebuild(true, { onCompleted }))) {
            throw new Error("Standard Fetch could not be finalised.");
        }
    }

    private async pullStandardFetch(
        settings: Settings,
        scope: CouchDBGcFreshFetchScope | undefined,
        makeLocalChunkBeforeSync?: boolean,
        preventMakeLocalFilesBeforeSync?: boolean
    ) {
        if (isRemediationModeActive(this.setting.currentSettings())) {
            // Remediation mode restores an earlier state, so the files in storage are not staged
            // into the database first; staging them would publish the state being replaced, and
            // the preparation scan it requires is refused in this mode anyway.
            this._log(
                `Remediation mode: the files in storage are not stored in the database before fetching.`,
                LOG_LEVEL_NOTICE
            );
        } else if (makeLocalChunkBeforeSync) {
            await this.fileHandler.createAllChunks(true);
        } else if (!preventMakeLocalFilesBeforeSync) {
            await this.prepareLocalDatabaseForRebuild();
        } else {
            // Do not create local file entries before sync (Means use remote information)
        }
        const pull = scope
            ? () =>
                  this.replicator.runFiniteReplicationActivity(
                      () =>
                          withGcFreshFetchProvider(this.replicator, settings, (provider) =>
                              provider.pullCouchDBGcFreshFetch(settings, scope)
                          ),
                      { label: "couchdb-gc-fetch" }
                  )
            : () => this.replication.replicateAllFromRemoteForRebuild(true);
        if (!scope) {
            await this.replication.markResolved();
            await delay(500);
        }
        if (!(await pull())) {
            throw new Error("The first Standard Fetch pass did not complete.");
        }
        if (settings.remoteType !== REMOTE_P2P) {
            await delay(1000);
            if (!(await pull())) {
                throw new Error("The final Standard Fetch pass did not complete.");
            }
        }
    }

    async fetchLocalDBFast(autoResume: boolean) {
        this.pendingGcFetch = undefined;
        await this.setting.suspendExtraSync();
        await this.setting.applyPartial({
            isConfigured: true,
            notifyThresholdOfRemoteStorageSize: DEFAULT_SETTINGS.notifyThresholdOfRemoteStorageSize,
        });
        const settings = this.setting.currentSettings();
        if (settings.remoteType !== REMOTE_COUCHDB) {
            this._log(
                "Fast database fetch is available only for CouchDB remote. Falling back to standard fetch.",
                LOG_LEVEL_NOTICE
            );
            await this.fetchLocal(false, true, autoResume);
            return;
        }
        if (settings.useRequestAPI) {
            this._log(
                "Fast database fetch is unavailable while 'Use Internal API' is enabled. Falling back to Standard Fetch.",
                LOG_LEVEL_NOTICE
            );
            await this.fetchLocal(false, true, autoResume);
            return;
        }

        await this.replicator.runBoundedRemoteActivity(() => this.performFetchLocalDBFast(settings, autoResume), {
            label: "fast-fetch",
        });
    }

    private async performFetchLocalDBFast(settings: Settings, autoResume: boolean) {
        const remote = couchDBFetchURL(settings);
        const authHeader = await new AuthorizationHeaderGenerator().getAuthorizationHeader(
            generateCredentialObject(settings)
        );
        const customHeaders = parseHeaderValues(settings.couchDB_CustomHeaders);
        await this.checkPathIdentitiesBeforeReconstruction(false);
        const managedGc = await checkRemoteFeaturesForInitialSync(remote, authHeader, customHeaders, settings);

        this.appLifecycle.resetIsReady();
        await this.suspendReflectingDatabase();
        await this.control.applySettings();
        const initial = managedGc ? await this.readGcFetchState(settings) : undefined;
        const saved = await this.getFastFetchCheckpoint(remote);
        if (await this.resumeCompletedGcFetch(initial, saved)) {
            if (autoResume && !(await this.finishRebuild())) {
                throw new Error("Fast Fetch could not be finalised.");
            }
            return;
        }

        const checkpoint = this.resumableFastFetchCheckpoint(initial, saved);
        let since: number | string = checkpoint?.sequence ?? "0";
        let startsFresh = !checkpoint;
        let scope = checkpoint?.gc;
        if (checkpoint) {
            this._log(
                `Resuming fast database fetch from sequence: ${checkpoint.sequence}`,
                LOG_LEVEL_NOTICE,
                "fetch-init-resume"
            );
            if (
                !(await this.database.openDatabase({
                    databaseEvents: this.databaseEvents,
                    replicator: this.replicator,
                }))
            ) {
                throw new Error("The selected local database could not be opened for Fast Fetch.");
            }
            if (scope) {
                await this.requireCurrentGcImport(settings, scope);
            }
        } else {
            scope = await this.resetForFetch(settings, initial);
            if (saved) await this.clearFastFetchCheckpoint();
            await delay(1000);
        }

        if (scope) {
            await withGcFreshFetchProvider(this.replicator, settings, (provider) =>
                provider.reserveCouchDBGcFreshPull(scope)
            );
        }

        let localDB = this.database.localDatabase.localDatabase;
        if (checkpoint && !scope && (await localDB.info()).doc_count == 0) {
            this._log(
                "Fast fetch checkpoint found, but the local database is empty. Starting from the beginning.",
                LOG_LEVEL_NOTICE,
                "fetch-init-resume"
            );
            await this.clearFastFetchCheckpoint();
            await this.resetLocalDatabase();
            await delay(1000);
            localDB = this.database.localDatabase.localDatabase;
            since = "0";
            startsFresh = true;
        }
        const securitySeed = await this.replicator.createRemoteResource(REMOTE_RESOURCE_KINDS.SECURITY_SEED, settings);
        if (!securitySeed) {
            throw new Error("The selected provider cannot supply a Security Seed for Fast Fetch.");
        }
        let fastForwardResource: InitialFetchFastForwardResource | undefined;
        let fastForward: InitialFetchFastForward | undefined;
        try {
            const decrypt = settings.encrypt
                ? getConfiguredFunctionsForEncryption(
                      settings.passphrase,
                      false,
                      false,
                      () => securitySeed.read(),
                      settings.E2EEAlgorithm,
                      false,
                      undefined,
                      settings.acceptUnencryptedContent
                  ).outgoing
                : async (doc: EntryDoc) => doc;

            // Coordinated GC admits ordinary replication only once Fetch and reconciliation both finish.
            if (!scope && startsFresh && !settings.doNotSuspendOnFetching && (await localDB.info()).doc_count === 0) {
                fastForwardResource = await this.replicator.createRemoteResource(
                    REMOTE_RESOURCE_KINDS.INITIAL_FETCH_FAST_FORWARD,
                    this.setting.currentSettings()
                );
                fastForward = await fastForwardResource?.prepare();
            }

            for (let attempt = 0; ; attempt++) {
                try {
                    await fetchChangesForInitialSync(
                        localDB,
                        remote,
                        authHeader,
                        decrypt,
                        since,
                        (progress) => {
                            this._log(
                                `Fast fetch progress: ${progress.totalValidFetched} / ${progress.docsToFetch}\nTotal bytes fetched: ${sizeToHumanReadable(progress.totalBytes)}`,
                                LOG_LEVEL_NOTICE,
                                "fetch-init-progress"
                            );
                        },
                        async (sequence) => {
                            await this.saveFastFetchCheckpoint(remote, sequence, scope);
                            fastForward?.recordCheckpoint(sequence);
                        },
                        customHeaders,
                        fastForward?.recordStoredRevisions
                    );
                    break;
                } catch (ex) {
                    if (isUnencryptedContentRejectedError(ex)) {
                        this._log(
                            getUnencryptedContentRejectionMessage("fast-fetch"),
                            LOG_LEVEL_NOTICE,
                            "fetch-init-plaintext-rejected"
                        );
                        const rejection = getUnencryptedContentRejection(ex);
                        if (rejection) {
                            this._log(
                                `Fast Fetch rejected ${rejection.contentKind}: ${JSON.stringify(rejection.documentId)}`,
                                LOG_LEVEL_VERBOSE,
                                "fetch-init-plaintext-rejected"
                            );
                        }
                        throw ex;
                    }
                    // StreamingFetch owns failure classification. Retrying only its
                    // explicitly transient transport failures prevents deterministic
                    // authentication, protocol, decryption, or storage failures from
                    // consuming the retry budget. Each retry resumes from the latest
                    // contiguous checkpoint persisted by the previous attempt.
                    if (!isRetryableStreamingFetchFailure(ex) || attempt >= FAST_FETCH_RETRY_DELAYS.length) throw ex;
                    const savedProgress = await this.getFastFetchCheckpoint(remote);
                    const state = scope ? await this.requireCurrentGcImport(settings, scope) : undefined;
                    const resumable = this.resumableFastFetchCheckpoint(state, savedProgress);
                    since = resumable?.sequence ?? since;
                    this._log(
                        `Fast fetch interrupted. Retrying from sequence: ${since}`,
                        LOG_LEVEL_NOTICE,
                        "fetch-init-resume"
                    );
                    await delay(FAST_FETCH_RETRY_DELAYS[attempt]);
                }
            }

            if (fastForward) {
                const advanced = await fastForward.fastForward();
                this._log(
                    advanced
                        ? "Advanced the ordinary replication checkpoints through the verified initial Fast Fetch."
                        : "The initial Fast Fetch did not advance ordinary replication checkpoints.",
                    LOG_LEVEL_VERBOSE
                );
            }

            const allDocs = await localDB.allDocs({ include_docs: false });
            this._log(
                `Fast database fetch completed. Total documents in local database: ${allDocs.total_rows}`,
                LOG_LEVEL_NOTICE,
                "fetch-init-complete"
            );

            if (scope) {
                await this.requireCurrentGcImport(settings, scope);
                await this.saveCompletedGcFetch(settings, scope);
            } else {
                await this.replication.markResolved();
            }
            if (autoResume && !(await this.finishRebuild())) {
                throw new Error("Fast Fetch could not be finalised.");
            }
            if (!scope) await this.clearFastFetchCheckpoint();
        } finally {
            try {
                await fastForwardResource?.dispose();
            } finally {
                await securitySeed.dispose();
            }
        }
    }

    /**
     * Complete the final rebuild phases and establish application readiness.
     *
     * A failed completion restores the previous reflection settings in memory.
     * Persistence atomicity remains a responsibility of the host setting store;
     * Commonlib cannot roll back a store which writes successfully and then
     * reports an error.
     *
     * @param ignoreMinIO Whether to resume reflection for a MinIO remote.
     * @param options Host reconciliation result and completion callback for a scheduled Fetch.
     * @returns `true` when finalisation completed; otherwise, `false`.
     */
    async finishRebuild(ignoreMinIO = true, options: FetchCompletionOptions = {}): Promise<boolean> {
        this.appLifecycle.resetIsReady();
        const settings = this.setting.currentSettings();
        const scope = this.pendingGcFetch;
        const controlsReflection =
            !settings.doNotSuspendOnFetching && (ignoreMinIO || settings.remoteType !== REMOTE_MINIO);
        const previousReflectionState = {
            suspendParseReplicationResult: settings.suspendParseReplicationResult,
            suspendFileWatching: settings.suspendFileWatching,
        };
        let completed = false;
        try {
            if (!this.database.isDatabaseReady()) return false;
            if (scope && (options.reconciled === false || isRemediationModeActive(settings))) return false;
            if (!(await this.resumeReflectingDatabase(ignoreMinIO, scope !== undefined))) return false;
            if (!(await this.fileProcessing.commitPendingFileEvents())) return false;
            if (controlsReflection) {
                await this.setting.saveSettingData();
            }
            if (scope) {
                await withGcFreshFetchProvider(this.replicator, settings, (provider) =>
                    provider.completeCouchDBGcFreshFetch(settings, scope)
                );
            }
            await options.onCompleted?.();
            if (scope) {
                await this.clearFastFetchCheckpoint();
                this.pendingGcFetch = undefined;
            }
            // Remediation mode stays restricted after the rebuild: it refuses reconciliation
            // scanning, so readiness cannot be reported without claiming a scan which never ran.
            // A host which applies received documents only once ready needs its own allowance.
            if (!isRemediationModeActive(this.setting.currentSettings())) {
                this.appLifecycle.markIsReady();
            }
            completed = true;
            return true;
        } finally {
            if (!completed && controlsReflection) {
                await this.setting.applyPartial(previousReflectionState);
            }
        }
    }

    /**
     * Fetch local database with making all chunks.
     * This is a wrapper for {@link fetchLocal} with makeLocalChunkBeforeSync = true.
     *
     * @returns
     */
    async fetchLocalWithRebuild() {
        return await this.fetchLocal(true);
    }

    private async _allSuspendAllSync(): Promise<boolean> {
        await this.suspendAllSync();
        return true;
    }

    async resetLocalDatabase() {
        const suffix = this.API.getAppID() || "";
        await this.setting.applyPartial({ additionalSuffixOfDatabaseName: suffix });
        const reset = await this.database.resetDatabaseForCurrentSettings({
            databaseEvents: this.databaseEvents,
            replicator: this.replicator,
        });
        if (!reset) {
            throw new Error("The local database selected by the current settings could not be reset.");
        }
        this.events.emitEvent(EVENT_DATABASE_REBUILT);
    }

    private async readGcFetchState(settings: Settings): Promise<CouchDBGcFreshFetchState> {
        if (isRemediationModeActive(this.setting.currentSettings())) {
            throw new Error("A Vault reconciliation is required before this device can join Coordinated GC.");
        }
        const state = await withGcFreshFetchProvider(this.replicator, settings, (provider) =>
            provider.getCouchDBGcFreshFetchState(settings)
        );
        if (!state) {
            throw new Error("Coordinated GC is declared on this CouchDB remote, but enrolment is unavailable.");
        }
        return state;
    }

    private async requireCurrentGcImport(settings: Settings, scope: CouchDBGcFreshFetchScope) {
        const state = await this.readGcFetchState(settings);
        if (state.membership !== "new" || !canResumeGcFetch(state, scope)) {
            throw new Error("The local database or Coordinated GC generation changed during Fast Fetch.");
        }
        return state;
    }

    private async resetForFetch(settings: Settings, initial?: CouchDBGcFreshFetchState) {
        const previousSuffix = this.setting.currentSettings().additionalSuffixOfDatabaseName;
        await this.resetLocalDatabase();
        if (!initial) return;

        const scope = requireFreshGcFetchScope(initial, await this.readGcFetchState(settings));
        // Persist the new database selection before writing a checkpoint under its suffix.
        if (this.setting.currentSettings().additionalSuffixOfDatabaseName !== previousSuffix) {
            await this.setting.saveSettingData();
        }
        return scope;
    }

    private async resumeCompletedGcFetch(
        initial: CouchDBGcFreshFetchState | undefined,
        saved: FetchCheckpoint | undefined
    ) {
        if (!initial || !saved?.complete || !sameGcLocalBinding(initial.binding, saved.gc.binding)) return false;
        if (!canResumeGcFetch(initial, saved.gc)) {
            // Leave the local database available for checking edits before another Fetch resets it.
            await this.clearFastFetchCheckpoint();
            throw new Error(
                "The saved Fetch no longer matches this device's Coordinated GC participation. Please verify your edits and start Fetch again."
            );
        }
        this.pendingGcFetch = saved.gc;
        return true;
    }

    private resumableFastFetchCheckpoint(
        initial: CouchDBGcFreshFetchState | undefined,
        saved: FetchCheckpoint | undefined
    ) {
        if (!saved || saved.complete) return;
        if (!initial) return saved.gc ? undefined : saved;
        if (initial.membership === "new" && saved.gc && canResumeGcFetch(initial, saved.gc)) return saved;
    }

    private async getFastFetchCheckpoint(remote: string): Promise<FetchCheckpoint | undefined> {
        const rawCheckpoint = await this.setting.config.getValue(FAST_FETCH_CHECKPOINT_KEY);
        if (!rawCheckpoint) return undefined;

        try {
            const checkpoint = JSON.parse(rawCheckpoint) as Partial<FetchCheckpoint> & {
                pathNormalizationVersion?: number;
            };
            if (
                checkpoint.remote === remote &&
                getPathNormalizationVersion(checkpoint) === getPathNormalizationVersion(this.setting.currentSettings())
            ) {
                const { gc, sequence } = checkpoint;
                if (checkpoint.complete === true && isGcFetchScope(gc)) {
                    return { remote, complete: true, gc };
                }
                if (
                    checkpoint.complete === undefined &&
                    (typeof sequence === "string" || typeof sequence === "number") &&
                    (gc === undefined || isGcFetchScope(gc))
                ) {
                    return { remote, sequence, ...(gc === undefined ? {} : { gc }) };
                }
            }
        } catch {
            // Ignore invalid checkpoints and start cleanly.
        }
        await this.clearFastFetchCheckpoint();
        return undefined;
    }

    private saveFastFetchCheckpoint(remote: string, sequence: number | string, gc?: CouchDBGcFreshFetchScope) {
        return this.saveFetchCheckpoint({ remote, sequence, ...(gc === undefined ? {} : { gc }) });
    }

    private async saveCompletedGcFetch(settings: Settings, scope: CouchDBGcFreshFetchScope) {
        await this.saveFetchCheckpoint({ remote: couchDBFetchURL(settings), complete: true, gc: scope });
        this.pendingGcFetch = scope;
    }

    private async saveFetchCheckpoint(checkpoint: FetchCheckpoint): Promise<void> {
        await this.setting.config.setValue(
            FAST_FETCH_CHECKPOINT_KEY,
            JSON.stringify({
                ...checkpoint,
                pathNormalizationVersion: getPathNormalizationVersion(this.setting.currentSettings()),
            })
        );
    }

    private async clearFastFetchCheckpoint(): Promise<void> {
        await this.setting.config.delete(FAST_FETCH_CHECKPOINT_KEY);
    }
}
