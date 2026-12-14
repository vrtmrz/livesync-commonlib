import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseUse } from "@lib/services/base/IService";
import { EVEN } from "@lib/common/models/shared.const.symbols";
import {
    DEFAULT_SETTINGS,
    type FilePathWithPrefix,
    type MetaEntry,
    type ObsidianLiveSyncSettings,
    type UXFileInfoStub,
} from "@lib/common/types";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import type { LogFunction } from "@lib/services/lib/logUtils";
import {
    FullScanModes,
    processFilePair,
    synchroniseAllFilesBetweenDBandStorage,
    VaultScanResults,
} from "./offlineScanner";
import { FilePairProcessResults, type FilePair } from "./offlineScanner/types";
import { runOfflineScan, ScanDatabaseUnavailableError } from "./offlineScanner/database";
import {
    captureFileStatus,
    forgetOfflineScannerLastSeen,
    getFileMTimeFromMap,
    loadFileStatus,
    noteForgottenDuringScan,
    rememberFileMTime,
} from "./offlineScanner/fileStatus";

const SEEN = 5_000_000;
const FILE_STATUS_MAP_KEY = "fileStatusMap";
const settings = { ...DEFAULT_SETTINGS, handleFilenameCaseSensitive: true } as ObsidianLiveSyncSettings;

function createStore(initial: Record<string, number>) {
    let persisted = { ...initial };
    const kvDB = {
        get: vi.fn(async (key: string) => (key === FILE_STATUS_MAP_KEY ? { ...persisted } : undefined)),
        set: vi.fn(async (key: string, value: unknown) => {
            if (key === FILE_STATUS_MAP_KEY) persisted = { ...(value as Record<string, number>) };
        }),
    };
    return { store: { kvDB } as any, persisted: () => persisted };
}

function createDatabase() {
    const use: DatabaseUse = {
        isCurrent: () => true,
        runWhenReady: async (operation) => ({ ready: true, value: await operation() }),
    };
    const connection = {
        findAllNormalDocs: vi.fn(async function* (): AsyncGenerator<MetaEntry> {}),
    };
    return { localDatabase: connection, localDatabaseDirect: connection, readiness: { capture: () => use } } as any;
}

