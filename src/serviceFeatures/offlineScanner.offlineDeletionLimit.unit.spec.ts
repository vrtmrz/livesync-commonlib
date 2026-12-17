import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseUse } from "@lib/services/base/IService";
import {
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type FilePathWithPrefix,
    type MetaEntry,
    type UXFileInfoStub,
} from "@lib/common/types";
import { compareMTime } from "@lib/common/utils";
import { ControlService, type ControlServiceDependencies } from "@lib/services/base/ControlService";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { UnresolvedErrorManager } from "@lib/services/base/UnresolvedErrorManager";
import type { LogFunction } from "@lib/services/lib/logUtils";
import type { OfflineDeletionLimitReport, VaultScanOptions } from "@lib/services/base/VaultScanResult";
import {
    ExtraOnLocal,
    FullScanModes,
    processFilePair,
    synchroniseAllFilesBetweenDBandStorage,
    useOfflineScanner,
    VaultScanResults,
    type FullScanOptions,
} from "./offlineScanner";
import { captureFileStatus, loadFileStatus } from "./offlineScanner/fileStatus";
import type { FilePair } from "./offlineScanner/types";
import { prepareDatabaseForUse } from "./prepareDatabaseForUse";
import { countTrackedFilePairs, getOfflineDeletionLimit, isOfflineLocalDeletion } from "./offlineScanner/scan.filePair";

const LIVE_PAIRS = 155;
const LAST_SEEN = 2_000_000;
const DOC_MTIME = 1_000_000;
const FILE_STATUS_MAP_KEY = "fileStatusMap";
const NEWER_WINS: FullScanOptions = { mode: FullScanModes.NEWER_WINS };
// Captured before the tests replace the timers.
const realSetImmediate = setImmediate;

interface DocOptions {
    deleted?: boolean;
    mtime?: number;
    conflicts?: string[];
}

function makeDoc(path: string, options: DocOptions = {}): MetaEntry {
    return {
        _id: path,
        _rev: "1-a",
        path,
        size: 10,
        ctime: options.mtime ?? DOC_MTIME,
        mtime: options.mtime ?? DOC_MTIME,
        type: "newnote",
        children: [],
        ...(options.deleted ? { deleted: true } : {}),
        ...(options.conflicts ? { _conflicts: options.conflicts } : {}),
    } as unknown as MetaEntry;
}

function makeStub(path: string, mtime = DOC_MTIME): UXFileInfoStub {
    return {
        name: path,
        path: path as FilePathWithPrefix,
        stat: { size: 10, mtime, ctime: mtime, type: "file" },
    };
}

interface ScanLayout {
    /** Live database-only entries without a last-seen record, which a scan restores. */
    unseen?: number;
    /** Storage files without a database entry, which a scan stores. */
    storageOnly?: number;
    /** Retained logical deletions without a file. They are compared, but they are not live pairs. */
    deleted?: number;
    /** The number of pairs which hold a storage file or a live database entry. */
    livePairs?: number;
    /** Whether filename case is significant. Last-seen records always use the comparison key. */
    caseSensitive?: boolean;
    /** Whether an earlier scan has completed on this store. */
    initialised?: boolean;
    /** Another name for a missing entry, by its position. */
    nameMissing?: (index: number) => string | undefined;
}

/**
 * Build a scan of 155 live pairs unless the layout says otherwise: `missing` database-only entries whose files an
 * earlier scan saw, `unseen` database-only entries without a last-seen record, and `storageOnly` files without an
 * entry, padded with conflicted database-only entries, which are live but skipped without I/O.
 */
