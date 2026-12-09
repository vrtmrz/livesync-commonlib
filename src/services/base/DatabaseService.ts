import { DatabaseResetVetoError } from "@lib/common/LSError.ts";
import { withLock } from "octagonal-wheels/concurrency/lock";
import type {
    DatabaseRecoveryOptions,
    DatabaseResetOptions,
    DatabaseReadinessGate,
    IDatabaseService,
    IPathService,
    IVaultService,
    openDatabaseParameters,
} from "./IService";
import { DatabaseUseNotifier } from "./DatabaseUseNotifier";
import { ServiceBase, type ServiceContext } from "./ServiceBase";
import { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import { handlers } from "@lib/services/lib/HandlerUtils";
import { createInstanceLogFunction } from "@lib/services/lib/logUtils.ts";
import type PouchDB from "pouchdb-core";
import type { PouchDBConstructor } from "@lib/pouchdb/PouchDBConstructor.ts";
import { ExtraSuffixIndexedDB, SuffixDatabaseName } from "@lib/common/models/shared.const.ts";
import type { SettingService } from "./SettingService";
import type { APIService } from "./APIService";
import type { EntryDoc } from "@lib/common/types.ts";
import type { ObsidianLiveSyncSettings } from "@lib/common/models/setting.type";
import { LOG_LEVEL_VERBOSE } from "@lib/common/logger";

type DatabaseSelection = {
    vaultName: string;
    name: string;
    options: PouchDB.Configuration.DatabaseConfiguration;
};

export type DatabaseServiceDependencies = {
    /** PouchDB with the adapters required by the host runtime already registered. */
    pouchDB: PouchDBConstructor;
    path: IPathService;
    vault: IVaultService;
    setting: SettingService;
    API: APIService;
};
/**
 * The DatabaseService provides methods for managing the local database.
 * Please note that each event of database lifecycle is handled in DatabaseEventService.
 */
export abstract class DatabaseService<T extends ServiceContext = ServiceContext>
    extends ServiceBase<T>
    implements IDatabaseService
{
    _log = createInstanceLogFunction("InjectableDatabaseService");

    constructor(context: T, dependencies: DatabaseServiceDependencies) {
        super(context);
        this.services = dependencies;
    }

    protected _localDatabase: LiveSyncLocalDB | null = null;
    private readonly databaseLock = Symbol("local-database-lifecycle");
    private closingRequested = false;
    private databaseSelection: DatabaseSelection | undefined;
    private readonly readinessNotifier = new DatabaseUseNotifier({
        isClosing: () => this.closingRequested,
        isReady: () => this.isDatabaseReady(),
        isSelectionCurrent: () => !this.databaseSelection || this.isSelectedDatabase(this.databaseSelection),
        reportCheckError: (error) => this._log(error, LOG_LEVEL_VERBOSE),
    });
    /**
     * Expose consumer readiness while keeping physical lifecycle operations in this service.
     */
    readonly readiness: DatabaseReadinessGate = this.readinessNotifier;

    /** Observes a failed local operation; handlers must not retry that operation. */
    readonly onLocalDatabaseError = handlers<IDatabaseService>().allSettled("onLocalDatabaseError");

    protected services: DatabaseServiceDependencies;

    // Additional process when opening database, such as initialising managers or local database instance.
    onOpenDatabase = handlers<IDatabaseService>().bailFirstFailure("onOpenDatabase");

    /** Called after the active database has been reset and successfully reinitialised. */
    onDatabaseReset = handlers<IDatabaseService>().bailFirstFailure("onDatabaseReset");

    get localDatabase() {
        if (!this._localDatabase) {
            throw new Error("Local database is not ready yet.");
        }
        return this._localDatabase;
    }
    get localDatabaseDirect() {
        return this._localDatabase;
    }

    protected modifyDatabaseOptions(
        settings: ObsidianLiveSyncSettings,
        name: string,
        options: PouchDB.Configuration.DatabaseConfiguration
    ): {
        name: string;
        options: PouchDB.Configuration.DatabaseConfiguration;
    } {
        const optionPass = { ...options };
        if (settings.useIndexedDBAdapter) {
            optionPass.adapter = "indexeddb";
            //@ts-ignore :missing def
            optionPass.purged_infos_limit = 1;
            return {
                name: name + ExtraSuffixIndexedDB,
                options: optionPass,
            };
        }
        return {
            name: name,
            options: optionPass,
        };
    }

    createPouchDBInstance<T extends object>(
        name?: string,
        options?: PouchDB.Configuration.DatabaseConfiguration
    ): PouchDB.Database<T> {
        const settings = this.services.setting.currentSettings();
        const optionPass = this.modifyDatabaseOptions(settings, name ?? "", options ?? {});
        return new this.services.pouchDB(optionPass.name, optionPass.options);
    }

    private selectDatabase(vaultName = this.services.vault.getVaultName()): DatabaseSelection {
        const resolved = this.modifyDatabaseOptions(
            this.services.setting.currentSettings(),
            vaultName + SuffixDatabaseName,
            {}
        );
        return { vaultName, ...resolved };
    }

    private isSelectedDatabase(selection: DatabaseSelection, current = this.selectDatabase()): boolean {
        return current.name === selection.name && current.options.adapter === selection.options.adapter;
    }

    /** Return the open physical database for the requested name and adapter. */
    getActiveDatabaseForSelection(vaultName?: string): PouchDB.Database<EntryDoc> | undefined {
        if (
            this.isDatabaseReady() &&
            this.databaseSelection &&
            this.isSelectedDatabase(this.databaseSelection, this.selectDatabase(vaultName))
        ) {
            return this._localDatabase?.localDatabase;
        }
    }

    /** Run the reset hooks on the already open owner of the requested selection. */
    async runBeforeResetActiveDatabase(vaultName?: string): Promise<PouchDB.Database<EntryDoc>> {
        return await withLock(this.databaseLock, async () => {
            const owner = this._localDatabase;
            const database = this.getActiveDatabaseForSelection(vaultName);
            if (!owner || !database) {
                throw new Error("Please open the selected local database normally and retry Fetch.");
            }
            await owner.runBeforeResetDatabase(database);
            if (this.getActiveDatabaseForSelection(vaultName) !== database) {
                throw new Error("The selected local database changed. Please reopen it and retry Fetch.");
            }
            return database;
        });
    }

    /**
     * Open and initialise the settings-selected local database under the lifecycle lock.
     * @remarks An explicit open replacing a selection retires the previous consumer reference.
     */
    async openDatabase(params: openDatabaseParameters): Promise<boolean> {
        if (this.databaseSelection || this.readinessNotifier.hasTransition || this.closingRequested) {
            this.readinessNotifier.invalidate();
        }
        const use = this.readiness.capture();
        return await this.readinessNotifier.trackTransition("explicit", () =>
            withLock(this.databaseLock, async () => {
                if (use.isCurrent()) {
                    this.closingRequested = false;
                }
                return await this.openDatabaseUnlocked(params);
            })
        );
    }

    /**
     * Replace the failed physical owner while preserving the current logical selection.
     * @param database - The failed owner to replace if it is still current.
     * @param params - Services used to initialise the replacement owner.
     * @param options - Host recovery hooks and the active foreground check.
     * @returns True once recovery has reopened and initialised the database. A stale request returns false.
     * @remarks Recheck ownership after the host's prepare hook, since a queued lifecycle request may have retired it.
     */
    async reopenDatabase(
        database: LiveSyncLocalDB,
        params: openDatabaseParameters,
        options: DatabaseRecoveryOptions = {}
    ): Promise<boolean> {
        const use = this.readiness.capture();
        const isCurrent = () =>
            !this.closingRequested &&
            !this.readinessNotifier.isStopped &&
            use.isCurrent() &&
            this._localDatabase === database &&
            options.isCurrent?.() !== false;
        return await withLock(this.databaseLock, async () => {
            if (!isCurrent()) {
                return false;
            }
            const selection = this.databaseSelection;
            if (!selection || !this.isSelectedDatabase(selection)) {
                return false;
            }
            database.isReady = false;
            database.stopReads();
            if (
                options.prepareForRecovery !== false &&
                params.databaseEvents?.onBeforeDatabaseRecovery &&
                !(await params.databaseEvents.onBeforeDatabaseRecovery())
            ) {
                return false;
            }
            if (!isCurrent() || !this.isSelectedDatabase(selection)) {
                return false;
            }
            return await this.readinessNotifier.trackTransition("recovery", () =>
                this.openDatabaseUnlocked(params, selection)
            );
        });
    }

    /** Check only an initialised, currently owned Pouch. This does not construct a Pouch instance. */
    async canReadCurrentDatabaseInfo(): Promise<boolean> {
        const database = this._localDatabase;
        if (this.closingRequested || !database?.isReady || !database.localDatabase) {
            return false;
        }
        await database.readFromDatabase((pouch) => pouch.info());
        return !this.closingRequested && this._localDatabase === database && database.isReady;
    }

    /** Closing participates in the same owner lock as opening and recovery. */
    async closeDatabase(): Promise<void> {
        this.closingRequested = true;
        this.readinessNotifier.invalidate();
        await withLock(this.databaseLock, async () => {
            const database = this._localDatabase;
            if (database) {
                database.onunload();
                await database.close();
                if (this._localDatabase === database) {
                    this._localDatabase = null;
                }
            }
        });
    }

    private async openDatabaseUnlocked(
        params: openDatabaseParameters,
        selection = this.selectDatabase()
    ): Promise<boolean> {
        if (this._localDatabase != null) {
            await this._localDatabase.close();
        }
        const { vaultName } = selection;
        this._log(this.context.translate("moduleLocalDatabase.logWaitingForReady"));
        const env = {
            services: {
                context: this.context,
                ...this.services,
                ...params,
                database: this,
            },
        };
        const selectedDatabase = new LiveSyncLocalDB(vaultName, env, {
            createPouchDBInstance: <T extends object>(
                _name?: string,
                options?: PouchDB.Configuration.DatabaseConfiguration
            ) => new this.services.pouchDB<T>(selection.name, { ...options, ...selection.options }),
        });
        this.databaseSelection = selection;
        this._localDatabase = selectedDatabase;
        try {
            await this.onOpenDatabase(vaultName);
            const initialised = await selectedDatabase.initializeDatabase();
            if (!initialised && this._localDatabase === selectedDatabase) {
                this._localDatabase = null;
            }
            return initialised;
        } catch (error) {
            if (this._localDatabase === selectedDatabase) {
                this._localDatabase = null;
            }
            throw error;
        }
    }

    isDatabaseReady(): boolean {
        return !this.closingRequested && this._localDatabase != null && this._localDatabase.isReady;
    }

    private async discardFailedActiveDatabase(database: LiveSyncLocalDB): Promise<void> {
        if (this._localDatabase === database) {
            this._localDatabase = null;
        }
        try {
            await database.close();
        } catch (error) {
            this._log("Failed to close the active database after a rejected lifecycle transition.", LOG_LEVEL_VERBOSE);
            this._log(error, LOG_LEVEL_VERBOSE);
        }
    }

    /**
     * Reset only the physical owner selected when reset was requested.
     * @param options - Whether to release current waiters while another operation still holds the lifecycle lock.
     * @returns False if another operation replaced the selected owner before reset could start.
     */
    async resetDatabase(options?: DatabaseResetOptions): Promise<boolean> {
        return await this.resetSelectedDatabase(options);
    }

    private async resetSelectedDatabase(
        options?: DatabaseResetOptions,
        isExpectedSelection = () => true
    ): Promise<boolean> {
        const selected = this._localDatabase;
        if (this.readinessNotifier.hasExplicitTransition && options?.cancelPendingUse) {
            // Release waiters while the lock holder retains its owner and physical result.
            this.readinessNotifier.cancelPendingUse();
        }
        return await withLock(this.databaseLock, async () => {
            if (this._localDatabase !== selected || !isExpectedSelection()) {
                return false;
            }
            await selected?.runBeforeResetDatabase();
            if (!isExpectedSelection()) {
                return false;
            }
            if (this.readinessNotifier.hasExplicitTransition) {
                // An open publishes its transition before acquiring the lock and owns the consumer wait.
                return this.resetDatabaseUnlocked();
            }
            this.readinessNotifier.invalidate();
            let veto: unknown;
            const reset = await this.readinessNotifier.trackTransition("explicit", async () => {
                try {
                    return await this.resetDatabaseUnlocked();
                } catch (error) {
                    if (!DatabaseResetVetoError.is(error)) {
                        throw error;
                    }
                    // Waiters need the restored readiness, while the caller needs the original refusal.
                    veto = error;
                    return this.isDatabaseReady();
                }
            });
            if (veto !== undefined) {
                throw veto;
            }
            return reset;
        });
    }

    private async resetDatabaseUnlocked(): Promise<boolean> {
        if (!this._localDatabase) {
            return Promise.resolve(true);
        }
        const activeDatabase = this._localDatabase;
        try {
            if (!(await activeDatabase.resetDatabase({ preflightComplete: true }))) {
                await this.discardFailedActiveDatabase(activeDatabase);
                return false;
            }
            if (!(await this.onDatabaseReset())) {
                await this.discardFailedActiveDatabase(activeDatabase);
                return false;
            }
            return true;
        } catch (error) {
            if (!(DatabaseResetVetoError.is(error))) {
                await this.discardFailedActiveDatabase(activeDatabase);
            }
            throw error;
        }
    }

    /**
     * Reset the database selected by the current settings.
     *
     * A `LiveSyncLocalDB` captures its name when constructed, so changing a
     * suffix does not retarget the active instance. This operation selects and
     * opens the settings-derived database before resetting it when necessary.
     * The formerly active physical database is closed but not destroyed.
     * @param params - Services needed if the settings-selected database must be opened.
     * @param preflightDatabase - If provided, reset only this already inspected physical database.
     */
    async resetDatabaseForCurrentSettings(
        params: openDatabaseParameters,
        preflightDatabase?: PouchDB.Database<EntryDoc>
    ): Promise<boolean> {
        if (preflightDatabase) {
            return await this.resetSelectedDatabase(
                undefined,
                () => this.getActiveDatabaseForSelection() === preflightDatabase
            );
        }
        const selected = this.selectDatabase();
        const hasSelectedOwner = () =>
            this._localDatabase !== null &&
            this.databaseSelection !== undefined &&
            this.isSelectedDatabase(this.databaseSelection, selected);
        if (!hasSelectedOwner()) {
            if (!(await this.openDatabase(params)) || !hasSelectedOwner() || !this.isSelectedDatabase(selected)) {
                return false;
            }
        }
        return await this.resetDatabase();
    }
}
