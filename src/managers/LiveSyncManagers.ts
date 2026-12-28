import { reactiveSource } from "octagonal-wheels/dataobject/reactive";
import type { LocalDatabaseReadScope } from "@lib/pouchdb/LocalDatabaseReadScope.ts";
import { LOG_LEVEL_VERBOSE, type EntryDoc } from "@lib/common/types";
import { ContentSplitter } from "@lib/ContentSplitter/ContentSplitters.ts";
import { ChangeManager } from "@lib/managers/ChangeManager.ts";
import { ChunkFetcher } from "@lib/managers/ChunkFetcher.ts";
import type { ChunkFetchSource } from "@lib/managers/chunkFetchSource.ts";
import { ChunkManager } from "@lib/managers/ChunkManager.ts";
import { ConflictManager } from "@lib/managers/ConflictManager.ts";
import { EntryManager } from "@lib/managers/EntryManager/EntryManager.ts";
import { HashManager } from "@lib/managers/HashManager/HashManager.ts";
import type {
    IAPIService,
    IDatabaseService,
    IPathService,
    IReplicatorService,
    ISettingService,
} from "@lib/services/base/IService.ts";
import { createInstanceLogFunction, type LogFunction } from "@lib/services/lib/logUtils.ts";

export interface LiveSyncManagersOptions<TSettingService extends ISettingService = ISettingService> {
    database: PouchDB.Database<EntryDoc>;
    readScope?: LocalDatabaseReadScope;
    databaseService: IDatabaseService;
    settingService: TSettingService;
    pathService: IPathService;
    replicatorService: IReplicatorService;
    APIService: IAPIService;
    chunkFetchSource?: ChunkFetchSource;
}
export class LiveSyncManagers {
    protected _pathService: IPathService;
    protected _replicatorService: IReplicatorService;
    protected _settingService: ISettingService;
    protected _APIService: IAPIService;

    hashManager: HashManager;
    chunkFetcher: ChunkFetcher;
    changeManager: ChangeManager<EntryDoc>;
    /** Undefined before any change, null if changes may have been missed. */
    readonly latestChangeSeq = reactiveSource<number | string | null | undefined>(undefined);
    // ChangeManager holds weak references. Keep this callback across manager rebuilds.
    private readonly observeChange = (change: PouchDB.Core.ChangesResponseChange<EntryDoc>) => {
        if (this.latestChangeSeq.value !== null) this.latestChangeSeq.value = change.seq;
    };
    chunkManager: ChunkManager;
    splitter: ContentSplitter;
    entryManager: EntryManager;
    conflictManager: ConflictManager;

    protected options: LiveSyncManagersOptions;
    protected log: LogFunction;
    constructor(options: LiveSyncManagersOptions) {
        this.options = options;
        this._APIService = options.APIService;
        this._pathService = options.pathService;
        this._replicatorService = options.replicatorService;
        this._settingService = options.settingService;
        this.log = createInstanceLogFunction("LiveSyncManagers", this._APIService);
        const { changeManager, hashManager, splitter, chunkManager, chunkFetcher, entryManager, conflictManager } =
            this.getManagerMembers();
        this.changeManager = changeManager;
        this.hashManager = hashManager;
        this.splitter = splitter;
        this.chunkManager = chunkManager;
        this.chunkFetcher = chunkFetcher;
        this.entryManager = entryManager;
        this.conflictManager = conflictManager;
    }

    async teardownManagers() {
        this.log("Teardown LiveSync Managers...", LOG_LEVEL_VERBOSE);
        this.clearHashCaches();
        if (this.changeManager) {
            this.changeManager.teardown();
            this.changeManager = undefined!;
        }
        if (this.chunkFetcher) {
            this.chunkFetcher.destroy();
            this.chunkFetcher = undefined!;
        }
        if (this.chunkManager) {
            this.chunkManager.destroy();
            this.chunkManager = undefined!;
        }
        this.log("Teardown LiveSync Managers... Done");
        return await Promise.resolve();
    }

    protected getManagerMembers() {
        this.log("Creating LiveSync Managers...");
        const database = this.options.database;
        const readScope = this.options.readScope;

        const changeManager = new ChangeManager<EntryDoc>({
            database,
            onFeedError: () => {
                this.latestChangeSeq.value = null;
            },
        });

        changeManager.addCallback(this.observeChange);

        const hashManager = new HashManager({
            settingService: this.options.settingService,
        });

        const splitter = new ContentSplitter({
            settingService: this.options.settingService,
        });

        const chunkManager = new ChunkManager({
            log: createInstanceLogFunction("ChunkManager", this._APIService),
            changeManager: changeManager,
            database,
            readScope,
            settingService: this.options.settingService,
            finiteReplicationActivity: this.options.replicatorService.finiteReplicationActivityCount,
        });
        const chunkFetcher = new ChunkFetcher({
            log: createInstanceLogFunction("ChunkFetcher", this._APIService),
            chunkManager: chunkManager,
            source: this.options.chunkFetchSource,
            replicatorService: this.options.replicatorService,
            settingService: this.options.settingService,
        });
        const owner = this;
        const entryManager = new EntryManager({
            log: createInstanceLogFunction("EntryManager", this._APIService),
            database,
            readScope,
            // Settings can replace the hash manager while this EntryManager remains active.
            get hashManager() {
                return owner.hashManager;
            },
            chunkManager: chunkManager,
            splitter: splitter,
            pathService: this._pathService,
            settingService: this.options.settingService,
        });
        const conflictManager = new ConflictManager({
            entryManager: entryManager,
            database,
            pathService: this._pathService,
            settingService: this.options.settingService,
        });
        this.log("LiveSync Managers have been created");
        return {
            changeManager,
            hashManager,
            splitter,
            chunkManager,
            chunkFetcher,
            entryManager,
            conflictManager,
        };
    }
    async initialise() {
        this.log("Initialising LiveSync Managers...", LOG_LEVEL_VERBOSE);
        await this.splitter.initialise({
            settingService: this.options.settingService,
        });
        await this.hashManager.initialise();
        this.log("LiveSync Manager has been initialised");
    }
    async reinitialise() {
        await this.teardownManagers();

        const { changeManager, hashManager, splitter, chunkManager, chunkFetcher, entryManager, conflictManager } =
            this.getManagerMembers();
        this.changeManager = changeManager;
        this.hashManager = hashManager;
        this.splitter = splitter;
        this.chunkManager = chunkManager;
        this.chunkFetcher = chunkFetcher;
        this.entryManager = entryManager;
        this.conflictManager = conflictManager;
        await this.initialise();
    }

    private clearHashCaches() {
        const entryHashManager = this.entryManager?.hashManager;
        this.hashManager.clearCaches();
        if (entryHashManager !== this.hashManager) entryHashManager?.clearCaches();
    }

    clearCaches() {
        this.chunkManager?.clearCaches();
        this.clearHashCaches();
    }

    async prepareHashFunction() {
        // A reverse lookup by text can otherwise reuse an ID from the previous algorithm.
        this.clearCaches();
        this.hashManager = new HashManager({
            settingService: this.options.settingService,
        });
        await this.hashManager.initialise();
    }
}