function createScan(missing: number, layout: ScanLayout = {}) {
    const { unseen = 0, storageOnly = 0, deleted = 0, livePairs = LIVE_PAIRS, caseSensitive = true } = layout;
    const keyOf = (path: string) => (caseSensitive ? path : path.toLowerCase());
    const docs: MetaEntry[] = [];
    const storageFiles: UXFileInfoStub[] = [];
    let persisted: Record<string, number> = {};
    let initialised = layout.initialised ?? true;
    for (let i = 0; i < livePairs + deleted; i++) {
        const kind =
            i < missing
                ? "Missing"
                : i < missing + unseen
                  ? "Unseen"
                  : i < missing + unseen + storageOnly
                    ? "StorageOnly"
                    : i < livePairs
                      ? "Conflicted"
                      : "Deleted";
        const path =
            (kind === "Missing" ? layout.nameMissing?.(i) : undefined) ?? `${kind}-${String(i).padStart(3, "0")}.md`;
        if (kind === "StorageOnly") {
            storageFiles.push(makeStub(path));
            continue;
        }
        docs.push(
            makeDoc(path, { deleted: kind === "Deleted", conflicts: kind === "Conflicted" ? ["2-b"] : undefined })
        );
        if (kind === "Missing") persisted[keyOf(path)] = LAST_SEEN;
    }
    const kvDB = {
        get: vi.fn(async (key: string): Promise<unknown> => {
            if (key === FILE_STATUS_MAP_KEY) return { ...persisted };
            if (key === "initialized") return initialised;
            return undefined;
        }),
        set: vi.fn(async (key: string, value: unknown) => {
            if (key === FILE_STATUS_MAP_KEY) persisted = { ...(value as Record<string, number>) };
            if (key === "initialized") initialised = value as boolean;
        }),
    };
    const storageAccess = {
        getFiles: vi.fn(async () => [...storageFiles]),
        restoreState: vi.fn(async () => {}),
    };
    // Both scanner APIs share the same deletion attempts and simulated write failures.
    const deleteFileFromDB = vi.fn(async (_path: string) => true);
    const fileHandler = {
        deleteFileFromDB,
        async deleteFileFromDBIfStorageMissing(path: string) {
            return (await deleteFileFromDB(path)) ? "deleted" : "failed";
        },
        reflectDatabaseEntry: vi.fn(async (entry: MetaEntry, _file?: unknown, _force?: boolean) => {
            storageFiles.push(makeStub(entry.path, entry.mtime));
            return { status: "completed" as const };
        }),
        tryRecordUntrackedFileRevision: vi.fn(async () => true),
        storeFileToDB: vi.fn(async (_file: UXFileInfoStub) => true),
        supportsDeletionRecovery: vi.fn(() => false),
        listDeletionRecoveryPaths: vi.fn(async () => [] as FilePathWithPrefix[]),
    };
    const makeConnection = () => ({
        findAllNormalDocs: vi.fn(async function* () {
            yield* docs;
        }),
    });
    const use: DatabaseUse = {
        isCurrent: () => true,
        runWhenReady: async (operation) => ({ ready: true, value: await operation() }),
    };
    const connection = makeConnection();
    const database = {
        localDatabase: connection,
        localDatabaseDirect: connection,
        readiness: { capture: () => use },
        isDatabaseReady: () => true,
        openDatabase: vi.fn(async () => true),
    };
    const host = {
        services: {
            context: createServiceContext(),
            API: { addLog: vi.fn() },
            appLifecycle: {
                getUnresolvedMessages: { addHandler: vi.fn() },
                resetIsReady: vi.fn(),
                markIsReady: vi.fn(),
            },
            setting: {
                currentSettings: () => ({
                    isConfigured: true,
                    suspendFileWatching: false,
                    maxMTimeForReflectEvents: 0,
                    automaticallyDeleteMetadataOfDeletedFiles: 0,
                    handleFilenameCaseSensitive: caseSensitive,
                }),
            },
            vault: {
                scanVault: { addHandler: vi.fn() },
                isTargetFile: vi.fn(async () => true),
                isValidPath: vi.fn(() => true),
                isFileSizeTooLarge: vi.fn(() => false),
            },
            path: {
                getPath: vi.fn((doc: MetaEntry) => doc.path),
                path2id: vi.fn(async (path: string) => path),
                compareFileFreshness: vi.fn((file: UXFileInfoStub, doc: MetaEntry) =>
                    compareMTime(file.stat.mtime, doc.mtime)
                ),
            },
            fileProcessing: { commitPendingFileEvents: vi.fn(async () => true) },
            databaseEvents: { onDatabaseInitialised: vi.fn(async () => true) },
            replicator: {},
            database,
            keyValueDB: { kvDB },
        },
        serviceModules: { storageAccess, fileHandler },
    } as any;
    const log = vi.fn<LogFunction>();
    // The missing entries come first, whatever they are called.
    const missingPaths = docs.slice(0, missing).map((doc) => doc.path);
    const scan = async (options: Partial<FullScanOptions> = {}) => {
        const result = await synchroniseAllFilesBetweenDBandStorage(host, log, {} as any, {
            ...NEWER_WINS,
            ...options,
        });
        await vi.runAllTimersAsync();
        return result;
    };
    /** The scan which `useOfflineScanner` registers, as start-up and the host's scan command call it. */
    const registeredScan = () => {
        useOfflineScanner(host);
        const [[scanVault]] = host.services.vault.scanVault.addHandler.mock.calls;
        return async (showingNotice: boolean, scanOptions?: VaultScanOptions, continueOnFileFailure = false) => {
            const result = await scanVault(showingNotice, false, continueOnFileFailure, scanOptions);
            await vi.runAllTimersAsync();
            return result;
        };
    };
    return {
        host,
        docs,
        kvDB,
        storageAccess,
        fileHandler,
        connection,
        log,
        missingPaths,
        scan,
        registeredScan,
        /** The stored last-seen records. */
        persisted: () => persisted,
        /** Whether the store holds the marker of a completed first scan. */
        isInitialised: () => initialised,
        /** The records which the given paths have when each was last seen at `mtime`. */
        recordsOf: (paths: readonly string[], mtime: number) =>
            Object.fromEntries(paths.map((path) => [keyOf(path), mtime])),
        deletedPaths: () => fileHandler.deleteFileFromDB.mock.calls.map(([path]) => path).sort(),
        /** The messages which the scan logged at the given level, in order. */
        logged: (level: number) =>
            log.mock.calls.filter(([, logLevel]) => logLevel === level).map(([message]) => message),
        /** The logs which the registered scan wrote through the host, at the given level. */
        hostLogged: (level: number) =>
            (host.services.API.addLog.mock.calls as [unknown, number][])
                .filter(([, logLevel]) => logLevel === level)
                .map(([message]) => `${message as string}`),
        /** The reasons which the registered scan keeps among the unresolved errors. */
        unresolved: async (): Promise<string[]> => {
            const [[report]] = host.services.appLifecycle.getUnresolvedMessages.addHandler.mock.calls;
            return await report();
        },
        /** Put a file back into storage, as a finished restore or a mount which became ready does. */
        returnToStorage: (path: string) => storageFiles.push(makeStub(path, LAST_SEEN)),
        /** Take a file out of storage, as a removal which is still going on does. */
        removeFromStorage: (path: string) => {
            const index = storageFiles.findIndex((file) => file.path === path);
            if (index >= 0) storageFiles.splice(index, 1);
        },
        /** Replace the physical connection of the same selection, as recovery does. */
        replaceConnection: () => {
            const replacement = makeConnection();
            database.localDatabase = replacement;
            database.localDatabaseDirect = replacement;
        },
    };
}

