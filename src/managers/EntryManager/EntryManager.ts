import { DatabaseTargetChangedError } from "@lib/common/LSError.ts";
import type { LocalDatabaseReadScope } from "@lib/pouchdb/LocalDatabaseReadScope.ts";
import { withPhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import {
    type FilePathWithPrefix,
    type FilePath,
    type LoadedEntry,
    type EntryDoc,
    REMOTE_COUCHDB,
    type SavingEntry,
    type MetaEntry,
} from "@lib/common/types";
import type { ChunkManager } from "@lib/managers/ChunkManager";
import type { ContentSplitter } from "@lib/ContentSplitter/ContentSplitters";
import type { HashManager } from "@lib/managers/HashManager/HashManager";
import type { GeneratedChunk } from "@lib/pouchdb/LiveSyncLocalDB";
import type { IPathService, ISettingService } from "@lib/services/base/IService";
import { Logger } from "octagonal-wheels/common/logger";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { assertDatabasePathIdentity } from "@lib/pouchdb/pathIdentityCompatibility";
import {
    deleteDBEntryByPath,
    getDBEntryByPath,
    getDBEntryFromMeta,
    getDBEntryMetaByPath,
    getConflictEntryMetaByPath,
    isTargetFile,
    prepareChunk,
    putDBEntry,
    putDBEntryWithLiveBaseRevision,
    putDBEntryAsIndependentRoot,
    storeDeletionByPathAtRevision,
} from "./EntryManagerImpls";

export interface EntryManagerOptions {
    hashManager: HashManager;
    chunkManager: ChunkManager;
    splitter: ContentSplitter;
    database: PouchDB.Database<EntryDoc>;
    readScope?: LocalDatabaseReadScope;
    settingService: ISettingService;
    pathService: IPathService;
    /** Host-owned logger; standalone instances default to the global logger. */
    log?: LogFunction;
}

export class EntryManager {
    options: EntryManagerOptions;
    readonly log: LogFunction;

    constructor(options: EntryManagerOptions) {
        this.options = options;
        this.log = options.log ?? Logger;
    }
    get localDatabase(): PouchDB.Database<EntryDoc> {
        return this.options.database;
    }
    get readScope(): LocalDatabaseReadScope | undefined {
        return this.options.readScope;
    }
    get hashManager(): HashManager {
        return this.options.hashManager;
    }
    get chunkManager(): ChunkManager {
        return this.options.chunkManager;
    }

    get splitter(): ContentSplitter {
        return this.options.splitter;
    }
    get serviceHost() {
        return {
            services: {
                setting: this.options.settingService,
                path: this.options.pathService,
            },
            serviceModules: {},
        };
    }

    get isOnDemandChunkEnabled() {
        const settings = this.options.settingService.currentSettings();
        if (settings.remoteType !== REMOTE_COUCHDB) {
            return false;
        }
        if (settings.useOnlyLocalChunk) {
            return false;
        }
        return true;
    }

    isTargetFile(filenameSrc: string, internalFileEvent = false) {
        return isTargetFile(this.serviceHost, filenameSrc, internalFileEvent);
    }

    async prepareChunk(piece: string): Promise<GeneratedChunk> {
        return await prepareChunk(this, piece);
    }

    async getDBEntryMeta(
        path: FilePathWithPrefix | FilePath,
        opt?: PouchDB.Core.GetOptions,
        includeDeleted = false
    ): Promise<false | LoadedEntry> {
        return await getDBEntryMetaByPath(this.serviceHost, this, path, opt, includeDeleted);
    }
    /** Read a conflict candidate's metadata and its recorded path, including deleted revisions. */
    async getConflictEntryMeta(path: FilePathWithPrefix, opt: PouchDB.Core.GetOptions) {
        return await getConflictEntryMetaByPath(this.serviceHost, this, path, opt);
    }
    async getDBEntry(
        path: FilePathWithPrefix | FilePath,
        opt?: PouchDB.Core.GetOptions,
        dump = false,
        waitForReady = true,
        includeDeleted = false,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        return await getDBEntryByPath(this.serviceHost, this, path, opt, dump, waitForReady, includeDeleted, localOnly);
    }
    async getDBEntryFromMeta(
        meta: LoadedEntry | MetaEntry,
        dump = false,
        waitForReady = true,
        localOnly = false
    ): Promise<false | LoadedEntry> {
        return await getDBEntryFromMeta(this.serviceHost, this, meta, dump, waitForReady, localOnly);
    }

    async deleteDBEntry(path: FilePathWithPrefix | FilePath, opt?: PouchDB.Core.GetOptions): Promise<boolean> {
        return await this.writeMetadata(() => deleteDBEntryByPath(this.serviceHost, this, path, opt));
    }

    async storeDeletionAtRevision(path: FilePathWithPrefix | FilePath, baseRevision: string) {
        return await this.writeMetadata(() => storeDeletionByPathAtRevision(this.serviceHost, this, path, baseRevision));
    }

    async putDBEntry(note: SavingEntry, onlyChunks?: boolean, conflictBaseRev?: string) {
        return await this.writeMetadata(() => putDBEntry(this.serviceHost, this, note, onlyChunks, conflictBaseRev));
    }

    async putDBEntryWithLiveBaseRevision(note: SavingEntry, baseRevision: string, onlyChunks?: boolean) {
        return await this.writeMetadata(() => putDBEntryWithLiveBaseRevision(this.serviceHost, this, note, baseRevision, onlyChunks));
    }
    /** Store unknown ancestry as a fresh root; return the Metadata write result or `false`. */
    async putDBEntryAsIndependentRoot(note: SavingEntry) {
        return await this.writeMetadata(() => putDBEntryAsIndependentRoot(this.serviceHost, this, note));
    }

    /** Check the path identity inside the shared write turn so a transition cannot split the check from the write. */
    private writeMetadata<T>(operation: () => Promise<T>): Promise<T> {
        const database = this.options.database;
        return withPhysicalDatabaseWrite(database, async () => {
            if (database !== this.localDatabase) {
                throw new DatabaseTargetChangedError("The local database changed before the Metadata write.");
            }
            await assertDatabasePathIdentity(database, this.options.settingService.currentSettings(), true);
            return await operation();
        });
    }
}
