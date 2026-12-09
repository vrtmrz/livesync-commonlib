import { DatabaseResetVetoError } from "@lib/common/LSError.ts";
import {
    type EntryDoc,
    type EntryLeaf,
    type Credential,
    VERSIONING_DOCID,
    type RemoteDBSettings,
    type DocumentID,
    type FilePathWithPrefix,
    type FilePath,
    type DatabaseEntry,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type LoadedEntry,
    type MetaEntry,
    type SavingEntry,
    type diff_result_leaf,
    SuffixDatabaseName,
} from "@lib/common/types.ts";
import { isErrorOfMissingDoc, isTombstoneRevision } from "@lib/common/utils.doc.ts";
import { withExclusivePhysicalDatabaseWrite, withPhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";

import { EVENT_CHUNK_FETCHED } from "@lib/managers/ChunkFetcher.ts";
import type { LiveSyncEventHub } from "@lib/hub/hub.ts";
import { FallbackWeakRef } from "octagonal-wheels/common/polyfill";
import { LocalDatabaseReadScope } from "./LocalDatabaseReadScope.ts";
import { LiveSyncManagers } from "@lib/managers/LiveSyncManagers.ts";
import type { ChunkFetchSource } from "@lib/managers/chunkFetchSource.ts";
import type { AutoMergeResult } from "@lib/managers/ConflictManager.ts";
import type { IServiceHub } from "@lib/services/base/IService.ts";
import type { ServiceContext } from "@lib/services/base/ServiceBase.ts";
import { createInstanceLogFunction, type LogFunction } from "@lib/services/lib/logUtils.ts";

const DEFAULT_LOCAL_REVS_LIMIT = 100;
const COORDINATED_GC_LOCAL_REVS_LIMIT = 1000;

// PouchDB prunes revision trees on writes even with auto_compaction disabled.
// Match CouchDB's default of 1,000 for Coordinated GC to preserve merge ancestors
// and unsent parent revisions through repeated offline edits.
function resolveLocalDatabaseRevsLimit(settings: Pick<RemoteDBSettings, "useCoordinatedGC"> | undefined): number {
    return settings?.useCoordinatedGC === true ? COORDINATED_GC_LOCAL_REVS_LIMIT : DEFAULT_LOCAL_REVS_LIMIT;
}

export const REMOTE_CHUNK_FETCHED = "remote-chunk-fetched";
export type REMOTE_CHUNK_FETCHED = typeof REMOTE_CHUNK_FETCHED;
declare global {
    interface LSEvents {
        [REMOTE_CHUNK_FETCHED]: EntryLeaf;
    }
}

export type ChunkRetrievalResultSuccess = { _id: DocumentID; data: string; type: "leaf" };
export type ChunkRetrievalResultError = { _id: DocumentID; error: string };
export type ChunkRetrievalResult = ChunkRetrievalResultSuccess | ChunkRetrievalResultError;
export interface LiveSyncLocalDBEnv {
    // $$id2path(id: DocumentID, entry: EntryHasPath, stripPrefix?: boolean): FilePathWithPrefix;
    // $$path2id(filename: FilePathWithPrefix | FilePath, prefix?: string): Promise<DocumentID>;
    // $$createPouchDBInstance<T extends object>(
    //     name?: string,
    //     options?: PouchDB.Configuration.DatabaseConfiguration
    // ): PouchDB.Database<T>;

    // $allOnDBUnload(db: LiveSyncLocalDB): void;
    // $allOnDBClose(db: LiveSyncLocalDB): void;
    // $everyOnInitializeDatabase(db: LiveSyncLocalDB): Promise<boolean>;
    // $everyOnResetDatabase(db: LiveSyncLocalDB): Promise<boolean>;
    // $$getReplicator: () => LiveSyncAbstractReplicator;
    // getSettings(): RemoteDBSettings;
    // managers: LiveSyncManagers;
    services: Pick<IServiceHub, "API" | "database" | "databaseEvents" | "replicator" | "setting" | "path"> & {
        context: ServiceContext;
    };
}

export function getNoFromRev(rev: string) {
    if (!rev) return 0;
    return parseInt(rev.split("-")[0]);
}

export type GeneratedChunk = {
    isNew: boolean;
    id: DocumentID;
    piece: string;
};

/** Optional host IO bound afresh to each prepared database instance. */
export interface LiveSyncLocalDBRuntimeOptions {
    /** Physical database selection captured by the owning service before asynchronous retirement. */
    createPouchDBInstance?: LiveSyncLocalDBEnv["services"]["database"]["createPouchDBInstance"];
    createChunkFetchSource?: (database: PouchDB.Database<EntryDoc>) => ChunkFetchSource;
}

export class LiveSyncLocalDB {
    auth: Credential;
    dbname: string;
    settings!: RemoteDBSettings;
    /**
     * The raw PouchDB handle for replication, changes feeds, and maintenance.
     *
     * Direct reads bypass this owner's caller-wait retirement. Use
     * {@link readDBEntry} for file contents, {@link getRaw} or {@link allDocsRaw}
     * for raw documents, and {@link readFromDatabase} for other read-only Pouch
     * operations. These entry points end caller waits when the owner retires;
     * they do not cancel native I/O or automatically retry a failed operation.
     *
     * Direct writes also bypass this owner's physical database lock. Use
     * {@link putRaw}, {@link removeRaw}, or {@link bulkDocsRaw} for standalone
     * writes, {@link withDatabaseWrite} for a workflow, or a
     * `createWriteGuardedDatabase` wrapper when lending this handle to another
     * component. Integrations still own the lifetime of that borrowed handle.
     */
    localDatabase!: PouchDB.Database<EntryDoc>;
    _log: LogFunction;

    private readScope = new LocalDatabaseReadScope();
    private closeController = new AbortController();

    /** Signals that explicit close has begun for the current physical handle, before any reservation drains. */
    get closeSignal(): AbortSignal {
        return this.closeController.signal;
    }

    private _managers?: LiveSyncManagers;
    get managers() {
        if (!this._managers) {
            throw new Error("Managers are not ready yet.");
        }
        return this._managers;
    }

    isReady = false;

    needScanning = false;

    env: LiveSyncLocalDBEnv;

    clearCaches() {
        this._managers?.clearCaches();
    }

    async _prepareHashFunctions() {
        await this._managers?.prepareHashFunction();
    }

    refreshSettings() {
        const settings = this.env.services.setting.currentSettings();
        this.settings = settings;
        void this._prepareHashFunctions();
    }

    offRemoteChunkFetchedHandler?: ReturnType<LiveSyncEventHub["onEvent"]>;
    private databaseCloseCleanup?: {
        database: PouchDB.Database<EntryDoc>;
        promise: Promise<void>;
    };
    /** Share owner retirement across every close path for one physical database lifetime. */
    private activeReplicationClose?: Promise<boolean>;
    private databaseUnloadNotification?: Promise<void>;
    constructor(
        dbname: string,
        env: LiveSyncLocalDBEnv,
        private readonly runtimeOptions: LiveSyncLocalDBRuntimeOptions = {}
    ) {
        this.auth = {
            username: "",
            password: "",
        };
        this.dbname = dbname;
        this.env = env;
        this._log = createInstanceLogFunction("LiveSyncLocalDB", this.env.services.API);
        this.refreshSettings();
    }

    /** Notify dependent services at most once for each physical database lifecycle. */
    private notifyDatabaseUnload(): Promise<void> {
        if (!this.databaseUnloadNotification) {
            // Publish the shared Promise before invoking hooks, which may re-enter close.
            // This microtask prevents duplicate notification; it does not drain work.
            this.databaseUnloadNotification = Promise.resolve().then(async () => {
                await this.env.services.databaseEvents.onUnloadDatabase(this);
            });
        }
        return this.databaseUnloadNotification;
    }

    onunload() {
        void this.notifyDatabaseUnload();
    }

    /** End caller read waits before lifecycle hooks drain their owners; native IO is not cancelled. */
    stopReads(): void {
        this.readScope.close();
    }

    /**
     * Run a read on the captured Pouch and end its caller wait when this owner retires.
     *
     * Use {@link getRaw} or {@link allDocsRaw} for document reads with known IDs.
     * This callback also supports other read-only operations, including inspection
     * of unvalidated stored IDs. It can continue after the caller wait rejects,
     * so it must not perform writes or change application state after a read.
     * No connection-health conclusion, recovery request, or retry is implied.
     */
    readFromDatabase<T>(operation: (database: PouchDB.Database<EntryDoc>) => Promise<T>): Promise<T> {
        const database = this.localDatabase;
        return this.readScope.run(() => operation(database));
    }

    /** Signal retirement, drain admitted replication work, and close the physical handle. */
    async close() {
        this._log("Database closed (by close)");
        this.isReady = false;
        this.closeController.abort();
        this.stopReads();
        this.offRemoteChunkFetchedHandler?.();
        this.offRemoteChunkFetchedHandler = undefined;
        await this.closeActiveReplication();
        if (this.localDatabase != null) {
            const database = this.localDatabase;
            await this.env.services.databaseEvents.onCloseDatabase(this);
            await database.close();
            if (this.databaseCloseCleanup?.database === database) {
                await this.databaseCloseCleanup.promise;
            }
            if (this.localDatabase === database) {
                this.localDatabase = null!;
            }
        }
        this._managers = undefined;
        await this.notifyDatabaseUnload();
    }

    private async closeActiveReplication(): Promise<boolean> {
        if (this.activeReplicationClose) {
            return await this.activeReplicationClose;
        }
        const closeOperation = this.env.services.replicator.onCloseActiveReplication();
        this.activeReplicationClose = closeOperation;
        try {
            return await closeOperation;
        } catch (error) {
            if (this.activeReplicationClose === closeOperation) {
                this.activeReplicationClose = undefined;
            }
            throw error;
        }
    }

    private async teardownDatabaseDependencies(managers: LiveSyncManagers): Promise<void> {
        try {
            await this.closeActiveReplication();
        } catch (error) {
            this._log("Failed to close replication while tearing down the local database.", LOG_LEVEL_VERBOSE);
            this._log(error, LOG_LEVEL_VERBOSE);
        }
        try {
            await managers.teardownManagers();
        } catch (error) {
            this._log("Failed to tear down managers while closing the local database.", LOG_LEVEL_VERBOSE);
            this._log(error, LOG_LEVEL_VERBOSE);
        }
    }

    private async rollbackFailedInitialisation(
        database: PouchDB.Database<EntryDoc>,
        managers: LiveSyncManagers
    ): Promise<void> {
        this.isReady = false;
        if (this.localDatabase === database) this.stopReads();
        this.offRemoteChunkFetchedHandler?.();
        this.offRemoteChunkFetchedHandler = undefined;
        const closeCleanup = this.databaseCloseCleanup?.database === database ? this.databaseCloseCleanup : undefined;
        if (closeCleanup) {
            await closeCleanup.promise;
        } else {
            database.removeAllListeners();
            await this.teardownDatabaseDependencies(managers);
            try {
                await database.close();
            } catch (error) {
                this._log("Failed to close the database after its initialisation was rejected.", LOG_LEVEL_VERBOSE);
                this._log(error, LOG_LEVEL_VERBOSE);
            }
        }
        if (this.localDatabase === database) {
            this.localDatabase = null!;
        }
        if (this._managers === managers) {
            this._managers = undefined;
        }
        try {
            await this.notifyDatabaseUnload();
        } catch (error) {
            this._log("A database unload handler failed after initialisation was rejected.", LOG_LEVEL_VERBOSE);
            this._log(error, LOG_LEVEL_VERBOSE);
        }
    }

    onNewLeaf(chunk: EntryLeaf) {
        this.managers.chunkManager?.emitEvent(EVENT_CHUNK_FETCHED, chunk);
    }

    async initializeDatabase(): Promise<boolean> {
        await this._prepareHashFunctions();
        if (this.localDatabase != null) {
            this.stopReads();
            this.localDatabase.removeAllListeners();
            await this.localDatabase.close();
        }
        this.localDatabase = null!;
        this.readScope = new LocalDatabaseReadScope();
        this.closeController = new AbortController();

        this.localDatabase = (
            this.runtimeOptions.createPouchDBInstance ??
            this.env.services.database.createPouchDBInstance.bind(this.env.services.database)
        )<EntryDoc>(this.dbname + SuffixDatabaseName, {
            auto_compaction: false,
            revs_limit: resolveLocalDatabaseRevsLimit(this.env.services.setting.currentSettings()),
            deterministic_revs: true,
        });
        this.activeReplicationClose = undefined;
        this.databaseUnloadNotification = undefined;
        const openedDatabase = this.localDatabase;
        const readScope = this.readScope;
        this.databaseCloseCleanup = undefined;

        const manager = new LiveSyncManagers({
            database: openedDatabase,
            readScope,
            chunkFetchSource: this.runtimeOptions?.createChunkFetchSource?.(this.localDatabase),
            APIService: this.env.services.API,
            pathService: this.env.services.path,
            replicatorService: this.env.services.replicator,
            settingService: this.env.services.setting,
            databaseService: this.env.services.database,
        });

        this._managers = manager;
        try {
            const initialisationAccepted = await this.env.services.databaseEvents.onDatabaseInitialisation(this);
            if (!initialisationAccepted) {
                await this.rollbackFailedInitialisation(openedDatabase, manager);
                this._log("Database initialisation was rejected by a required module.", LOG_LEVEL_NOTICE);
                return false;
            }
            manager.changeManager.restartWatch();
            this._log("Opening Database...");
            this._log("Database info", LOG_LEVEL_VERBOSE);
            this._log(JSON.stringify(await openedDatabase.info(), null, 2), LOG_LEVEL_VERBOSE);
            await manager.initialise();
            openedDatabase.on("closed", () => {
                readScope.close();
                this._log("Database closed.");
                this.isReady = false;
                openedDatabase.removeAllListeners();
                if (this.databaseCloseCleanup?.database !== openedDatabase) {
                    this.databaseCloseCleanup = {
                        database: openedDatabase,
                        promise: this.teardownDatabaseDependencies(manager),
                    };
                }
            });
            const _instance = new FallbackWeakRef(this);
            const unload = this.env.services.context.events.onEvent(REMOTE_CHUNK_FETCHED, (chunk: EntryLeaf) => {
                if (_instance.deref() == null) {
                    unload();
                }
                _instance.deref()?.onNewLeaf(chunk);
            });
            this.offRemoteChunkFetchedHandler = unload;
            this.isReady = true;
            const readyAccepted = await this.env.services.databaseEvents.onDatabaseHasReady();
            if (!readyAccepted || this.localDatabase !== openedDatabase || !this.isReady) {
                await this.rollbackFailedInitialisation(openedDatabase, manager);
                this._log(
                    "Some module has prevented the database from being ready. The database is initialised but not ready for use.",
                    LOG_LEVEL_NOTICE
                );
                return false;
            }
            this._log("Database is now ready.");
            return true;
        } catch (error) {
            await this.rollbackFailedInitialisation(openedDatabase, manager);
            throw error;
        }
    }

    /**
     * Retrieve all used and existing chunks in the database.
     * @param includeDeleted  include deleted chunks in the result.
     * @returns {used: Set<string>, existing: Map<string, EntryLeaf>} used: Set of chunk ids that are used in the database. existing: Map of chunk id and EntryLeaf that are existing in the database.
     */
    async allChunks(includeDeleted = false): Promise<{
        used: Set<string>;
        existing: Map<string, EntryLeaf>;
    }> {
        const used = new Set<string>();
        const existing = new Map<string, EntryLeaf>();
        let since = 0 as string | number;
        do {
            const changes = await this.localDatabase.changes({
                since: since,
                limit: 100,
                include_docs: true,
                conflicts: true,
                style: includeDeleted ? "all_docs" : "main_only",
            });
            if (changes.results.length == 0) {
                break;
            }
            for (const change of changes.results) {
                // console.log(`${change.seq}: ${change.id} ${change.deleted ? "deleted" : ""}`);
                const doc = change.doc as EntryDoc | EntryLeaf;
                if (doc.type == "leaf") {
                    if (isTombstoneRevision(doc) && !includeDeleted) {
                        continue;
                    }
                    existing.set(doc._id, doc);
                }
                if ("children" in doc) {
                    if (change.deleted) {
                        if (!doc._conflicts || doc._conflicts.length == 0) {
                            continue;
                        }
                    }
                    doc.children.forEach((e: string) => used.add(e));
                    if (doc._conflicts) {
                        const revs = await this.localDatabase.get(doc._id, { revs: true, revs_info: true });
                        const mineRevInfo = revs._revs_info || [];
                        // Collect all revs that should be kept.
                        // (All revs that are conflicted and its history before the maximum not conflicted rev).
                        const keepRevs = new Set<string>();
                        for (const conflict of doc._conflicts) {
                            const conflictedRevs = await this.localDatabase.get(doc._id, {
                                rev: conflict,
                                revs: true,
                                revs_info: true,
                            });
                            const conflictedRevInfo = conflictedRevs._revs_info || [];
                            const diffRevs = mineRevInfo.filter(
                                (e) => !conflictedRevInfo.some((f) => f.rev == e.rev && f.status == e.status)
                            );
                            const diffRevs2 = conflictedRevInfo.filter(
                                (e) => !mineRevInfo.some((f) => f.rev == e.rev && f.status == e.status)
                            );
                            const diffRevs3 = diffRevs.concat(diffRevs2);
                            const sameRevs = mineRevInfo
                                .filter((e) => conflictedRevInfo.some((f) => f.rev == e.rev && f.status == e.status))
                                .filter((e) => e.status == "available")
                                .sort((a, b) => getNoFromRev(b.rev) - getNoFromRev(a.rev));
                            const sameRevsTop = sameRevs.length > 0 ? [sameRevs[0].rev] : [];
                            const keepRevList = [
                                ...diffRevs3.filter((e) => e.status == "available").map((e) => e.rev),
                                ...sameRevsTop,
                            ];
                            keepRevList.forEach((e) => keepRevs.add(e));
                        }
                        const detail = await this.localDatabase.bulkGet<EntryDoc>({
                            docs: [...keepRevs.values()].map((e) => ({ id: doc._id, rev: e })),
                        });
                        for (const e of detail.results) {
                            if ("docs" in e) {
                                const docs = e.docs;
                                for (const doc of docs) {
                                    if ("ok" in doc) {
                                        if ("children" in doc.ok) {
                                            doc.ok.children.forEach((e: string) => used.add(e));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            since = changes.results[changes.results.length - 1].seq;
        } while (true);
        return { used, existing };
    }

    /**
     * Hold shared access while writing through this physical database.
     * Direct writes to `localDatabase` outside a write turn bypass this lock.
     * Use the supplied handle within the callback, or wrap a borrowed database
     * in `createWriteGuardedDatabase` at the integration boundary. Reacquiring
     * the lock inside this callback can deadlock an exclusive request.
     * @param work - Writes using the handle admitted to this shared turn.
     * @returns The callback's result.
     */
    withDatabaseWrite<T>(work: (database: PouchDB.Database<EntryDoc>) => Promise<T>): Promise<T> {
        const database = this.localDatabase;
        return withPhysicalDatabaseWrite(database, () => work(database));
    }

    /**
     * Drain ordinary writes before changing the physical database or its lifecycle state.
     * Direct writes to `localDatabase` outside a write turn bypass this lock.
     * Normal writers use {@link withDatabaseWrite} or a
     * `createWriteGuardedDatabase` wrapper. Use the supplied handle directly in
     * this callback because another lock request would wait for this turn.
     * @param work - The transition using exclusive access to database writes.
     * @returns The callback's result.
     */
    withExclusiveDatabaseWrite<T>(work: (database: PouchDB.Database<EntryDoc>) => Promise<T>): Promise<T> {
        const database = this.localDatabase;
        return withExclusivePhysicalDatabaseWrite(database, () => work(database));
    }

    /**
     * Store a raw document outside the shared write lock.
     * The Security Seed uses its own lock and an encryption transform may need it
     * while holding physical database access. Taking that lock again would deadlock.
     */
    putRawUnguarded<T extends object>(doc: T, options?: PouchDB.Core.PutOptions): Promise<PouchDB.Core.Response> {
        const database: PouchDB.Database = this.localDatabase;
        return database.put(doc, options ?? {});
    }

    /** Run the reset policies while the selected physical database is still open. */
    async runBeforeResetDatabase(database = this.localDatabase): Promise<void> {
        if ((await this.env.services.databaseEvents.onBeforeResetDatabase({ database, owner: this })) === false) {
            throw new DatabaseResetVetoError();
        }
    }

    private async teardownAndDestroyDatabase(database: PouchDB.Database<EntryDoc>): Promise<boolean> {
        if (!(await this.env.services.databaseEvents.onResetDatabase(this))) {
            this._log("Database reset has been prevented or failed on some modules.", LOG_LEVEL_NOTICE);
            return false;
        }
        await this.managers.teardownManagers();
        this._log("Database closed for reset Database.");
        await database.destroy();
        return true;
    }

    /**
     * Check reset policies before destroying and reinitialising the selected physical database.
     * @param preflightComplete - The lifecycle owner already ran the initial reset hooks.
     */
    async resetDatabase({ preflightComplete = false }: { preflightComplete?: boolean } = {}) {
        if (!preflightComplete) {
            await this.runBeforeResetDatabase();
        }
        const wasReady = this.isReady;
        // Active replication can need a write turn while it drains, so stop it before taking the exclusive lock.
        this.isReady = false;
        await this.closeActiveReplication();
        let teardownStarted = false;
        try {
            const destroyed = await this.withExclusiveDatabaseWrite(async (database) => {
                await this.runBeforeResetDatabase(database);
                teardownStarted = true;
                return await this.teardownAndDestroyDatabase(database);
            });
            if (!destroyed) {
                this.activeReplicationClose = undefined;
                return false;
            }
        } catch (error) {
            if (!teardownStarted && DatabaseResetVetoError.is(error)) {
                // The veto precedes teardown and destruction, so readiness and replication can resume on the same database.
                this.activeReplicationClose = undefined;
                this.isReady = wasReady;
                if (wasReady && !(await this.env.services.databaseEvents.onDatabaseHasReady())) {
                    this.isReady = false;
                    this._log("Could not restore replication after the local database reset was refused.", LOG_LEVEL_NOTICE);
                }
            }
            throw error;
        }
        //@ts-ignore
        this.localDatabase = null;
        if (!(await this.initializeDatabase())) {
            this._log("Local Database could not be reinitialised after reset.", LOG_LEVEL_NOTICE);
            return false;
        }
        this._log("Local Database Reset", LOG_LEVEL_NOTICE);
        return true;
    }

    async *findEntries(
        startKey: string,
        endKey: string,
        opt:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
    ) {
        const pageLimit = 100;
        let nextKey = startKey;
        if (endKey == "") endKey = "\u{10ffff}";
        let req = this.allDocsRaw({ limit: pageLimit, startkey: nextKey, endkey: endKey, include_docs: true, ...opt });
        do {
            const docs = await req;
            if (docs.rows.length === 0) {
                break;
            }
            nextKey = `${docs.rows[docs.rows.length - 1].id}`;
            req = this.allDocsRaw({
                limit: pageLimit,
                skip: 1,
                startkey: nextKey,
                endkey: endKey,
                include_docs: true,
                ...opt,
            });
            for (const row of docs.rows) {
                const doc = row.doc;
                //@ts-ignore: non null by include_docs
                if (!("type" in doc)) {
                    continue;
                }
                if (doc.type == "newnote" || doc.type == "plain") {
                    yield doc;
                }
            }
        } while (nextKey != "");
    }
    async *findAllDocs(
        opt?:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
    ) {
        const targets = [
            () => this.findEntries("", "_", opt ?? {}),
            () => this.findEntries("_\u{10ffff}", "h:", opt ?? {}),
            () => this.findEntries(`h:\u{10ffff}`, "", opt ?? {}),
        ];
        for (const targetFun of targets) {
            yield* targetFun();
        }
    }
    async *findEntryNames(
        startKey: string,
        endKey: string,
        opt:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
    ) {
        const pageLimit = 100;
        let nextKey = startKey;
        if (endKey == "") endKey = "\u{10ffff}";
        let req = this.allDocsRaw({ limit: pageLimit, startkey: nextKey, endkey: endKey, ...opt });
        do {
            const docs = await req;
            if (docs.rows.length == 0) {
                nextKey = "";
                break;
            }
            nextKey = `${docs.rows[docs.rows.length - 1].key}`;
            req = this.allDocsRaw({ limit: pageLimit, skip: 1, startkey: nextKey, endkey: endKey, ...opt });
            for (const row of docs.rows) {
                yield row.id;
            }
        } while (nextKey != "");
    }
    async *findAllDocNames(
        opt?:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
    ) {
        const targets = [
            () => this.findEntryNames("", "_", opt ?? {}),
            () => this.findEntryNames("_\u{10ffff}", "h:", opt ?? {}),
            () => this.findEntryNames(`h:\u{10ffff}`, "i:", opt ?? {}),
            () => this.findEntryNames(`i:\u{10ffff}`, "ix:", opt ?? {}),
            () => this.findEntryNames(`ix:\u{10ffff}`, "ps:", opt ?? {}),
            () => this.findEntryNames(`ps:\u{10ffff}`, "", opt ?? {}),
        ];
        for (const targetFun of targets) {
            const target = targetFun();
            for await (const f of target) {
                if (f.startsWith("_")) continue;
                if (f == VERSIONING_DOCID) continue;
                yield f;
            }
        }
    }
    async *findAllNormalDocs(
        opt?:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
    ) {
        const targets = [
            () => this.findEntries("", "_", opt ?? {}),
            () => this.findEntries("_\u{10ffff}", "h:", opt ?? {}),
            () => this.findEntries(`h:\u{10ffff}`, "i:", opt ?? {}),
            () => this.findEntries(`i:\u{10ffff}`, "ix:", opt ?? {}),
            () => this.findEntries(`ix:\u{10ffff}`, "ps:", opt ?? {}),
            () => this.findEntries(`ps:\u{10ffff}`, "", opt ?? {}),
        ];
        for (const targetFun of targets) {
            const target = targetFun();
            for await (const f of target) {
                if (f._id.startsWith("_")) continue;
                if (f.type != "newnote" && f.type != "plain") continue;
                yield f;
            }
        }
    }

    /** Mark a selected revision deleted under the database's shared write lock. */
    async removeRevision(docId: DocumentID, revision: string): Promise<boolean> {
        try {
            return await this.withDatabaseWrite(async (database) => {
                const doc = await database.get(docId, { rev: revision });
                doc._deleted = true;
                await database.put(doc);
                return true;
            });
        } catch (ex) {
            if (isErrorOfMissingDoc(ex)) {
                this._log(`Remove revision: Missing target revision, ${docId}-${revision}`, LOG_LEVEL_VERBOSE);
            }
        }
        return false;
    }

    /** Read a raw document by its known ID, with caller-wait retirement owned by this database. */
    getRaw<T extends EntryDoc>(
        docId: DocumentID,
        options?: PouchDB.Core.GetOptions
    ): Promise<T & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta> {
        return this.readFromDatabase((database) => database.get<T>(docId, options || {}));
    }

    /** Remove a raw revision within the physical database's shared write turn. */
    removeRaw(docId: DocumentID, revision: string, options?: PouchDB.Core.Options): Promise<PouchDB.Core.Response> {
        return this.withDatabaseWrite((database) => database.remove(docId, revision, options || {}));
    }

    putRaw<T extends EntryDoc>(doc: T, options?: PouchDB.Core.PutOptions): Promise<PouchDB.Core.Response> {
        return this.withDatabaseWrite((database) => database.put(doc, options || {}));
    }

    /** Read a raw document listing with caller-wait retirement owned by this database. */
    allDocsRaw<T extends EntryDoc | DatabaseEntry>(
        options?:
            | PouchDB.Core.AllDocsWithKeyOptions
            | PouchDB.Core.AllDocsWithKeysOptions
            | PouchDB.Core.AllDocsWithinRangeOptions
            | PouchDB.Core.AllDocsOptions
    ): Promise<PouchDB.Core.AllDocsResponse<T>> {
        return this.readFromDatabase((database) => database.allDocs<T>(options));
    }

    /** Submit a bulk write to the active PouchDB under its shared write lock. */
    bulkDocsRaw<T extends EntryDoc>(
        docs: Array<PouchDB.Core.PutDocument<T>>,
        options?: PouchDB.Core.BulkDocsOptions
    ): Promise<Array<PouchDB.Core.Response | PouchDB.Core.Error>> {
        return this.withDatabaseWrite((database) => database.bulkDocs(docs, options || {}));
    }

    // For compatibility
    isTargetFile(filenameSrc: string, internalFileEvent = false) {
        return this.managers.entryManager.isTargetFile(filenameSrc, internalFileEvent);
    }
    async getDBEntryMeta(
        path: FilePathWithPrefix | FilePath,
        opt?: PouchDB.Core.GetOptions,
        includeDeleted = false
    ): Promise<false | LoadedEntry> {
        return await this.managers.entryManager.getDBEntryMeta(path, opt, includeDeleted);
    }

    async getDBEntry(
        path: FilePathWithPrefix | FilePath,
        opt?: PouchDB.Core.GetOptions,
        dump = false,
        waitForReady = true,
        includeDeleted = false,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        try {
            return await this.readDBEntry(path, opt, dump, waitForReady, includeDeleted, localOnly);
        } catch (error) {
            this._log(error, LOG_LEVEL_VERBOSE);
            return false;
        }
    }
    async readDBEntry(
        path: FilePathWithPrefix | FilePath,
        opt?: PouchDB.Core.GetOptions,
        dump = false,
        waitForReady = true,
        includeDeleted = false,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        return await this.managers.entryManager.getDBEntry(path, opt, dump, waitForReady, includeDeleted, localOnly);
    }
    async getDBEntryFromMeta(
        meta: LoadedEntry | MetaEntry,
        dump = false,
        waitForReady = true,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        try {
            return await this.readDBEntryFromMeta(meta, dump, waitForReady, localOnly);
        } catch (error) {
            this._log(error, LOG_LEVEL_VERBOSE);
            return false;
        }
    }
    async readDBEntryFromMeta(
        meta: LoadedEntry | MetaEntry,
        dump = false,
        waitForReady = true,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        return await this.managers.entryManager.getDBEntryFromMeta(meta, dump, waitForReady, localOnly);
    }
    async deleteDBEntry(path: FilePathWithPrefix | FilePath, opt?: PouchDB.Core.GetOptions): Promise<boolean> {
        return await this.managers.entryManager.deleteDBEntry(path, opt);
    }
    async storeDeletionAtRevision(path: FilePathWithPrefix | FilePath, baseRevision: string) {
        return await this.managers.entryManager.storeDeletionAtRevision(path, baseRevision);
    }
    async putDBEntry(note: SavingEntry, onlyChunks?: boolean, conflictBaseRev?: string) {
        return await this.managers.entryManager.putDBEntry(note, onlyChunks, conflictBaseRev);
    }
    async putDBEntryWithLiveBaseRevision(note: SavingEntry, baseRevision: string, onlyChunks?: boolean) {
        return await this.managers.entryManager.putDBEntryWithLiveBaseRevision(note, baseRevision, onlyChunks);
    }
    /** Preserve existing branches and delegate a fresh root write to the entry manager. */
    async putDBEntryAsIndependentRoot(note: SavingEntry) {
        return await this.managers.entryManager.putDBEntryAsIndependentRoot(note);
    }

    async getConflictedDoc(path: FilePathWithPrefix, rev: string): Promise<false | diff_result_leaf> {
        return await this.managers.conflictManager.getConflictedDoc(path, rev);
    }
    async tryAutoMerge(path: FilePathWithPrefix, enableMarkdownAutoMerge: boolean): AutoMergeResult {
        return await this.managers.conflictManager.tryAutoMerge(path, enableMarkdownAutoMerge);
    }
}