function useScanTimers() {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });
}

/** The start of the notice of a scan which stopped. */
const stopped = (count: number) => expect.stringContaining(`${count} files are in the local database but missing`);

describe("the offline deletion limit", () => {
    it("allows ten deletions or a tenth of the tracked files, whichever is larger", () => {
        expect(getOfflineDeletionLimit(0)).toBe(10);
        expect(getOfflineDeletionLimit(100)).toBe(10);
        expect(getOfflineDeletionLimit(101)).toBe(11);
        expect(getOfflineDeletionLimit(155)).toBe(16);
        expect(getOfflineDeletionLimit(1000)).toBe(100);
    });

    it("counts the pairs whose database entry is live, with or without a file", () => {
        const file = makeStub("note.md");
        expect(
            countTrackedFilePairs([
                { file, doc: makeDoc("both.md") },
                { file: undefined, doc: makeDoc("database-only.md") },
                // Neither a file which the database does not hold, nor an entry which is a logical deletion.
                { file, doc: undefined },
                { file, doc: makeDoc("both-deleted.md", { deleted: true }) },
                { file: undefined, doc: makeDoc("database-only-deleted.md", { deleted: true }) },
            ])
        ).toBe(2);
        expect(countTrackedFilePairs([])).toBe(0);
    });
});

describe("the decision that a missing file was deleted while the application was not running", () => {
    const missing: FilePair = { file: undefined, doc: makeDoc("note.md") };

    it("holds when the last-seen record is not older than the database entry", () => {
        expect(isOfflineLocalDeletion(missing, NEWER_WINS, LAST_SEEN)).toBe(true);
        expect(isOfflineLocalDeletion(missing, NEWER_WINS, DOC_MTIME)).toBe(true);
    });

    it("does not hold for an entry which is newer than the record, or which has no record", () => {
        expect(isOfflineLocalDeletion(missing, NEWER_WINS, DOC_MTIME - 10_000)).toBe(false);
        expect(isOfflineLocalDeletion(missing, NEWER_WINS, undefined)).toBe(false);
    });

    it("does not hold for a file in storage, a logical deletion, a conflict, or another scan mode", () => {
        const file = makeStub("note.md");
        expect(isOfflineLocalDeletion({ file, doc: makeDoc("note.md") }, NEWER_WINS, LAST_SEEN)).toBe(false);
        expect(isOfflineLocalDeletion({ file, doc: undefined }, NEWER_WINS, LAST_SEEN)).toBe(false);
        expect(
            isOfflineLocalDeletion(
                { file: undefined, doc: makeDoc("note.md", { deleted: true }) },
                NEWER_WINS,
                LAST_SEEN
            )
        ).toBe(false);
        expect(
            isOfflineLocalDeletion(
                { file: undefined, doc: makeDoc("note.md", { conflicts: ["2-b"] }) },
                NEWER_WINS,
                LAST_SEEN
            )
        ).toBe(false);
        expect(isOfflineLocalDeletion(missing, { mode: FullScanModes.DB_APPLY }, LAST_SEEN)).toBe(false);
    });
});

