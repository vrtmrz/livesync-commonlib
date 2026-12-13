import { withLock } from "octagonal-wheels/concurrency/lock";
import type {
    DatabaseRecoveryOptions,
    DatabaseResetOptions,
    DatabaseReadinessGate,
    IDatabaseService,
    LocalDatabaseRecreatedCallback,
    IPathService,
    IVaultService,
} from "./IService";
import { DatabaseUseNotifier } from "./DatabaseUseNotifier";
import { ServiceBase, type ServiceContext } from "./ServiceBase";
import { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import {
    classifySavedIdentity,
    compareLocalDatabaseIdentity,
    readPouchIdentity,
    type LocalDatabaseIdentityComparison,
} from "@lib/pouchdb/localDatabaseIdentity";
import { handlers } from "@lib/services/lib/HandlerUtils";
import { createInstanceLogFunction } from "@lib/services/lib/logUtils.ts";
import type PouchDB from "pouchdb-core";
import type { PouchDBConstructor } from "@lib/pouchdb/PouchDBConstructor.ts";
import { ExtraSuffixIndexedDB, SuffixDatabaseName } from "@lib/common/models/shared.const.ts";
import type { SettingService } from "./SettingService";
import type { APIService } from "./APIService";
import type { DatabaseEventService } from "./DatabaseEventService";
import type { ReplicatorService } from "./ReplicatorService";
import type { EntryDoc } from "@lib/common/types";
import type { ObsidianLiveSyncSettings } from "@lib/common/models/setting.type";
import { LOG_LEVEL_VERBOSE } from "@lib/common/logger";

type RecreatedDatabase = PouchDB.Database<EntryDoc>;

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
    databaseEvents: DatabaseEventService;
    replicator: ReplicatorService;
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

    private selectDatabase(): DatabaseSelection {
        const vaultName = this.services.vault.getVaultName();
        const resolved = this.modifyDatabaseOptions(
            this.services.setting.currentSettings(),
            vaultName + SuffixDatabaseName,
            {}
        );
        return { vaultName, ...resolved };
    }

    private isSelectedDatabase(selection: DatabaseSelection): boolean {
        const current = this.selectDatabase();
        return current.name === selection.name && current.options.adapter === selection.options.adapter;
    }

    /**
     * Open and initialise the settings-selected local database under the lifecycle lock.
     * @remarks An explicit open replacing a selection retires the previous consumer reference.
     */
    async openDatabase(): Promise<boolean> {
        return await this.runExplicitDatabaseTransition(() => this.openDatabaseUnlocked());
    }

    private async runExplicitDatabaseTransition<Result extends object | boolean>(
        operation: () => Promise<Result>
    ): Promise<Result> {
        if (this.databaseSelection || this.readinessNotifier.hasTransition || this.closingRequested) {
            this.readinessNotifier.invalidate();
        }
        const use = this.readiness.capture();
        return await this.readinessNotifier.trackTransition("explicit", () =>
            withLock(this.databaseLock, async () => {
                if (use.isCurrent()) {
                    this.closingRequested = false;
                }
                return await operation();
            })
        );
    }

    /**
     * Replace the failed physical owner while preserving the current logical selection.
     * @param database - The failed owner to replace if it is still current.
     * @param options - Host recovery hooks and the active foreground check.
     * @returns True once recovery has reopened and initialised the database. A stale request returns false.
     * @remarks Recheck ownership after the host's prepare hook, since a queued lifecycle request may have retired it.
     */
    async reopenDatabase(database: LiveSyncLocalDB, options: DatabaseRecoveryOptions = {}): Promise<boolean> {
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
                !(await this.services.databaseEvents.onBeforeDatabaseRecovery())
            ) {
                return false;
            }
            if (!isCurrent() || !this.isSelectedDatabase(selection)) {
                return false;
            }
            return await this.readinessNotifier.trackTransition("recovery", () => this.openDatabaseUnlocked(selection));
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

    /** Inspect the current owner for diagnostics. A closed database stays closed. */
    async compareSavedIdentity(): Promise<LocalDatabaseIdentityComparison> {
        const settings = this.services.setting.currentSettings();
        const saved = classifySavedIdentity(settings.localDatabaseIdentity);
        if (saved.state !== "present") return "Unavailable";
        const owner = this._localDatabase;
        if (!owner) return "Unavailable: closed";
        if (!this.isDatabaseReady()) return "Unavailable";
        const use = this.readiness.capture();
        try {
            const observed = await owner.readFromDatabase(readPouchIdentity);
            if (!observed || !use.isCurrent() || owner !== this._localDatabase || !this.isDatabaseReady())
                return "Unavailable";
            return compareLocalDatabaseIdentity(saved.encoded, observed);
        } catch {
            // Retirement can end the read while the Report is being collected.
            return "Unavailable";
        }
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

    private async openDatabaseUnlocked(selection = this.selectDatabase()): Promise<boolean> {
        return await this.withNewDatabaseOwner(selection, (database) => database.initializeDatabase());
    }

    private async withNewDatabaseOwner<Result extends object | boolean>(
        selection: DatabaseSelection,
        prepare: (database: LiveSyncLocalDB) => Promise<Result>
    ): Promise<Result> {
        if (this._localDatabase != null) {
            await this._localDatabase.close();
        }
        const { vaultName } = selection;
        this._log(this.context.translate("moduleLocalDatabase.logWaitingForReady"));
        const env = {
            services: {
                context: this.context,
                ...this.services,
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
            const result = await prepare(selectedDatabase);
            if (result === false && this._localDatabase === selectedDatabase) {
                this._localDatabase = null;
            }
            return result;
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
     * @returns False if no database was selected, the selection changed, or the reset was refused.
     * @throws Errors raised while resetting the selected database.
     */
    async resetDatabase(options?: DatabaseResetOptions): Promise<boolean> {
        return (await this.resetSelectedDatabase(this._localDatabase, options)) !== false;
    }

    private async resetSelectedDatabase(
        selected: LiveSyncLocalDB | null,
        options?: DatabaseResetOptions
    ): Promise<RecreatedDatabase | false> {
        const resetSelected = async (): Promise<RecreatedDatabase | false> => {
            if (!selected || this._localDatabase !== selected) {
                return false;
            }
            return this.resetDatabaseUnlocked(selected);
        };
        if (this.readinessNotifier.hasExplicitTransition) {
            if (options?.cancelPendingUse) {
                // Release waiters while the lock holder retains its owner and physical result.
                this.readinessNotifier.cancelPendingUse();
            }
            const use = this.readiness.capture();
            return await withLock(this.databaseLock, () => {
                if (this._localDatabase !== selected) {
                    return false;
                }
                if (!use.isCurrent()) {
                    return resetSelected();
                }
                this.readinessNotifier.invalidate();
                return this.readinessNotifier.trackTransition("explicit", resetSelected);
            });
        }
        this.readinessNotifier.invalidate();
        return await this.readinessNotifier.trackTransition("explicit", () =>
            withLock(this.databaseLock, resetSelected)
        );
    }

    private async resetDatabaseUnlocked(activeDatabase: LiveSyncLocalDB): Promise<RecreatedDatabase | false> {
        try {
            const recreated = await activeDatabase.recreateDatabase();
            if (!recreated || !(await this.onDatabaseReset())) {
                await this.discardFailedActiveDatabase(activeDatabase);
                return false;
            }
            return recreated;
        } catch (error) {
            await this.discardFailedActiveDatabase(activeDatabase);
            throw error;
        }
    }

    /**
     * Reset the database selected by the current settings.
     *
     * A `LiveSyncLocalDB` captures its name when constructed, so changing a
     * suffix does not retarget the active instance. This operation selects and
     * opens the settings-derived database before resetting it when necessary.
     * When the suffix changes, the formerly active physical database is closed but preserved.
     *
     * Do not change adapters and immediately reset. If the Vault name and suffix are unchanged,
     * the reset reuses the open database and can destroy data on the previous adapter.
     * @param onRecreated - Called with the recreated Pouch after releasing the lifecycle lock.
     * @returns True after reset and any supplied completion callback succeed.
     */
    async resetDatabaseForCurrentSettings(onRecreated?: LocalDatabaseRecreatedCallback): Promise<boolean> {
        const selection = this.selectDatabase();
        const selected = this._localDatabase;
        let recreated: RecreatedDatabase | false;
        if (selected?.dbname === selection.vaultName) {
            recreated = await this.resetSelectedDatabase(selected);
        } else {
            recreated = await this.runExplicitDatabaseTransition(async () => {
                if (!this.isSelectedDatabase(selection)) return false;
                return await this.withNewDatabaseOwner(selection, (database) => this.resetDatabaseUnlocked(database));
            });
        }
        if (recreated === false) {
            return false;
        }
        // Host completion may use the database service again. The physical transition has released its lock.
        await onRecreated?.(recreated);
        return true;
    }
}
