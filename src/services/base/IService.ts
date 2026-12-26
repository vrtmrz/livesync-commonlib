import type { DispatchReplicationState, OutgoingStatus } from "./outgoingStatus.ts";
import type { LocalDatabaseIdentityComparison } from "@lib/pouchdb/localDatabaseIdentity";
import type { ValueStore, ValueDeleter } from "@vrtmrz/value-store";
import type { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { type LOG_LEVEL } from "octagonal-wheels/common/logger";
import type {
    AnyEntry,
    AUTO_MERGED,
    CouchDBCredentials,
    ConfigPassphraseStore,
    diff_result,
    DocumentID,
    EntryDoc,
    EntryHasPath,
    FileEventItem,
    FilePath,
    FilePathWithPrefix,
    LoadedEntry,
    MetaEntry,
    MISSING_OR_ERROR,
    ObsidianLiveSyncSettings,
    RemoteDBSettings,
    RemotePreferredTweakResult,
    SettingsMigrationState,
    TweakAssessment,
    TweakValues,
    UXFileInfo,
    UXFileInfoStub,
} from "@lib/common/types";

import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import type { ReplicatorInstance } from "@lib/replication/ReplicatorInstance";
import type { SimpleStore } from "octagonal-wheels/databases/SimpleStoreBase";
import type { Confirm } from "@lib/interfaces/Confirm";
import type { ReactiveSource } from "octagonal-wheels/dataobject/reactive";
import type { ReplicationStaticsSource } from "./ReplicationStaticsOwner.ts";
import type { BASE_IS_NEW, EVEN, TARGET_IS_NEW } from "@lib/common/models/shared.const.symbols";
import type { AsyncActivityOptions } from "@lib/interfaces/AsyncActivityRunner.ts";
import type {
    CouchDBConnectionOpenResult,
    OwnedCouchDBConnection,
    RemoteConnectionOpenOptions,
} from "./RemoteConnection.ts";
import type {
    ActiveReplicatorContext,
    ContinuousReplicationRequest,
    ReplicationAttemptFailure,
    ReplicationFailureRequest,
    ReplicatorProviderDefinitionMap,
    ReplicationOutcome,
    ReplicationReadinessRequirements,
    UnattendedOneShotRequest,
    UserInitiatedOneShotRequest,
} from "@lib/replication/ReplicatorProvider.ts";
import type { RemoteResourceKind, RemoteResourceMap } from "@lib/replication/RemoteResource.ts";
import type {
    CentralRemoteAdministrationRequest,
    CentralRemoteAdministrationResult,
} from "@lib/replication/CentralRemoteAdministration.ts";
import type { HandlerOutcome, MultipleHandlerFunction } from "@lib/services/lib/HandlerUtils.ts";
import type {
    FileReflectionResult,
    ReflectionOperationContext,
    ReflectionTarget,
} from "@lib/interfaces/FileHandler.ts";
import type { ContentReadResource } from "@lib/interfaces/DatabaseFileAccess.ts";
import type { VaultScanResult, VaultScanOptions } from "./VaultScanResult.ts";
import type { UICommandRegistry } from "@lib/uiCommands";

declare global {
    interface OPTIONAL_SYNC_FEATURES {
        DISABLE: "DISABLE";
    }
}

export interface ICommandCompat {
    id: string;
    name: string;
    icon?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- For interoperability with Obsidian's and cross-platform command system.
    callback?: () => any;
    checkCallback?: (checking: boolean) => boolean | void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- For interoperability with Obsidian's and cross-platform command system.
    editorCallback?: (editor: any, ctx: any) => any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- For interoperability with Obsidian's and cross-platform command system.
    editorCheckCallback?: (checking: any, editor: any, ctx: any) => boolean | void;
}

export interface IAPIService {
    getCustomFetchHandler(): FetchHttpHandler;
    addStatusBarItem(): HTMLElement | undefined;

    addLog(message: unknown, level: LOG_LEVEL, key?: string): void;

    isMobile(): boolean;

    showWindow(type: string): Promise<void>;
    showWindowOnRight?(type: string): Promise<void>;

    getAppID(): string;

    getSystemVaultName(): string;

    getPlatform(): string;

    getAppVersion(): string;

    getPluginVersion(): string;
    addCommand<TCommand extends ICommandCompat>(command: TCommand): TCommand;
    registerWindow<T>(type: string, factory: (leaf: T) => unknown): void;
    addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement;
    registerProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void;
    /** Registers synchronous cleanup at host terminal unload; callbacks are not awaited. */
    registerCleanup(callback: () => void): void;
    confirm: Confirm;
    responseCount: ReactiveSource<number>;
    requestCount: ReactiveSource<number>;
    isOnline: boolean;
    webCompatFetch(url: string | Request, opts?: RequestInit): Promise<Response>;
    nativeFetch(url: string | Request, opts?: RequestInit): Promise<Response>;
    setInterval(handler: () => void, timeout: number): number;
    clearInterval(timerId: number): void;
    getSystemConfigDir(): string;
}
export interface IPathService {
    id2path(id: DocumentID, entry?: EntryHasPath, stripPrefix?: boolean): FilePathWithPrefix;

    path2id(filename: FilePathWithPrefix | FilePath, prefix?: string): Promise<DocumentID>;
    path2idWithSettings(
        filename: FilePathWithPrefix | FilePath,
        setting: PathIDSettings,
        prefix?: string
    ): Promise<DocumentID>;
    getPath(entry: AnyEntry): FilePathWithPrefix;
    markChangesAreSame(
        old: UXFileInfo | AnyEntry | FilePathWithPrefix,
        newMtime: number,
        oldMtime: number
    ): boolean | undefined;
    unmarkChanges(file: AnyEntry | FilePathWithPrefix | UXFileInfoStub): void;
    compareFileFreshness(
        baseFile: UXFileInfoStub | AnyEntry | undefined,
        checkTarget: UXFileInfo | AnyEntry | undefined
    ): typeof BASE_IS_NEW | typeof TARGET_IS_NEW | typeof EVEN;
    isMarkedAsSameChanges(
        file: UXFileInfoStub | AnyEntry | FilePathWithPrefix,
        mtimes: number[]
    ): undefined | typeof EVEN;
}

export type PathIDSettings = Pick<
    RemoteDBSettings,
    | "encrypt"
    | "usePathObfuscation"
    | "passphrase"
    | "handleFilenameCaseSensitive"
    | "idDerivationVersion"
    | "idDerivationKey"
> &
    Partial<Pick<RemoteDBSettings, "pathNormalizationVersion">>;

/** The operation which requested physical initialisation. */
export type DatabaseInitialisationPurpose = "ordinary" | "reset-target";

/** Required host work on the selected Pouch after successful recreation. */
export type LocalDatabaseRecreatedCallback = (pouch: PouchDB.Database<EntryDoc>) => Promise<void>;
/**
 * Control what happens to waiting consumers during an explicit reset.
 */
export interface DatabaseResetOptions {
    /** Release consumers of the current selection even if the reset must wait for another open or reset. */
    cancelPendingUse?: boolean;
}
/**
 * Configure reopening the same database after a connection failure.
 */
export interface DatabaseRecoveryOptions {
    /** During startup, physical recovery can run without pausing application-level replication work. */
    prepareForRecovery?: boolean;
    /** Recheck this foreground attempt after waiting for the lifecycle lock or host preparation. */
    isCurrent?: () => boolean;
}

/**
 * Report whether a readiness check admitted and ran an operation.
 * @typeParam T - The return value of the admitted operation.
 * @remarks A ready result records admission. Check the captured selection again before publishing results after a wait.
 */
export type DatabaseUseResult<T> = { ready: true; value: T } | { ready: false };

/**
 * Reference to one logical database selection.
 * @remarks Recovery can replace its physical connection while this reference remains current. A consumer
 * holding connection-specific data also checks the physical owner before reusing that data.
 */
export interface DatabaseUse {
    /** Check whether this reference still represents the logical selection. This check performs no I/O. */
    isCurrent(): boolean;
    /**
     * Wait for readiness and start the callback as part of the final readiness check.
     * @typeParam T - The value produced by the operation.
     * @param operation - Work to start on the captured selection.
     * @returns The callback's value if admitted, or an unavailable result if the callback was skipped.
     * @throws The callback's error if admitted work rejects.
     * @remarks Close, replacement, or shutdown can retire the selection while work is already running.
     * The callback remains responsible for completing or cleaning up its admitted work.
     */
    runWhenReady<T>(operation: () => T | Promise<T>): Promise<DatabaseUseResult<T>>;
}

/**
 * Gate admission of consumer work on the selected database's readiness.
 * @remarks The database service retains ownership of the physical connection and its lifecycle lock.
 */
export interface DatabaseReadinessGate {
    /** Return the same reference while this logical selection remains current. */
    capture(): DatabaseUse;
    /**
     * Suspend admission and invalidate the in-flight foreground check.
     * @remarks Consumers already waiting continue to wait for a later check.
     */
    hold(): void;
    /**
     * Share the current foreground check or join an explicit lifecycle transition.
     * @param check - Inspect the connection. Call the supplied predicate after a wait to verify the check is current.
     * @returns Whether this attempt confirmed readiness. Another hold, invalidation, or failure resolves it to false.
     */
    resume(check: (isCurrent: () => boolean) => Promise<boolean>): Promise<boolean>;
    /** End consumer waits while leaving the physical database available for flushing. */
    stop(): void;
}

export interface IDatabaseService {
    localDatabase: LiveSyncLocalDB;
    /** Current physical owner, without constructing a database or throwing before open. */
    readonly localDatabaseDirect: LiveSyncLocalDB | null;
    /**
     * Control consumer admission independently of physical database readiness.
     */
    readonly readiness: DatabaseReadinessGate;
    createPouchDBInstance<T extends object>(
        name?: string,
        options?: PouchDB.Configuration.DatabaseConfiguration
    ): PouchDB.Database<T>;

    openDatabase(): Promise<boolean>;

    /**
     * Reopen the failed physical connection for the same logical selection.
     * @param database - The failed physical owner expected to remain current.
     * @param options - Host preparation and currency checks for this recovery.
     * @returns Whether recovery opened and initialised the replacement. An outdated request returns false.
     */
    reopenDatabase(database: LiveSyncLocalDB, options?: DatabaseRecoveryOptions): Promise<boolean>;
    canReadCurrentDatabaseInfo(): Promise<boolean>;
    /** Compare the saved identity with the open database without opening a connection. */
    compareSavedIdentity(): Promise<LocalDatabaseIdentityComparison>;
    closeDatabase(): Promise<void>;
    onLocalDatabaseError?(database: LiveSyncLocalDB, error: unknown): Promise<boolean>;

    /**
     * Reset the selected physical database under the lifecycle lock.
     * @param options - Whether to release current waiters even while the lock is held by another transition.
     * @returns True only after a successful reset. No selection, a replaced owner, or a refused reset returns false.
     * @throws Errors raised while resetting the selected database.
     */
    resetDatabase(options?: DatabaseResetOptions): Promise<boolean>;

    /**
     * Reset the database selected by the current Vault name and database suffix.
     * Do not call this method after changing adapters while the previous database is still open.
     * If the name and suffix are unchanged, the reset can destroy the database on the previous adapter.
     * Finish the switch first, for example by restarting the host after migration.
     */
    resetDatabaseForCurrentSettings(onRecreated?: LocalDatabaseRecreatedCallback): Promise<boolean>;

    onDatabaseReset: () => Promise<boolean>;

    onOpenDatabase: (vaultName: string) => Promise<boolean>;

    isDatabaseReady(): boolean;
}
export interface IDatabaseEventService {
    /** Host foreground gate, before pending file work and replication resume. */
    onBeforeDatabaseResume(): Promise<boolean>;
    /** Stop dispatch and settle accepted host work before a connection is replaced. */
    onBeforeDatabaseRecovery(): Promise<boolean>;
    /** Continue held host work after the connection and pending local edits are ready. */
    onAfterDatabaseRecovery(): Promise<boolean>;

    onUnloadDatabase(db: LiveSyncLocalDB): Promise<boolean>;

    onCloseDatabase(db: LiveSyncLocalDB): Promise<boolean>;

    onDatabaseInitialisation(db: LiveSyncLocalDB, purpose: DatabaseInitialisationPurpose): Promise<boolean>;

    onDatabaseInitialised(showNotice: boolean): Promise<boolean>;

    onDatabaseHasReady(): Promise<boolean>;

    onResetDatabase(db: LiveSyncLocalDB): Promise<boolean>;

    initialiseDatabase(
        showingNotice?: boolean,
        reopenDatabase?: boolean,
        ignoreSuspending?: boolean,
        continueOnFileFailure?: boolean,
        scanOptions?: VaultScanOptions
    ): Promise<VaultScanResult>;
}
export interface IKeyValueDBService {
    openSimpleStore<T>(kind: string): SimpleStore<T>;
    simpleStore: SimpleStore<unknown>;
}
/** Options for completing an admitted optional file event. */
export interface OptionalFileEventOptions {
    /** Resolves when a finite flush needs this event to finish without its debounce delay. */
    whenFlushRequested?: Promise<void>;
}

export interface IFileProcessingService {
    processFileEvent(item: FileEventItem): Promise<boolean>;

    /** Legacy notification contract; its boolean does not confirm persistence. */
    processOptionalFileEvent(path: FilePath): Promise<boolean>;

    /** Complete the actual optional file operation, or explain why it is not completed. */
    processOptionalFileEventWithResult?(
        path: FilePath,
        options?: OptionalFileEventOptions
    ): Promise<HandlerOutcome<void, string>>;

    commitPendingFileEvents(): Promise<boolean>;
    batched: ReactiveSource<number>;
    processing: ReactiveSource<number>;
    totalQueued: ReactiveSource<number>;
    /** Distinct paths awaiting file processing, including both sides of a rename. */
    pendingFiles: ReactiveSource<number>;
    totalStorageFileEventCount: number;
    onStorageFileEvent(): void;
}
export interface IReplicatorService {
    /**
     * Fence new work, drain admitted work, and close the active Replicator.
     *
     * Do not await this command from an admitted active-context callback: the
     * retirement command waits for that callback to settle.
     */
    onCloseActiveReplication(): Promise<boolean>;

    /**
     * Run host preparation after candidate initialisation and before active publication.
     *
     * This hook runs inside the ownership transition. A handler must not call or await
     * `acquireActiveReplicatorContext()` or `runWithActiveReplicatorContext()`, because
     * both wait for that same transition. Work which requires the new active context
     * belongs after publication.
     */
    onBeforeReplicatorPublication(): Promise<boolean>;

    getNewReplicator: ReplicatorFactoryHandler;

    /** Add the fixed provider definitions composed by the current host. */
    registerReplicatorProviderDefinitions(definitions: ReplicatorProviderDefinitionMap): void;

    /** Resolve one provider-owned finite resource without changing active publication. */
    createRemoteResource<TKind extends RemoteResourceKind>(
        kind: TKind,
        setting: RemoteDBSettings
    ): Promise<RemoteResourceMap[TKind] | undefined>;

    /** Apply and verify one typed provider-specific central-remote administration action. */
    runCentralRemoteAdministration(
        request: CentralRemoteAdministrationRequest
    ): Promise<CentralRemoteAdministrationResult>;

    /** Wait for queued ownership transitions, then return the published active context. */
    acquireActiveReplicatorContext(): Promise<ActiveReplicatorContext | undefined>;

    /**
     * Run one task against an exact active publication admitted before later transitions.
     *
     * Invocation is ordered with replacement and disposal. A later
     * transition fences new admission, requests transfer cancellation, waits for
     * admitted tasks, and only then closes the old Replicator. The
     * callback must not initiate or await settings realisation, database
     * replacement, Replicator retirement, or another operation which queues that
     * same lifecycle transition. Stage such recovery after this promise settles.
     * Terminal plug-in unload uses the same retirement drain before the local
     * database closes. Reversible host suspension only requests transfer
     * cancellation and retains the publication, so it is not a retirement fence.
     *
     * The callback is not invoked when no typed publication can be admitted.
     */
    runWithActiveReplicatorContext<TResult>(
        task: (context: ActiveReplicatorContext) => TResult | PromiseLike<TResult>
    ): Promise<TResult | undefined>;

    /**
     * Return the legacy unreserved view of the active Replicator.
     *
     * Missing active state retains its established diagnostic. New work must
     * acquire or admit an `ActiveReplicatorContext` instead.
     */
    getActiveReplicator(): ReplicatorInstance | undefined;
    /**
     * Return whether a compatibility active Replicator exists without
     * acquiring or returning it.
     *
     * This side-effect-free, non-owning predicate exists only for
     * compatibility-state classification. Work must acquire or admit an
     * `ActiveReplicatorContext` before using a Replicator.
     */
    hasActiveReplicator(): boolean;
    readonly replicationStatics: ReplicationStaticsSource;
    readonly outgoingStatus: ReactiveSource<OutgoingStatus>;
    readonly dispatchState: DispatchReplicationState;
    /** Number of finite remote operations currently in progress. */
    boundedRemoteActivityCount: ReactiveSource<number>;
    /** Number of finite replication operations which can still deliver database documents. */
    finiteReplicationActivityCount: ReactiveSource<number>;
    /** Runs a finite remote operation within the host activity policy. */
    runBoundedRemoteActivity<T>(task: () => T | PromiseLike<T>, options?: AsyncActivityOptions): Promise<T>;
    /** Runs finite replication which may place documents in the local database. */
    runFiniteReplicationActivity<T>(task: () => T | PromiseLike<T>, options?: AsyncActivityOptions): Promise<T>;
}

export type ReplicatorFactoryCallback = (
    settingOverride?: Partial<ObsidianLiveSyncSettings>
) => Promise<ReplicatorInstance | undefined | false>;
export type ReplicatorFactoryHandler = MultipleHandlerFunction<ReplicatorFactoryCallback>;
/** Host capability to retain failed reflections; absent when unsupported. */
export interface ReflectionRecoveryCapability {
    canRetainFailedReflection(): boolean;
    canRetryResource(resource: ContentReadResource): boolean;
}
export interface IReplicationService {
    processSynchroniseResult(
        doc: MetaEntry,
        operation?: ReflectionOperationContext
    ): Promise<FileReflectionResult | undefined>;

    processOptionalSynchroniseResult(doc: LoadedEntry): Promise<boolean>;
    processVirtualDocument(docs: PouchDB.Core.ExistingDocument<EntryDoc>): Promise<boolean>;
    onBeforeReplicate(showMessage: boolean): Promise<boolean>;
    /** Notify hosts after a successful finite pull or sync, including zero-change completions. */
    onFiniteReplicationCompleted(): Promise<boolean>;
    /** Notify the owning startup scan that a file's content could not be read. */
    onFileReflectionFailed(target: ReflectionTarget, error: unknown): Promise<boolean>;
    /** Prepare provider state which exists only for the central remote. */
    onPrepareCentralRemoteReplication(showMessage: boolean): Promise<boolean>;
    checkConnectionFailure(failure: ReplicationAttemptFailure): Promise<boolean | "CHECKAGAIN" | undefined>;

    /** Lightweight, idempotent policy checks which every replication entry point may invoke. */
    onCheckReplicationReady(showMessage: boolean): Promise<boolean>;
    /**
     * Evaluate ordered host and provider readiness without acquiring a Replicator.
     *
     * The provider requirements determine whether central-remote preparation
     * applies. A false result means no remote work has been admitted.
     */
    isReplicationReady(showMessage: boolean, readiness?: ReplicationReadinessRequirements): Promise<boolean>;
    /**
     * Run one user-initiated typed capability against an atomically acquired context.
     *
     * Readiness precedes finite activity, and failure recovery receives only
     * the interaction authority carried by the request.
     */
    replicateUserInitiated(request?: UserInitiatedOneShotRequest): Promise<ReplicationOutcome>;
    /**
     * Run one unattended typed capability without granting interaction authority.
     *
     * Readiness precedes finite activity, and failed outcomes reach unattended
     * recovery only after activity accounting has settled.
     */
    replicateUnattended(request: UnattendedOneShotRequest): Promise<ReplicationOutcome>;
    /** Serialise and rate-limit an unattended event-triggered finite capability. */
    replicateUnattendedByEvent(request: UnattendedOneShotRequest): Promise<ReplicationOutcome>;
    /**
     * Start a supported continuous capability after its provider-specific readiness.
     *
     * Applicability is checked before readiness. Continuous work is not wrapped
     * as finite activity and does not use the finite-operation recovery handler.
     */
    startContinuous(request: ContinuousReplicationRequest): Promise<ReplicationOutcome>;
    /**
     * Stop finite transfer work on the current typed active Replicator.
     *
     * This operator action bypasses readiness, finite activity accounting, and
     * failure-recovery handlers.
     */
    stopActiveTransfer(): Promise<ReplicationOutcome>;
    performReplication(showMessage?: boolean): Promise<boolean | void>;
    replicate(showMessage?: boolean): Promise<boolean | void>;
    replicateByEvent(showMessage?: boolean): Promise<boolean | void>;
    onReplicationFailed(request: ReplicationFailureRequest): Promise<boolean>;
    parseSynchroniseResult(docs: Array<PouchDB.Core.ExistingDocument<EntryDoc>>): Promise<boolean>;
    databaseQueueCount: ReactiveSource<number>;
    storageApplyingCount: ReactiveSource<number>;
    replicationResultCount: ReactiveSource<number>;

    replicateAllToRemote(showingNotice?: boolean): Promise<boolean>;

    replicateAllFromRemote(showingNotice?: boolean): Promise<boolean>;

    /** Retain failed reflections only when the host supports recovery; absent by default. */
    readonly reflectionRecovery?: ReflectionRecoveryCapability;
    /** Defer snapshot restoration until the requested database reset completes. */
    readonly defersSnapshotRestoration: boolean;

    markLocked(lockByClean?: boolean): Promise<void>;

    markUnlocked(): Promise<void>;

    markResolved(): Promise<void>;
}
export interface IRemoteService {
    /**
     * Opens an owned remote CouchDB connection.
     *
     * @remarks
     * The caller must transfer ownership or call `close()` on the returned
     * connection. Closing it aborts outstanding abort-capable requests before
     * closing the PouchDB handle. Host-native request adapters may not honour
     * `AbortSignal`; callers must not report those requests as cancelled without
     * a host guarantee.
     *
     * @returns An error description, or an owned remote connection. When
     * `skipInfo` is true, the `info` field retains its compatibility placeholder.
     *
     * @throws When PouchDB construction or local connection configuration fails
     * before a connection result can be produced.
     */
    connect(
        uri: string,
        auth: CouchDBCredentials,
        disableRequestURI: boolean,
        passphrase: string | false,
        useDynamicIterationCount: boolean,
        performSetup: boolean,
        skipInfo: boolean,
        compression: boolean,
        customHeaders: Record<string, string>,
        useRequestAPI: boolean,
        getPBKDF2Salt: () => Promise<Uint8Array<ArrayBuffer>>,
        options?: RemoteConnectionOpenOptions
    ): Promise<string | OwnedCouchDBConnection<EntryDoc>>;

    /** Open a remote connection with its original failure available to the caller. */
    openCouchDBConnection?(
        ...args: Parameters<IRemoteService["connect"]>
    ): Promise<CouchDBConnectionOpenResult<EntryDoc>>;

    /**
     * State if the last POST request failed due to payload size.
     */
    get hadLastPostFailedBySize(): boolean;
}
export interface IConflictService {
    readonly unresolvedConflictCount: ReactiveSource<number | undefined>;
    reportConflictStatus(path: FilePathWithPrefix, conflicted: boolean): void;
    scanConflictStatus(
        paths: AsyncIterable<FilePathWithPrefix>,
        signal: AbortSignal
    ): Promise<ReadonlySet<FilePathWithPrefix> | undefined>;
    resetConflictStatus(): void;
    getOptionalConflictCheckMethod(path: FilePathWithPrefix): Promise<boolean | undefined | "newer">;
    resolveByUserInteraction: (
        filename: FilePathWithPrefix,
        conflictCheckResult: diff_result
    ) => Promise<boolean | undefined>;

    queueCheckForIfOpen(path: FilePathWithPrefix): Promise<void>;

    queueCheckFor(path: FilePathWithPrefix): Promise<void>;

    ensureAllProcessed(): Promise<boolean>;

    resolveByDeletingRevision(
        path: FilePathWithPrefix,
        deleteRevision: string,
        title: string
    ): Promise<typeof MISSING_OR_ERROR | typeof AUTO_MERGED>;

    resolve(filename: FilePathWithPrefix): Promise<void>;

    resolveByNewest(filename: FilePathWithPrefix): Promise<boolean>;

    resolveAllConflictedFilesByNewerOnes(): Promise<void>;
    conflictProcessQueueCount: ReactiveSource<number>;
}
export interface IAppLifecycleService {
    onLayoutReady(): Promise<boolean>;
    onFirstInitialise(): Promise<boolean>;
    onReady(): Promise<boolean>;
    onWireUpEvents(): Promise<boolean>;
    onInitialise(): Promise<boolean>;
    onLoad(): Promise<boolean>;
    onSettingLoaded(): Promise<boolean>;
    onLoaded(): Promise<boolean>;
    onScanningStartupIssues(): Promise<boolean>;
    onAppUnload(): Promise<undefined[]>;
    onBeforeUnload(): Promise<boolean>;
    onUnload(): Promise<boolean>;
    onSuspending(): Promise<boolean>;
    onResuming(): Promise<boolean>;
    onResumed(): Promise<boolean>;
    getUnresolvedMessages: () => Promise<(string | Error)[][]>;

    performRestart(): void;

    askRestart(message?: string): void;

    scheduleRestart(): void;

    isSuspended(): boolean;

    /** Set the explicit pause and return its previous value, independent of configuration. */
    setSuspended(suspend: boolean): boolean;

    isReady(): boolean;

    markIsReady(): void;

    resetIsReady(): void;

    isReloadingScheduled(): boolean;
}
export interface ISettingService {
    onBeforeRealiseSetting(): Promise<boolean>;
    onSettingRealised(): Promise<boolean>;
    onRealiseSetting(): Promise<boolean>;
    suspendAllSync(): Promise<boolean>;
    suspendExtraSync(): Promise<boolean>;
    enableOptionalFeature(mode: keyof OPTIONAL_SYNC_FEATURES): Promise<boolean>;

    clearUsedPassphrase(): void;

    decryptSettings(settings: ObsidianLiveSyncSettings): Promise<ObsidianLiveSyncSettings>;

    adjustSettings(settings: ObsidianLiveSyncSettings): Promise<ObsidianLiveSyncSettings>;

    loadSettings(): Promise<void>;

    getSettingsMigrationState(): SettingsMigrationState | undefined;

    getDeviceAndVaultName(): string;

    setDeviceAndVaultName(name: string): void;

    saveDeviceAndVaultName(): Promise<void>;

    /** Exact-key host storage; values are local to this application instance. */
    readonly deviceValues: ValueStore & ValueDeleter;
    /** Storage scoped by the current Vault and database suffix. */
    readonly config: IConfigService;

    onBeforeSaveSettingData(
        nextSettings: ObsidianLiveSyncSettings,
        previousSettings: ObsidianLiveSyncSettings
    ): Promise<(Partial<ObsidianLiveSyncSettings> | void)[]>;

    saveSettingData(): Promise<void>;

    /**
     * Persist only the fields accepted during setup, without dispatching `onSettingSaved`.
     * On successful write, apply those fields to the current settings and retain unrelated edits.
     * Supply whole remote profile rows to add or replace by ID.
     * The host must retain the current database suffix and adapter for this operation.
     */
    saveAcceptedSetupSettings(accepted: Partial<ObsidianLiveSyncSettings>): Promise<void>;

    /** Save a new configuration wrapper and its device-local key, retaining the protected values. */
    changeConfigurationEncryption(store: ConfigPassphraseStore, passphrase?: string): Promise<void>;

    currentSettings(): ObsidianLiveSyncSettings;

    updateSettings(
        updateFn: (current: ObsidianLiveSyncSettings) => ObsidianLiveSyncSettings,
        saveImmediately?: boolean
    ): Promise<void>;
    applyExternalSettings(partial: Partial<ObsidianLiveSyncSettings>, saveImmediately?: boolean): Promise<void>;
    applyPartial(partial: Partial<ObsidianLiveSyncSettings>, saveImmediately?: boolean): Promise<void>;

    onSettingLoaded(settings: ObsidianLiveSyncSettings): Promise<boolean>;
    onSettingChanged(settings: ObsidianLiveSyncSettings): Promise<boolean>;
    onSettingSaved(settings: ObsidianLiveSyncSettings): Promise<boolean>;
}
export interface ITweakValueService {
    fetchRemotePreferred(trialSetting: RemoteDBSettings): Promise<RemotePreferredTweakResult>;

    checkAndAskResolvingMismatched(
        preferred: Partial<TweakValues>,
        assessment?: TweakAssessment
    ): Promise<[TweakValues | boolean, boolean]>;

    askResolvingMismatched(
        preferredSource: TweakValues,
        updatePreferredRemote?: (setting: ObsidianLiveSyncSettings) => Promise<boolean>,
        assessment?: TweakAssessment
    ): Promise<"OK" | "CHECKAGAIN" | "IGNORE">;

    checkAndAskUseRemoteConfiguration(
        settings: RemoteDBSettings
    ): Promise<{ result: false | TweakValues; requireFetch: boolean }>;

    askUseRemoteConfiguration(
        trialSetting: RemoteDBSettings,
        preferred: TweakValues
    ): Promise<{ result: false | TweakValues; requireFetch: boolean }>;
}
export interface IVaultService {
    vaultName(): string;

    getVaultName(): string;

    scanVault(
        showingNotice?: boolean,
        ignoreSuspending?: boolean,
        continueOnFileFailure?: boolean,
        scanOptions?: VaultScanOptions
    ): Promise<VaultScanResult>;

    isIgnoredByIgnoreFile(file: string | UXFileInfoStub): Promise<boolean>;

    isTargetFile(
        file: string | UXFileInfoStub,
        options?: {
            /** Inspect selection policy without treating a filename collision as an exclusion. */
            skipCaseCollisionCheck?: boolean;
            /** Host-admitted internal file event. Preserve vetoes while omitting ordinary-file eligibility. */
            internalFileEvent?: boolean;
        }
    ): Promise<boolean>;

    isTargetFileInExtra(file: string | UXFileInfoStub): Promise<boolean>;

    isFileSizeTooLarge(size: number): boolean;

    getActiveFilePath(): FilePath | undefined;

    isStorageInsensitive(): boolean;

    shouldCheckCaseInsensitively(): boolean;

    isValidPath(path: string): boolean;
}
export interface ITestService {
    test(): Promise<boolean>;
    testMultiDevice(): Promise<boolean>;

    addTestResult(name: string, key: string, result: boolean, summary?: string, message?: string): void;
}
export interface IUIService {
    readonly commands: UICommandRegistry;

    promptCopyToClipboard(title: string, value: string): Promise<boolean>;

    showMarkdownDialog<T extends string[]>(
        title: string,
        contentMD: string,
        buttons: T
    ): Promise<(typeof buttons)[number] | false>;

    get confirm(): Confirm;
}
/** Asynchronous device configuration selected by the host composition. */
export type IConfigService = ValueStore & ValueDeleter;

export interface IServiceHub {
    API: IAPIService;
    path: IPathService;
    database: IDatabaseService;
    databaseEvents: IDatabaseEventService;
    replicator: IReplicatorService;
    fileProcessing: IFileProcessingService;
    replication: IReplicationService;
    remote: IRemoteService;
    conflict: IConflictService;
    appLifecycle: IAppLifecycleService;
    setting: ISettingService;
    tweakValue: ITweakValueService;
    vault: IVaultService;
    test: ITestService;
    UI: IUIService;
    config: IConfigService;
    keyValueDB: IKeyValueDBService;
    control: IControlService;
}

export interface IControlService {
    applySettings(): Promise<void>;
    onLoad(): Promise<boolean>;
    onReady(): Promise<boolean>;
    onUnload(): Promise<void>;
    hasUnloaded(): boolean;
    activated: Promise<boolean>;
}