describe("a scan which would record offline deletions", () => {
    useScanTimers();

    it("records sixteen of 155 as before", async () => {
        const f = createScan(16);
        const onOfflineDeletionLimitExceeded = vi.fn();

        await expect(f.scan({ onOfflineDeletionLimitExceeded })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.persisted()).toEqual({});
        expect(onOfflineDeletionLimitExceeded).not.toHaveBeenCalled();
        expect(f.log).not.toHaveBeenCalledWith(stopped(16), LOG_LEVEL_NOTICE);
    });

    it("stops at seventeen of 155, fails, and processes no pair", async () => {
        const f = createScan(17, { unseen: 3, storageOnly: 2, deleted: 1 });
        // A host which supports deletion recovery would be asked for its paths when the recovery is planned.
        f.fileHandler.supportsDeletionRecovery.mockReturnValue(true);

        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);

        // Neither the deletions nor the ordinary work of the scan: nothing restored, stored, or recovered.
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.fileHandler.storeFileToDB).not.toHaveBeenCalled();
        expect(f.fileHandler.tryRecordUntrackedFileRevision).not.toHaveBeenCalled();
        expect(f.fileHandler.listDeletionRecoveryPaths).not.toHaveBeenCalled();
        // The last-seen records stay, and nothing is written to the store.
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(f.recordsOf(f.missingPaths, LAST_SEEN));
        // Storage and the database were collected once.
        expect(f.storageAccess.getFiles).toHaveBeenCalledOnce();
        expect(f.connection.findAllNormalDocs).toHaveBeenCalledOnce();
    });

    it("tells how many files are missing, the limit, the first paths, and what to check", async () => {
        const f = createScan(17);

        await f.scan();

        const [notice] = f.logged(LOG_LEVEL_NOTICE) as string[];
        expect(f.logged(LOG_LEVEL_NOTICE)).toHaveLength(1);
        expect(notice).toContain("The scan stopped before reconciling any file.");
        expect(notice).toContain("17 files are in the local database but missing from storage");
        expect(notice).toContain("up to 16 such deletions without confirmation");
        // The first ten paths, and how many more there are.
        expect(notice).toContain(
            ["", ...f.missingPaths.slice(0, 10).map((path) => `- ${path}`), "…and 7 more", ""].join("\n")
        );
        expect(notice).not.toContain(f.missingPaths[10]);
        expect(notice).toContain("Every path is logged at the information level.");
        expect(notice).toContain("check that the vault folder is complete");
        expect(notice).toContain("deleted, moved, or renamed on purpose, allow the deletions for one scan");
        // Every path is in the log, in collection order, before the notice.
        const listed = f
            .logged(LOG_LEVEL_INFO)
            .filter((line) => `${line}`.startsWith("Offline deletion not recorded: "));
        expect(listed).toEqual(f.missingPaths.map((path) => `Offline deletion not recorded: ${path}`));
        const order = f.log.mock.calls.map(([message]) => message);
        expect(order.indexOf(listed[16])).toBeLessThan(order.indexOf(notice));
    });

    it("names every path in the notice when there are no more than ten of them to leave out", async () => {
        // Eleven live pairs give the smallest limit, ten. Eleven missing files exceed it by one.
        const f = createScan(11, { livePairs: 11 });

        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);

        const [notice] = f.logged(LOG_LEVEL_NOTICE) as string[];
        expect(notice).toContain(`- ${f.missingPaths[9]}\n…and 1 more\n`);
    });

    it("shows a path with a dollar sign as it is", async () => {
        const names = ["Prices/$&.md", "Prices/$1 and $'.md"];
        const f = createScan(17, { nameMissing: (index) => names[index] });

        await f.scan();

        const [notice] = f.logged(LOG_LEVEL_NOTICE) as string[];
        expect(notice).toContain("- Prices/$&.md\n- Prices/$1 and $'.md\n");
    });

    it("reports the paths and the limit to the host", async () => {
        const f = createScan(17);
        const reports: OfflineDeletionLimitReport[] = [];

        await f.scan({ onOfflineDeletionLimitExceeded: (report) => reports.push(report) });

        expect(reports).toEqual([{ paths: f.missingPaths, limit: 16 }]);
    });

    it("fails in the same way when the host cannot handle the report", async () => {
        const f = createScan(17);
        const failure = new Error("no window");

        await expect(
            f.scan({
                onOfflineDeletionLimitExceeded: () => {
                    throw failure;
                },
            })
        ).resolves.toBe(VaultScanResults.FAILED);

        expect(f.log).toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);
        expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("records all seventeen when the scan is asked to ignore the limit", async () => {
        const f = createScan(17, { unseen: 3 });
        const onOfflineDeletionLimitExceeded = vi.fn();

        await expect(f.scan({ ignoreOfflineDeletionLimit: true, onOfflineDeletionLimitExceeded })).resolves.toBe(
            VaultScanResults.COMPLETED
        );

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(3);
        expect(f.persisted()).not.toHaveProperty(f.missingPaths[0]);
        expect(onOfflineDeletionLimitExceeded).not.toHaveBeenCalled();
        expect(f.log).not.toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);
        expect(f.log).toHaveBeenCalledWith(
            "Recording 17 offline deletions, above the limit of 16, because this scan was asked to ignore the limit.",
            LOG_LEVEL_INFO
        );
    });

    it("says nothing about the limit when a scan which ignores it stays within it", async () => {
        const f = createScan(16);

        await expect(f.scan({ ignoreOfflineDeletionLimit: true })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.logged(LOG_LEVEL_INFO).some((line) => `${line}`.includes("asked to ignore the limit"))).toBe(false);
    });

    it("does not carry the permission to ignore the limit over to the next scan", async () => {
        const f = createScan(17);
        // The first scan ignores the limit, but the host records none of the deletions, so the same seventeen
        // entries are still missing when the second scan counts.
        f.fileHandler.deleteFileFromDB.mockResolvedValue(false);

        await expect(f.scan({ ignoreOfflineDeletionLimit: true })).resolves.toBe(VaultScanResults.FAILED);
        expect(f.fileHandler.deleteFileFromDB).toHaveBeenCalledTimes(17);
        expect(f.log).not.toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);

        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);

        // The second scan stopped: it attempted no further deletion, and reported the limit.
        expect(f.fileHandler.deleteFileFromDB).toHaveBeenCalledTimes(17);
        expect(f.log).toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);
    });

    it("stops again on the next scan while as many files are missing", async () => {
        const f = createScan(17);

        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);
        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.logged(LOG_LEVEL_NOTICE)).toHaveLength(2);
    });

    it("fails, rather than completing with file failures, when the caller tolerates file failures", async () => {
        const f = createScan(17);

        await expect(f.scan({ continueOnFileFailure: true })).resolves.toBe(VaultScanResults.FAILED);

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("also limits a newer-wins scan which carries an explicit extra-file policy", async () => {
        const f = createScan(17);

        await expect(f.scan({ extraOnLocal: ExtraOnLocal.APPEND_STORAGE_ONLY, showingNotice: true })).resolves.toBe(
            VaultScanResults.FAILED
        );

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("proceeds once enough files are in storage again", async () => {
        const f = createScan(17);
        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);
        const [returned, ...stillMissing] = f.missingPaths;
        f.returnToStorage(returned);

        await expect(f.scan()).resolves.toBe(VaultScanResults.COMPLETED);

        // Sixteen is within the limit, so the scan records them as a scan always did.
        expect(f.deletedPaths()).toEqual(stillMissing);
    });

    it("does not let retained logical deletions raise the limit", async () => {
        // Sixteen live entries and 139 logical deletions: 155 compared pairs, of which sixteen are live.
        const f = createScan(16, { livePairs: 16, deleted: 139 });
        const reports: OfflineDeletionLimitReport[] = [];

        await expect(f.scan({ onOfflineDeletionLimitExceeded: (report) => reports.push(report) })).resolves.toBe(
            VaultScanResults.FAILED
        );

        expect(f.docs).toHaveLength(155);
        expect(reports).toEqual([{ paths: f.missingPaths, limit: 10 }]);
    });

    it("does not let files which the database does not hold raise the limit", async () => {
        // Twenty tracked files are all missing, and 180 other files stand in their place, as when another folder is
        // mounted at the vault path. The limit follows the twenty tracked files, so it is ten.
        const f = createScan(20, { livePairs: 200, storageOnly: 180 });
        const reports: OfflineDeletionLimitReport[] = [];

        await expect(f.scan({ onOfflineDeletionLimitExceeded: (report) => reports.push(report) })).resolves.toBe(
            VaultScanResults.FAILED
        );

        expect(reports).toEqual([{ paths: f.missingPaths, limit: 10 }]);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.storeFileToDB).not.toHaveBeenCalled();
    });

    it("records the deletions when a person has confirmed every one of them", async () => {
        const f = createScan(17, { unseen: 3 });
        const onOfflineDeletionLimitExceeded = vi.fn();
        const confirmedOfflineDeletions = new Set(f.missingPaths as FilePathWithPrefix[]);

        await expect(f.scan({ confirmedOfflineDeletions, onOfflineDeletionLimitExceeded })).resolves.toBe(
            VaultScanResults.COMPLETED
        );

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(3);
        expect(onOfflineDeletionLimitExceeded).not.toHaveBeenCalled();
        expect(f.log).not.toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);
        expect(f.log).toHaveBeenCalledWith(
            "Recording 17 offline deletions, above the limit of 16, because every one of them was confirmed.",
            LOG_LEVEL_INFO
        );
    });

    it("stops when one file which was not confirmed is missing beside the confirmed ones", async () => {
        const f = createScan(18);
        const reports: OfflineDeletionLimitReport[] = [];
        const confirmedOfflineDeletions = new Set(f.missingPaths.slice(0, 17) as FilePathWithPrefix[]);

        await expect(
            f.scan({ confirmedOfflineDeletions, onOfflineDeletionLimitExceeded: (report) => reports.push(report) })
        ).resolves.toBe(VaultScanResults.FAILED);

        // The report names every missing file, so that a person reviews all of them again.
        expect(reports).toEqual([{ paths: f.missingPaths, limit: 16 }]);
        expect(f.log).toHaveBeenCalledWith(stopped(18), LOG_LEVEL_NOTICE);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("records the confirmed deletions which are still missing when the others have returned", async () => {
        const f = createScan(20);
        const confirmedOfflineDeletions = new Set(f.missingPaths as FilePathWithPrefix[]);
        // Three of the twenty confirmed files are in storage again. Seventeen are still above the limit.
        for (const path of f.missingPaths.slice(0, 3)) f.returnToStorage(path);

        await expect(f.scan({ confirmedOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths.slice(3));
    });

    it("stops for an empty set of confirmed paths", async () => {
        const f = createScan(17);

        await expect(f.scan({ confirmedOfflineDeletions: new Set<FilePathWithPrefix>() })).resolves.toBe(
            VaultScanResults.FAILED
        );

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("takes no notice of a confirmed path which is not an offline deletion", async () => {
        const f = createScan(17);
        const confirmedOfflineDeletions = new Set(["Elsewhere/other.md", f.docs[20].path] as FilePathWithPrefix[]);

        await expect(f.scan({ confirmedOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("records deletions within the limit as it always does, whichever paths are confirmed", async () => {
        const f = createScan(16);
        // None of the sixteen missing files is among the confirmed paths.
        const confirmedOfflineDeletions = new Set(["Elsewhere/other.md"] as FilePathWithPrefix[]);

        await expect(f.scan({ confirmedOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.logged(LOG_LEVEL_INFO).some((line) => `${line}`.includes("was confirmed"))).toBe(false);
    });

    it("does not carry confirmed paths over to the next scan", async () => {
        const f = createScan(17);
        // The first scan records none of the confirmed deletions, so the same seventeen are missing afterwards.
        f.fileHandler.deleteFileFromDB.mockResolvedValue(false);
        const confirmedOfflineDeletions = new Set(f.missingPaths as FilePathWithPrefix[]);

        await expect(f.scan({ confirmedOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);
        expect(f.fileHandler.deleteFileFromDB).toHaveBeenCalledTimes(17);

        await expect(f.scan()).resolves.toBe(VaultScanResults.FAILED);

        expect(f.fileHandler.deleteFileFromDB).toHaveBeenCalledTimes(17);
        expect(f.log).toHaveBeenCalledWith(stopped(17), LOG_LEVEL_NOTICE);
    });

    it("counts only the entries which it would record as deleted", async () => {
        // Sixteen deletions, beside entries without a record, files without an entry, and conflicted entries.
        // 155 of the 175 pairs hold a live entry, so the limit is sixteen.
        const f = createScan(16, { unseen: 30, storageOnly: 20, livePairs: 175 });

        await expect(f.scan()).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(30);
        expect(f.fileHandler.storeFileToDB).toHaveBeenCalledTimes(20);
    });

    it("uses the comparison key when filename case is not significant", async () => {
        const f = createScan(17, { caseSensitive: false });
        const reports: OfflineDeletionLimitReport[] = [];

        await expect(f.scan({ onOfflineDeletionLimitExceeded: (report) => reports.push(report) })).resolves.toBe(
            VaultScanResults.FAILED
        );

        // The records are stored under folded keys, while the report uses each entry's spelling.
        expect(Object.keys(f.persisted())).not.toEqual(f.missingPaths);
        expect(reports).toEqual([{ paths: f.missingPaths, limit: 16 }]);
    });

    it("does not limit a scan mode which records no offline deletion", async () => {
        const f = createScan(17);

        await expect(f.scan({ mode: FullScanModes.DB_APPLY })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(17);
    });

    it("reports once when the collection is repeated after a connection replacement", async () => {
        const f = createScan(17);
        const onOfflineDeletionLimitExceeded = vi.fn();
        // Recovery replaces the connection while the first attempt lists storage.
        f.storageAccess.getFiles.mockImplementationOnce(async () => {
            f.replaceConnection();
            return [];
        });

        await expect(f.scan({ onOfflineDeletionLimitExceeded })).resolves.toBe(VaultScanResults.FAILED);

        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(onOfflineDeletionLimitExceeded).toHaveBeenCalledOnce();
        expect(f.logged(LOG_LEVEL_NOTICE)).toHaveLength(1);
    });

    it("reports nothing for an attempt whose connection was replaced before its report", async () => {
        const f = createScan(17);
        const onOfflineDeletionLimitExceeded = vi.fn();
        let replaced = false;
        // Recovery replaces the connection once the first attempt has collected its pairs and counted them.
        f.log.mockImplementation((message) => {
            if (!replaced && `${message}`.startsWith("Total files to synchronise")) {
                replaced = true;
                f.replaceConnection();
            }
        });

        await expect(f.scan({ onOfflineDeletionLimitExceeded })).resolves.toBe(VaultScanResults.FAILED);

        // The first attempt was discarded with its report. The repeated attempt reports once.
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(onOfflineDeletionLimitExceeded).toHaveBeenCalledOnce();
        expect(f.logged(LOG_LEVEL_NOTICE)).toHaveLength(1);
    });

    it("observes a host which fails after the scan has returned", async () => {
        const f = createScan(17);
        const failure = new Error("the host failed after its first await");
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            await expect(
                f.scan({
                    onOfflineDeletionLimitExceeded: (async () => {
                        await Promise.resolve();
                        throw failure;
                    }) as VaultScanOptions["onOfflineDeletionLimitExceeded"],
                })
            ).resolves.toBe(VaultScanResults.FAILED);
            await vi.runAllTimersAsync();
            // Node reports an unhandled rejection after the microtasks of this turn, so wait for a real one.
            await new Promise((resolve) => realSetImmediate(resolve));

            expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    it("does not limit a standalone pair", async () => {
        const f = createScan(17);
        // A standalone pair uses the records which a scan of this session loaded.
        await loadFileStatus(captureFileStatus(f.host.services.keyValueDB));

        for (const doc of f.docs.slice(0, 17)) {
            await processFilePair(f.host, f.log, { file: undefined, doc }, NEWER_WINS);
        }
        await vi.runAllTimersAsync();

        expect(f.deletedPaths()).toEqual(f.missingPaths);
    });
});

describe("the scan which the host runs at start-up", () => {
    useScanTimers();

    it("fails above the limit without marking the store as initialised", async () => {
        const f = createScan(17, { initialised: false });
        const scanVault = f.registeredScan();

        await expect(scanVault(true)).resolves.toBe(VaultScanResults.FAILED);

        expect(f.isInitialised()).toBe(false);
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.hostLogged(LOG_LEVEL_NOTICE).some((line) => line.includes("17 files are in the local database"))).toBe(
            true
        );
        expect(f.hostLogged(LOG_LEVEL_NOTICE).some((line) => line.includes("Initialisation complete."))).toBe(false);
        expect(f.hostLogged(LOG_LEVEL_VERBOSE).some((line) => line.includes("Initialised, now tracking files."))).toBe(
            false
        );
    });

    it("passes the report and the permission to ignore the limit through its scan options", async () => {
        const f = createScan(17, { initialised: false });
        const scanVault = f.registeredScan();
        const reports: OfflineDeletionLimitReport[] = [];

        await expect(
            scanVault(false, { onOfflineDeletionLimitExceeded: (report) => reports.push(report) })
        ).resolves.toBe(VaultScanResults.FAILED);
        expect(reports).toEqual([{ paths: f.missingPaths, limit: 16 }]);

        await expect(scanVault(false, { ignoreOfflineDeletionLimit: true })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.isInitialised()).toBe(true);
    });

    it("passes confirmed paths through its scan options", async () => {
        const f = createScan(17, { initialised: false });
        const scanVault = f.registeredScan();
        const confirmedOfflineDeletions = new Set(f.missingPaths as FilePathWithPrefix[]);

        await expect(scanVault(false, { confirmedOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.isInitialised()).toBe(true);
    });

    it("reports nothing for an attempt whose connection was replaced before its report", async () => {
        const f = createScan(17);
        const scanVault = f.registeredScan();
        const onOfflineDeletionLimitExceeded = vi.fn();
        const showError = vi.spyOn(UnresolvedErrorManager.prototype, "showError");
        let replaced = false;
        // Recovery replaces the connection once the first attempt has collected its pairs and counted them.
        f.host.services.API.addLog.mockImplementation((message: unknown) => {
            if (!replaced && `${message as string}`.includes("Total files to synchronise")) {
                replaced = true;
                f.replaceConnection();
            }
        });

        await expect(scanVault(false, { onOfflineDeletionLimitExceeded })).resolves.toBe(VaultScanResults.FAILED);

        // The first attempt was discarded with its report and its kept reason. The repeated attempt reports once.
        expect(replaced).toBe(true);
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(onOfflineDeletionLimitExceeded).toHaveBeenCalledOnce();
        expect(f.hostLogged(LOG_LEVEL_NOTICE).filter((line) => line.includes("The scan stopped"))).toHaveLength(1);
        expect(showError).toHaveBeenCalledOnce();
    });

    it("fails above the limit when start-up tolerates file failures", async () => {
        // Ordinary Obsidian start-up and the CLI daemon pass `continueOnFileFailure: true`.
        const f = createScan(17, { initialised: false });
        const scanVault = f.registeredScan();

        await expect(scanVault(false, undefined, true)).resolves.toBe(VaultScanResults.FAILED);

        expect(f.isInitialised()).toBe(false);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("keeps the reason among the unresolved errors until a scan gets past the limit", async () => {
        const f = createScan(17);
        const scanVault = f.registeredScan();
        const showError = vi.spyOn(UnresolvedErrorManager.prototype, "showError");
        const reason = expect.stringContaining("the scan stopped instead of recording them as deleted");
        await expect(f.unresolved()).resolves.toEqual([]);

        await expect(scanVault(false)).resolves.toBe(VaultScanResults.FAILED);
        await expect(f.unresolved()).resolves.toEqual([reason]);
        // The notice of the report is the only one: the kept reason is recorded below the notice level.
        expect(f.hostLogged(LOG_LEVEL_NOTICE)).toHaveLength(1);
        expect(showError).toHaveBeenCalledExactlyOnceWith(reason, LOG_LEVEL_INFO);

        await expect(scanVault(false)).resolves.toBe(VaultScanResults.FAILED);
        await expect(f.unresolved()).resolves.toEqual([reason]);

        await expect(scanVault(false, { ignoreOfflineDeletionLimit: true })).resolves.toBe(VaultScanResults.COMPLETED);
        await expect(f.unresolved()).resolves.toEqual([]);
    });

    it("leaves the application not ready when database preparation runs the stopped scan", async () => {
        const f = createScan(17, { initialised: false });
        const scanVault = f.registeredScan();
        const services = f.host.services;
        const preparationHost = {
            services: {
                ...services,
                vault: {
                    ...services.vault,
                    scanVault: (notice: boolean, _suspending: boolean, failure: boolean, options?: VaultScanOptions) =>
                        scanVault(notice, options, failure),
                },
            },
            serviceModules: f.host.serviceModules,
        } as any;

        // The arguments of ordinary Obsidian start-up: no notice, no reopening, file failures tolerated.
        await expect(
            prepareDatabaseForUse(preparationHost, vi.fn<LogFunction>(), {} as any, false, false, false, true, {
                strictContentCheck: false,
            })
        ).resolves.toBe(VaultScanResults.FAILED);

        expect(services.appLifecycle.resetIsReady).toHaveBeenCalledOnce();
        expect(services.appLifecycle.markIsReady).not.toHaveBeenCalled();
        expect(services.databaseEvents.onDatabaseInitialised).not.toHaveBeenCalled();
        expect(services.fileProcessing.commitPendingFileEvents).not.toHaveBeenCalled();
        expect(f.isInitialised()).toBe(false);
    });

    it("marks the store as initialised within the limit, as before", async () => {
        const f = createScan(16, { initialised: false });
        const scanVault = f.registeredScan();

        await expect(scanVault(false)).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.isInitialised()).toBe(true);
    });
});

describe("start-up through the control service, database preparation, and the registered scan", () => {
    useScanTimers();

    /** Wire `ControlService.prepareDatabaseForStartup` to `prepareDatabaseForUse` and the scan which is registered. */
    function createStartup(
        f: ReturnType<typeof createScan>,
        review: (report: OfflineDeletionLimitReport) => boolean | Promise<boolean>
    ) {
        const scanVault = f.registeredScan();
        const services = f.host.services;
        const preparationHost = {
            services: {
                ...services,
                vault: {
                    ...services.vault,
                    scanVault: (notice: boolean, _suspending: boolean, failure: boolean, options?: VaultScanOptions) =>
                        scanVault(notice, options, failure),
                },
            },
            serviceModules: f.host.serviceModules,
        } as any;
        const scans: (VaultScanOptions | undefined)[] = [];
        const initialiseDatabase = vi.fn(
            async (
                showingNotice?: boolean,
                reopenDatabase?: boolean,
                ignoreSuspending?: boolean,
                continueOnFileFailure?: boolean,
                options?: VaultScanOptions
            ) => {
                scans.push(options);
                return await prepareDatabaseForUse(
                    preparationHost,
                    vi.fn<LogFunction>(),
                    {} as any,
                    showingNotice,
                    reopenDatabase,
                    ignoreSuspending,
                    continueOnFileFailure,
                    options
                );
            }
        );
        const reviews: OfflineDeletionLimitReport[] = [];
        class HostControlService extends ControlService {
            protected override async reviewOfflineDeletionsAtStartup(report: OfflineDeletionLimitReport) {
                reviews.push(report);
                return await review(report);
            }
        }
        const service = new HostControlService(services.context, {
            appLifecycleService: { onLoaded: { addHandler: vi.fn() } },
            APIService: { addLog: vi.fn() },
            databaseEventService: { initialiseDatabase },
        } as unknown as ControlServiceDependencies);
        const stopNotices = () =>
            f
                .hostLogged(LOG_LEVEL_NOTICE)
                .filter((line) => line.includes("The scan stopped before reconciling any file."));
        return { service, scans, reviews, stopNotices };
    }

    it("stays stopped and not ready when the host does not confirm", async () => {
        const f = createScan(17, { initialised: false });
        const s = createStartup(f, () => false);

        await expect(s.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

        expect(s.reviews).toEqual([{ paths: f.missingPaths, limit: 16 }]);
        expect(s.scans).toHaveLength(1);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.host.services.appLifecycle.markIsReady).not.toHaveBeenCalled();
        expect(f.isInitialised()).toBe(false);
        expect(s.stopNotices()).toHaveLength(1);
    });

    it("records the confirmed deletions in the scan which follows the confirmation", async () => {
        const f = createScan(17, { initialised: false });
        const s = createStartup(f, () => true);

        await expect(s.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

        expect(s.reviews).toEqual([{ paths: f.missingPaths, limit: 16 }]);
        expect(s.scans.map((options) => options?.ignoreOfflineDeletionLimit)).toEqual([undefined, undefined]);
        expect([...(s.scans[1]?.confirmedOfflineDeletions ?? [])]).toEqual(f.missingPaths);
        expect(f.deletedPaths()).toEqual(f.missingPaths);
        expect(f.host.services.appLifecycle.markIsReady).toHaveBeenCalledOnce();
        expect(f.isInitialised()).toBe(true);
        // The stop is told once: the scan which follows the confirmation does not stop, and clears the kept reason.
        expect(s.stopNotices()).toHaveLength(1);
        await expect(f.unresolved()).resolves.toEqual([]);
    });

    it("does not record a confirmed file which has returned by the next scan", async () => {
        const f = createScan(18);
        const s = createStartup(f, () => {
            f.returnToStorage(f.missingPaths[0]);
            return true;
        });

        await expect(s.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

        // Seventeen of the eighteen confirmed files are still missing, which is above the limit of sixteen.
        expect(s.reviews).toHaveLength(1);
        expect(f.deletedPaths()).toEqual(f.missingPaths.slice(1));
    });

    /** Seventeen files are missing at first. The eighteenth goes missing while a person reviews them. */
    function createStartupWithLaterDeletion(answers: boolean[]) {
        const f = createScan(18);
        const late = f.missingPaths[17];
        f.returnToStorage(late);
        let reviewed = 0;
        const s = createStartup(f, () => {
            if (reviewed++ === 0) f.removeFromStorage(late);
            return answers.shift() ?? false;
        });
        return { f, s };
    }

    it("reviews every file again when one other file is missing by the scan which follows", async () => {
        const { f, s } = createStartupWithLaterDeletion([true, false]);

        await expect(s.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

        // The second review names all eighteen, and nothing is recorded while it is not confirmed.
        expect(s.reviews).toEqual([
            { paths: f.missingPaths.slice(0, 17), limit: 16 },
            { paths: f.missingPaths, limit: 16 },
        ]);
        expect(s.scans).toHaveLength(2);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.host.services.appLifecycle.markIsReady).not.toHaveBeenCalled();
    });

    it("records every file once the file which went missing later is confirmed as well", async () => {
        const { f, s } = createStartupWithLaterDeletion([true, true]);

        await expect(s.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

        expect(s.reviews).toHaveLength(2);
        expect(s.scans).toHaveLength(3);
        expect([...(s.scans[2]?.confirmedOfflineDeletions ?? [])]).toEqual(f.missingPaths);
        expect(f.deletedPaths()).toEqual(f.missingPaths);
    });
});