describe("a path forgotten while a scan works from its storage listing", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("is not recorded again until the note ends", async () => {
        const { store } = createStore({ "note.md": SEEN, "keep.md": 300 });
        const status = captureFileStatus(store);
        await loadFileStatus(status);
        const endNote = noteForgottenDuringScan(status);

        await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
        // The scan reaches the pair which it listed before the deletion.
        rememberFileMTime(status, "note.md", SEEN);
        rememberFileMTime(status, "keep.md", 400);

        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();
        expect(getFileMTimeFromMap(status, "keep.md")).toBe(400);

        endNote();
        // A later listing which finds a file at the path is a fresh observation.
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("is noted even when it had no record yet", async () => {
        const { store } = createStore({ "keep.md": 300 });
        const status = captureFileStatus(store);
        await loadFileStatus(status);
        const endNote = noteForgottenDuringScan(status);

        await expect(forgetOfflineScannerLastSeen(store, settings, ["new.md" as FilePathWithPrefix])).resolves.toBe(
            false
        );
        rememberFileMTime(status, "new.md", SEEN);

        expect(getFileMTimeFromMap(status, "new.md")).toBeUndefined();
        endNote();
    });

    it("is noted separately for operations which overlap", async () => {
        const { store } = createStore({ "note.md": SEEN });
        const status = captureFileStatus(store);
        await loadFileStatus(status);
        const endFirst = noteForgottenDuringScan(status);
        await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);

        // A second operation begins after the removal. The first one still works from its earlier observation.
        const endSecond = noteForgottenDuringScan(status);
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();

        endSecond();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();

        endFirst();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("stays noted for an earlier operation when a later one which also noted it ends first", async () => {
        const { store } = createStore({ "note.md": SEEN });
        const status = captureFileStatus(store);
        await loadFileStatus(status);
        const endScan = noteForgottenDuringScan(status);
        const endPair = noteForgottenDuringScan(status);

        // Both operations are running when ordinary file handling empties the path.
        await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
        endPair();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();

        endScan();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("is noted for the whole of one scan attempt, and no longer once the attempt ends", async () => {
        const { store } = createStore({ "note.md": SEEN });
        const host = { services: { database: createDatabase(), keyValueDB: store } } as any;
        const status = captureFileStatus(store);

        const result = await runOfflineScan(host, vi.fn(), async (attempt) => {
            await loadFileStatus(attempt.fileStatus);
            await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
            rememberFileMTime(attempt.fileStatus, "note.md", SEEN);
            return VaultScanResults.COMPLETED;
        });

        expect(result).toBe(VaultScanResults.COMPLETED);
        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("is no longer noted after an attempt which failed", async () => {
        const { store } = createStore({});
        const host = { services: { database: createDatabase(), keyValueDB: store } } as any;
        const status = captureFileStatus(store);

        await expect(
            runOfflineScan(host, vi.fn(), async (attempt) => {
                await loadFileStatus(attempt.fileStatus);
                await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
                throw new Error("collection failed");
            })
        ).rejects.toThrow("collection failed");

        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("keeps no record when the scan processes the pair which it listed before the deletion", async () => {
        const { store, persisted } = createStore({ "kept.md": SEEN, "deleted.md": SEEN });
        const makeStub = (path: string): UXFileInfoStub => ({
            name: path,
            path: path as FilePathWithPrefix,
            stat: { size: 10, mtime: SEEN, ctime: SEEN, type: "file" },
        });
        const makeDoc = (path: string) =>
            ({
                _id: path,
                _rev: "1-a",
                path,
                size: 10,
                ctime: SEEN,
                mtime: SEEN,
                type: "newnote",
                children: [],
            }) as unknown as MetaEntry;
        const database = createDatabase();
        database.localDatabase.findAllNormalDocs = vi.fn(async function* () {
            yield makeDoc("kept.md");
            yield makeDoc("deleted.md");
        });
        const storageAccess = {
            // The listing still holds deleted.md. Ordinary file handling then deletes the file and forgets its
            // record, before the scan reaches the pair.
            getFiles: vi.fn(async () => {
                const listing = [makeStub("kept.md"), makeStub("deleted.md")];
                await forgetOfflineScannerLastSeen(store, settings, ["deleted.md" as FilePathWithPrefix]);
                return listing;
            }),
            isExists: vi.fn(async () => true),
            restoreState: vi.fn(async () => {}),
        };
        const fileHandler = {
            deleteFileFromDB: vi.fn(async () => true),
            reflectDatabaseEntry: vi.fn(async () => ({ status: "completed" as const })),
            tryRecordUntrackedFileRevision: vi.fn(async () => true),
            storeFileToDB: vi.fn(async () => true),
        };
        const host = {
            services: {
                context: createServiceContext(),
                setting: {
                    currentSettings: () => ({
                        isConfigured: true,
                        suspendFileWatching: false,
                        maxMTimeForReflectEvents: 0,
                        automaticallyDeleteMetadataOfDeletedFiles: 0,
                        handleFilenameCaseSensitive: true,
                    }),
                },
                vault: {
                    isTargetFile: vi.fn(async () => true),
                    isValidPath: vi.fn(() => true),
                    isFileSizeTooLarge: vi.fn(() => false),
                },
                path: {
                    getPath: vi.fn((doc: MetaEntry) => doc.path),
                    path2id: vi.fn(async (path: string) => path),
                    compareFileFreshness: vi.fn(() => EVEN),
                },
                fileProcessing: {},
                database,
                keyValueDB: store,
            },
            serviceModules: { storageAccess, fileHandler },
        } as any;

        const result = await synchroniseAllFilesBetweenDBandStorage(host, vi.fn<LogFunction>(), {} as any, {
            mode: FullScanModes.NEWER_WINS,
        });
        await vi.runAllTimersAsync();

        expect(result).toBe(true);
        expect(storageAccess.getFiles).toHaveBeenCalledOnce();
        // The scan processed both listed pairs, and only the file which is still present keeps a record.
        expect(persisted()).toEqual({ "kept.md": SEEN });
    });
});

describe("a path forgotten while a standalone pair is processed", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const OLDER = 1_000_000;
    const makeDoc = (path: string) =>
        ({
            _id: path,
            _rev: "2-b",
            path,
            size: 10,
            ctime: SEEN,
            mtime: SEEN,
            type: "newnote",
            children: [],
        }) as unknown as MetaEntry;
    const createHost = (store: unknown, reflectDatabaseEntry: () => Promise<unknown>) =>
        ({
            services: {
                context: createServiceContext(),
                setting: {
                    currentSettings: () => ({
                        isConfigured: true,
                        suspendFileWatching: false,
                        maxMTimeForReflectEvents: 0,
                        automaticallyDeleteMetadataOfDeletedFiles: 0,
                        handleFilenameCaseSensitive: true,
                    }),
                },
                vault: {
                    isTargetFile: vi.fn(async () => true),
                    isValidPath: vi.fn(() => true),
                    isFileSizeTooLarge: vi.fn(() => false),
                },
                path: {
                    getPath: vi.fn((doc: MetaEntry) => doc.path),
                    path2id: vi.fn(async (path: string) => path),
                    compareFileFreshness: vi.fn(() => EVEN),
                },
                fileProcessing: {},
                keyValueDB: store,
            },
            serviceModules: {
                storageAccess: { isExists: vi.fn(async () => false) },
                fileHandler: {
                    reflectDatabaseEntry: vi.fn(reflectDatabaseEntry),
                    deleteFileFromDB: vi.fn(async () => true),
                    storeFileToDB: vi.fn(async () => true),
                },
            },
        }) as any;

    it("is not recorded again when reflecting the current revision empties the path", async () => {
        // The caller observed an entry whose record is older, so the pair restores it. Meanwhile the current
        // revision has become a deletion: the reflection removes the file, and ordinary file handling forgets the
        // record.
        const { store, persisted } = createStore({ "note.md": OLDER });
        const host = createHost(store, async () => {
            await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
            return { status: "completed" as const };
        });
        const status = captureFileStatus(store);
        await loadFileStatus(status);

        const result = await processFilePair(host, vi.fn<LogFunction>(), { doc: makeDoc("note.md") } as FilePair, {
            mode: FullScanModes.NEWER_WINS,
        });
        await vi.runAllTimersAsync();

        expect(result).toBe(FilePairProcessResults.COMPLETED);
        expect(host.serviceModules.fileHandler.reflectDatabaseEntry).toHaveBeenCalledOnce();
        // The record does not outlive the file, so a later restoration by another device is restored here too.
        expect(getFileMTimeFromMap(status, "note.md")).toBeUndefined();
        expect(persisted()).toEqual({});
        // The note ends with the pair.
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("records the reflected entry when nothing empties the path meanwhile", async () => {
        const { store, persisted } = createStore({ "note.md": OLDER });
        const host = createHost(store, async () => ({ status: "completed" as const }));
        const status = captureFileStatus(store);
        await loadFileStatus(status);

        await processFilePair(host, vi.fn<LogFunction>(), { doc: makeDoc("note.md") } as FilePair, {
            mode: FullScanModes.NEWER_WINS,
        });
        await vi.runAllTimersAsync();

        expect(persisted()).toEqual({ "note.md": SEEN });
    });

    it("is no longer noted after a pair which was interrupted", async () => {
        // The record is not older than the entry, so the pair records an offline deletion. The connection is lost
        // while it does, after ordinary file handling has forgotten the record.
        const { store } = createStore({ "note.md": SEEN });
        const host = createHost(store, async () => ({ status: "completed" as const }));
        host.serviceModules.fileHandler.deleteFileFromDB.mockImplementation(async () => {
            await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
            throw new ScanDatabaseUnavailableError();
        });
        const status = captureFileStatus(store);
        await loadFileStatus(status);

        // An interruption leaves the pair as an exception, not as a reported failure.
        await expect(
            processFilePair(host, vi.fn<LogFunction>(), { doc: makeDoc("note.md") } as FilePair, {
                mode: FullScanModes.NEWER_WINS,
            })
        ).rejects.toBeInstanceOf(ScanDatabaseUnavailableError);

        expect(host.serviceModules.fileHandler.deleteFileFromDB).toHaveBeenCalledOnce();
        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });

    it("is no longer noted after a pair which failed", async () => {
        const { store } = createStore({ "note.md": OLDER });
        const host = createHost(store, async () => {
            await forgetOfflineScannerLastSeen(store, settings, ["note.md" as FilePathWithPrefix]);
            throw new Error("content unavailable");
        });
        const status = captureFileStatus(store);
        await loadFileStatus(status);

        // The pair reports the failure; it does not throw.
        await expect(
            processFilePair(host, vi.fn<LogFunction>(), { doc: makeDoc("note.md") } as FilePair, {
                mode: FullScanModes.NEWER_WINS,
            })
        ).resolves.toBe(FilePairProcessResults.FAILED);

        rememberFileMTime(status, "note.md", SEEN);
        expect(getFileMTimeFromMap(status, "note.md")).toBe(SEEN);
    });
});
