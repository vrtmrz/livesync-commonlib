import { withLock } from "octagonal-wheels/concurrency/lock";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import type {
    DatabaseRecoveryOptions,
    DatabaseResetOptions,
    IDatabaseService,
    IPathService,
    IVaultService,
    openDatabaseParameters,
} from "./IService";
import { ServiceBase, type ServiceContext } from "./ServiceBase";
import { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import { handlers } from "@lib/services/lib/HandlerUtils";
import { createInstanceLogFunction } from "@lib/services/lib/logUtils.ts";
import type PouchDB from "pouchdb-core";
import type { PouchDBConstructor } from "@lib/pouchdb/PouchDBConstructor.ts";
import { ExtraSuffixIndexedDB, SuffixDatabaseName } from "@lib/common/models/shared.const.ts";
import type { SettingService } from "./SettingService";
import type { APIService } from "./APIService";
import type { ObsidianLiveSyncSettings } from "@lib/common/models/setting.type";
import { LOG_LEVEL_VERBOSE } from "@lib/common/logger";

type DatabaseSelection = {
    vaultName: string;
    name: string;
    options: PouchDB.Configuration.DatabaseConfiguration;
};

type ReadinessResult = ReturnType<typeof promiseWithResolvers<boolean>>;
type DatabaseUseHold = {
    waiting: ReadinessResult;
    check?: ReadinessResult;
};
type DatabaseTransition = {
    kind: "open" | "reset" | "recovery";
    result: ReadinessResult;
};

const databaseAvailable = Promise.resolve(true);
const databaseUnavailable = Promise.resolve(false);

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
    private useGeneration = 0;
    private hidden = false;
    private useStopped = false;
    private useFailed = false;
    private useHold: DatabaseUseHold | undefined;
    private databaseTransition: DatabaseTransition | undefined;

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

    get databaseUseGeneration(): number {
        return this.useGeneration;
    }

    get readyForUse(): Promise<boolean> {
        if (this.useStopped || this.closingRequested) {
            return databaseUnavailable;
        }
        return (
            this.useHold?.waiting.promise ??
            this.databaseTransition?.result.promise ??
            (this.isDatabaseReady() && !this.useFailed ? databaseAvailable : databaseUnavailable)
        );
    }

    holdForUse(): void {
        this.hidden = true;
        if (this.useStopped || this.closingRequested) {
            return;
        }
        const hold = (this.useHold ??= { waiting: promiseWithResolvers<boolean>() });
        // The foreground caller loses permission immediately. Consumers keep waiting for the next check.
        hold.check?.resolve(false);
        hold.check = undefined;
    }

    resumeForUse(check: (isCurrent: () => boolean) => Promise<boolean>): Promise<boolean> {
        this.hidden = false;
        if (this.useStopped || this.closingRequested) {
            return databaseUnavailable;
        }
        const hold = (this.useHold ??= { waiting: promiseWithResolvers<boolean>() });
        if (hold.check) {
            return hold.check.promise;
        }
        const attempt = (hold.check = promiseWithResolvers<boolean>());
        const isCurrent = () => this.useHold === hold && hold.check === attempt;
        void this.checkReadinessForUse(check, isCurrent);
        return attempt.promise;
    }

    private async checkReadinessForUse(
        check: (isCurrent: () => boolean) => Promise<boolean>,
        isCurrent: () => boolean
    ): Promise<void> {
        let ready = false;
        try {
            const transition = this.databaseTransition;
            const accepted =
                transition && transition.kind !== "recovery" ? await transition.result.promise : await check(isCurrent);
            const selection = this.databaseSelection;
            ready = accepted && this.isDatabaseReady() && (!selection || this.isSelectedDatabase(selection));
        } catch (error) {
            this._log(error, LOG_LEVEL_VERBOSE);
        }
        if (isCurrent()) {
            this.useFailed = !ready;
            this.finishUseHold(ready);
        }
    }

    stopForUse(): void {
        this.useStopped = true;
        this.invalidateDatabaseUse();
    }

    private finishUseHold(ready: boolean): void {
        const hold = this.useHold;
        this.useHold = undefined;
        hold?.check?.resolve(ready);
        hold?.waiting.resolve(ready);
    }

    private invalidateDatabaseUse(): void {
        this.useGeneration++;
        this.finishUseHold(false);
        this.databaseTransition?.result.resolve(false);
        this.databaseTransition = undefined;
    }

    private trackDatabaseTransition(
        kind: DatabaseTransition["kind"],
        operation: () => Promise<boolean>
    ): Promise<boolean> {
        const transition = { kind, result: promiseWithResolvers<boolean>() };
        this.databaseTransition = transition;
        if (kind !== "recovery" && this.hidden && !this.useStopped) {
            this.useHold ??= { waiting: promiseWithResolvers<boolean>() };
        }
        const finish = (accepted: boolean) => {
            if (this.databaseTransition !== transition) {
                return;
            }
            this.databaseTransition = undefined;
            const ready = accepted && this.isDatabaseReady();
            this.useFailed = !ready;
            transition.result.resolve(ready);
            if (!ready && kind !== "recovery") {
                this.finishUseHold(false);
            }
        };
        return operation().then(
            (accepted) => {
                finish(accepted);
                return accepted;
            },
            (error: unknown) => {
                finish(false);
                throw error;
            }
        );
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

    async openDatabase(params: openDatabaseParameters): Promise<boolean> {
        if (this.databaseSelection || this.databaseTransition || this.closingRequested) {
            this.invalidateDatabaseUse();
        }
        const generation = this.useGeneration;
        return await this.trackDatabaseTransition("open", () =>
            withLock(this.databaseLock, async () => {
                if (this.useGeneration === generation) {
                    this.closingRequested = false;
                }
                return await this.openDatabaseUnlocked(params);
            })
        );
    }

    /** Replace only the failed lifetime; a queued duplicate cannot close its replacement. */
    async reopenDatabase(
        database: LiveSyncLocalDB,
        params: openDatabaseParameters,
        options: DatabaseRecoveryOptions = {}
    ): Promise<boolean> {
        const generation = this.useGeneration;
        const isCurrent = () =>
            !this.closingRequested &&
            !this.useStopped &&
            this.useGeneration === generation &&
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
            return await this.trackDatabaseTransition("recovery", () => this.openDatabaseUnlocked(params, selection));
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
        this.invalidateDatabaseUse();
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

    async resetDatabase(options?: DatabaseResetOptions): Promise<boolean> {
        const selected = this._localDatabase;
        const resetSelected = () =>
            this._localDatabase === selected ? this.resetDatabaseUnlocked() : Promise.resolve(false);
        const transition = this.databaseTransition;
        if (transition && transition.kind !== "recovery") {
            if (options?.cancelPendingUse) {
                // Retire consumers immediately. The operation holding the lock keeps its owner and physical result.
                this.finishUseHold(false);
                transition.result.resolve(false);
                if (this.hidden) {
                    this.holdForUse();
                }
            }
            const generation = this.useGeneration;
            return await withLock(this.databaseLock, () => {
                if (this._localDatabase !== selected) {
                    return false;
                }
                if (this.useGeneration !== generation) {
                    return this.resetDatabaseUnlocked();
                }
                this.invalidateDatabaseUse();
                return this.trackDatabaseTransition("reset", resetSelected);
            });
        }
        this.invalidateDatabaseUse();
        return await this.trackDatabaseTransition("reset", () => withLock(this.databaseLock, resetSelected));
    }

    private async resetDatabaseUnlocked(): Promise<boolean> {
        if (!this._localDatabase) {
            return Promise.resolve(true);
        }
        const activeDatabase = this._localDatabase;
        try {
            if (!(await activeDatabase.resetDatabase())) {
                await this.discardFailedActiveDatabase(activeDatabase);
                return false;
            }
            if (!(await this.onDatabaseReset())) {
                await this.discardFailedActiveDatabase(activeDatabase);
                return false;
            }
            return true;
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
     * The formerly active physical database is closed but not destroyed.
     */
    async resetDatabaseForCurrentSettings(params: openDatabaseParameters): Promise<boolean> {
        const selectedDatabaseName = this.services.vault.getVaultName();
        if (this._localDatabase?.dbname !== selectedDatabaseName) {
            if (!(await this.openDatabase(params))) {
                return false;
            }
            if (this._localDatabase?.dbname !== selectedDatabaseName) {
                return false;
            }
        }
        return await this.resetDatabase();
    }
}
