import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import type { DatabaseUse } from "@lib/services/base/IService";
import {
    DEFAULT_SETTINGS,
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type EntryDoc,
    type FilePathWithPrefix,
    type MetaEntry,
    type UXFileInfo,
    type UXFileInfoStub,
} from "@lib/common/types";
import { compareMTime, createTextBlob } from "@lib/common/utils";
import { createLiveSyncEventHub } from "@lib/hub/hub";
import type { FileReflectionProvenanceRecord } from "@lib/interfaces/FileReflectionProvenance";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@lib/pouchdb/LiveSyncLocalDB";
import {
    ServiceDatabaseFileAccessBase,
    type ServiceDatabaseFileAccessDependencies,
} from "@lib/serviceModules/ServiceDatabaseFileAccessBase";
import {
    ServiceFileHandlerBase,
    type ServiceFileHandlerDependencies,
} from "@lib/serviceModules/ServiceFileHandlerBase";
import { DatabaseUseNotifier } from "@lib/services/base/DatabaseUseNotifier";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { HeadlessConfirm } from "@lib/services/implements/headless/HeadlessAPIService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import {
    createOfflineDeletionConfirmation,
    FullScanModes,
    getOfflineDeletionLimit,
    isOfflineLocalDeletion,
    OfflineDeletionDecisions,
    processFilePair,
    synchroniseAllFilesBetweenDBandStorage,
    useOfflineScanner,
    VaultScanResults,
    type FullScanOptions,
    type OfflineDeletionDecision,
} from "./offlineScanner";
import {
    captureFileStatus,
    clearOfflineScannerLastSeen,
    flushFileStatus,
    getFileMTimeFromMap,
    loadFileStatus,
    rememberFileMTime,
} from "./offlineScanner/fileStatus";
import { collectOfflineLocalDeletions, countLiveFilePairs } from "./offlineScanner/scan.filePair";
import type { FilePair } from "./offlineScanner/types";

PouchDB.plugin(MemoryAdapter);

const LIVE_PAIRS = 155;
const LAST_SEEN = 2_000_000;
const DOC_MTIME = 1_000_000;
const RETURNED_MTIME = 3_000_000;
const ARRIVED_MTIME = 4_000_000;
const FILE_STATUS_MAP_KEY = "fileStatusMap";
const DEFERRED_DELETIONS_KEY = "offlineDeletionsDeferred";
const DECISIONS = Object.values(OfflineDeletionDecisions);

type Confirmation = NonNullable<FullScanOptions["confirmOfflineDeletions"]>;
/** A confirmation which resolves without a decision, as a host does which did not ask a person. */
const nobodyAsked: Confirmation = async () => undefined;

interface DocOptions {
    deleted?: boolean;
    mtime?: number;
    conflicts?: string[];
    rev?: string;
}

function makeDoc(path: string, options: DocOptions = {}): MetaEntry {
    return {
        _id: path,
        _rev: options.rev ?? "1-a",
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
    /** Live database-only entries without a last-seen record. */
    unseen?: number;
    /** Retained logical deletions without a file. They are compared, but they are not live pairs. */
    deleted?: number;
    /** The number of pairs which hold a storage file or a live database entry. */
    livePairs?: number;
    /** Whether filename case is significant. Last-seen records always use the comparison key. */
    caseSensitive?: boolean;
    /** Paths whose database-to-storage reflection rejects, as when their content is not available yet. */
    failRestore?: (path: string) => boolean;
    /** Observe the moment at which a restoration starts. */
    beforeRestore?: (path: string) => void;
}

/**
 * Build a scan of 155 live pairs unless the layout says otherwise: `candidates` database-only entries whose
 * files an earlier scan saw and `unseen` database-only entries without a last-seen record, padded with conflicted
 * database-only entries, which are live but skipped without I/O. A completed restoration puts the file into
 * storage, so a later listing finds it. Storage and the database are read afresh by every collection. The host's
 * own confirmation is the headless one, which no person answers, until `answerDialogue` supplies a person.
 */
function createScan(candidates: number, layout: ScanLayout = {}) {
    const { unseen = 0, deleted = 0, livePairs = LIVE_PAIRS, caseSensitive = true } = layout;
    const keyOf = (path: string) => (caseSensitive ? path : path.toLowerCase());
    const docs: MetaEntry[] = [];
    let persisted: Record<string, number> = {};
    let deferred: string[] | undefined;
    for (let i = 0; i < livePairs + deleted; i++) {
        const kind =
            i < candidates ? "Missing" : i < candidates + unseen ? "Unseen" : i < livePairs ? "Conflicted" : "Deleted";
        const path = `${kind}-${String(i).padStart(3, "0")}.md`;
        docs.push(
            makeDoc(path, { deleted: kind === "Deleted", conflicts: kind === "Conflicted" ? ["2-b"] : undefined })
        );
        if (kind === "Missing") persisted[keyOf(path)] = LAST_SEEN;
    }
    let deferredFailure: { get?: Error; set?: Error } = {};
    const kvDB = {
        get: vi.fn(async (key: string): Promise<unknown> => {
            if (key === FILE_STATUS_MAP_KEY) return { ...persisted };
            if (key !== DEFERRED_DELETIONS_KEY) return undefined;
            if (deferredFailure.get) throw deferredFailure.get;
            return deferred ? [...deferred] : undefined;
        }),
        set: vi.fn(async (key: string, value: unknown) => {
            if (key === FILE_STATUS_MAP_KEY) persisted = { ...(value as Record<string, number>) };
            if (key !== DEFERRED_DELETIONS_KEY) return;
            if (deferredFailure.set) throw deferredFailure.set;
            deferred = [...(value as string[])];
        }),
    };
    const storageFiles: UXFileInfoStub[] = [];
    const storageAccess = {
        getFiles: vi.fn(async () => [...storageFiles]),
        restoreState: vi.fn(async () => {}),
    };
    const restoredPaths: string[] = [];
    const fileHandler = {
        deleteFileFromDB: vi.fn(async (_path: string) => true),
        reflectDatabaseEntry: vi.fn(async (entry: MetaEntry, _file?: unknown, _force?: boolean) => {
            layout.beforeRestore?.(entry.path);
            if (layout.failRestore?.(entry.path)) {
                throw new Error("content unavailable");
            }
            storageFiles.push(makeStub(entry.path, entry.mtime));
            restoredPaths.push(entry.path);
            return { status: "completed" as const };
        }),
        tryRecordUntrackedFileRevision: vi.fn(async () => true),
        storeFileToDB: vi.fn(async (_file: UXFileInfoStub) => true),
    };
    const makeConnection = () => ({
        findAllNormalDocs: vi.fn(async function* () {
            yield* docs;
        }),
    });
    const availability = { ready: true };
    const use: DatabaseUse = {
        isCurrent: () => true,
        runWhenReady: async (operation) =>
            availability.ready ? { ready: true, value: await operation() } : { ready: false },
    };
    const connection = makeConnection();
    const database = { localDatabase: connection, localDatabaseDirect: connection, readiness: { capture: () => use } };
    const confirm = new HeadlessConfirm();
    const host = {
        services: {
            context: createServiceContext(),
            API: { confirm, addLog: vi.fn() },
            appLifecycle: { getUnresolvedMessages: { addHandler: vi.fn() } },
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
            fileProcessing: {},
            database,
            keyValueDB: { kvDB },
        },
        serviceModules: { storageAccess, fileHandler },
    } as any;
    const log = vi.fn<LogFunction>();
    const pathsOf = (kind: string) => docs.filter((doc) => doc.path.startsWith(`${kind}-`)).map((doc) => doc.path);
    const candidatePaths = pathsOf("Missing");
    const scan = async (options: Partial<FullScanOptions> = {}) => {
        const result = await synchroniseAllFilesBetweenDBandStorage(host, log, {} as any, {
            mode: FullScanModes.NEWER_WINS,
            ...options,
        });
        await vi.runAllTimersAsync();
        return result;
    };
    return {
        host,
        docs,
        kvDB,
        storageAccess,
        fileHandler,
        connection,
        availability,
        confirm,
        log,
        candidatePaths,
        unseenPaths: pathsOf("Unseen"),
        restoredPaths,
        scan,
        /** The stored last-seen records. */
        persisted: () => persisted,
        /** The stored comparison keys of the candidates which a person left for later, in order. */
        deferred: () => [...(deferred ?? [])].sort(),
        /** Make the store reject reads or writes of that list. */
        failDeferredList: (failure: { get?: Error; set?: Error }) => {
            deferredFailure = failure;
        },
        /** The records which the given paths have when each was last seen at `mtime`. */
        recordsOf: (paths: readonly string[], mtime: number) =>
            Object.fromEntries(paths.map((path) => [keyOf(path), mtime])),
        /** The comparison keys of the given paths, in order. */
        keysOf: (paths: readonly string[]) => paths.map(keyOf).sort(),
        deletedPaths: () => fileHandler.deleteFileFromDB.mock.calls.map(([path]) => path).sort(),
        /** The storage files which the scan stored into the database. */
        storedPaths: () => fileHandler.storeFileToDB.mock.calls.map(([file]) => file.path as string).sort(),
        /** Let a person answer the host's own dialogue by choosing a button, or by dismissing it with `false`. */
        answerDialogue: (choose: (buttons: readonly string[]) => string | false) => {
            const ask = vi.fn(async (_message: string, buttons: readonly string[], _opt: unknown) => choose(buttons));
            host.services.API.confirm = { askSelectStringDialogue: ask };
            return ask;
        },
        /** Put a file back into storage, as a finished download or a copied backup does. */
        returnToStorage: (path: string) => storageFiles.push(makeStub(path, RETURNED_MTIME)),
        /** Take a file out of storage again, as a deletion while the application is not running does. */
        removeFromStorage: (path: string) => {
            const at = storageFiles.findIndex((file) => file.path === path);
            storageFiles.splice(at, 1);
        },
        /** Replace an entry by a later revision, as replication from another device does. */
        replaceDoc: (path: string, options: DocOptions = {}) => {
            docs[docs.findIndex((doc) => doc.path === path)] = makeDoc(path, { rev: "2-b", ...options });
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

describe("offline deletion limit", () => {
    useScanTimers();

    it("allows ten deletions or a tenth of the live pairs, whichever is larger", () => {
        expect(getOfflineDeletionLimit(0)).toBe(10);
        expect(getOfflineDeletionLimit(100)).toBe(10);
        expect(getOfflineDeletionLimit(155)).toBe(16);
        expect(getOfflineDeletionLimit(1000)).toBe(100);
    });

    it("counts every pair except a logical deletion without a file", () => {
        const file = makeStub("note.md");
        expect(
            countLiveFilePairs([
                { file, doc: makeDoc("both.md") },
                { file, doc: undefined },
                { file: undefined, doc: makeDoc("database-only.md") },
                { file, doc: makeDoc("both-deleted.md", { deleted: true }) },
                { file: undefined, doc: makeDoc("database-only-deleted.md", { deleted: true }) },
            ])
        ).toBe(4);
        expect(countLiveFilePairs([])).toBe(0);
    });

    it("records sixteen of 155 offline deletions without asking", async () => {
        const f = createScan(16);
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.LATER);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.persisted()).toEqual({});
        // Without a question, storage and the database are collected once.
        expect(f.storageAccess.getFiles).toHaveBeenCalledOnce();
        expect(f.connection.findAllNormalDocs).toHaveBeenCalledOnce();
    });

    it("asks before recording seventeen and deletes the counted paths when confirmed", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.DELETE);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        // The applied deletions are exactly the planned candidates.
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({});
    });

    it("does not let retained logical deletions raise the limit", async () => {
        // Sixteen live entries and 139 logical deletions: 155 compared pairs, of which sixteen are live.
        const f = createScan(16, { livePairs: 16, deleted: 139 });
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.LATER);

        await f.scan({ confirmOfflineDeletions });

        expect(f.docs).toHaveLength(155);
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 10);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("keeps a deletion which appears after the decision", async () => {
        const f = createScan(17, { unseen: 1 });
        const [uncounted] = f.unseenPaths;
        f.fileHandler.deleteFileFromDB.mockImplementation(async () => {
            // A record written while the scan is deleting turns this entry into a deletion which nothing counted.
            rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), uncounted, LAST_SEEN);
            return true;
        });

        await f.scan({ confirmOfflineDeletions: async () => OfflineDeletionDecisions.DELETE });

        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({ [uncounted]: LAST_SEEN });
    });

    it("restores the files and records the database times when asked to restore", async () => {
        const f = createScan(17);

        await f.scan({ confirmOfflineDeletions: async () => OfflineDeletionDecisions.RESTORE });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(17);
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, DOC_MTIME));
    });

    it.each([
        { name: "the host chooses later", confirm: async () => OfflineDeletionDecisions.LATER, collections: 2 },
        { name: "the host cannot ask", confirm: undefined, collections: 1 },
        {
            name: "the question fails",
            confirm: async (): Promise<typeof OfflineDeletionDecisions.DELETE> => {
                throw new Error("dialogue unavailable");
            },
            collections: 2,
        },
        { name: "the answer is unrecognised", confirm: async () => "everything" as never, collections: 2 },
        { name: "nobody was asked", confirm: nobodyAsked, collections: 2 },
    ])("keeps the files and their last-seen records when $name", async ({ confirm, collections }) => {
        const f = createScan(17);

        await f.scan({ confirmOfflineDeletions: confirm });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        // The pairs are collected again exactly when the confirmation was called, whatever came of it.
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(collections);
        expect(f.connection.findAllNormalDocs).toHaveBeenCalledTimes(collections);
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining("17 files missing from storage"), LOG_LEVEL_NOTICE);
        expect(f.log).toHaveBeenCalledWith(
            `Offline deletion kept for a later scan: ${f.candidatePaths[0]}`,
            LOG_LEVEL_VERBOSE
        );
    });

    it("keeps the files when a headless host answers with the default action", async () => {
        const f = createScan(17);
        const ask = vi.spyOn(f.confirm, "askSelectStringDialogue");

        await f.scan({ confirmOfflineDeletions: createOfflineDeletionConfirmation(f.host) });

        expect(ask).toHaveBeenCalledOnce();
        const [, buttons, opt] = ask.mock.calls[0];
        expect(opt.defaultAction).toBe(buttons[0]);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
    });

    it("asks through the scan which useOfflineScanner registers", async () => {
        const f = createScan(17);
        const ask = f.answerDialogue((buttons) => buttons[1]);
        useOfflineScanner(f.host);
        const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;

        await expect(scanVault(false)).resolves.toBe(VaultScanResults.COMPLETED);
        await vi.runAllTimersAsync();

        expect(ask).toHaveBeenCalledOnce();
        expect(ask.mock.calls[0][0]).toContain(f.candidatePaths[0]);
        expect(f.restoredPaths.sort()).toEqual(f.candidatePaths);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("uses the comparison key when filename case is not significant", async () => {
        const f = createScan(17, { caseSensitive: false });
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.DELETE);

        await f.scan({ confirmOfflineDeletions });

        // The records are stored under folded keys, while the question and the deletions use each entry's spelling.
        expect(Object.keys(f.recordsOf(f.candidatePaths, LAST_SEEN))).not.toEqual(f.candidatePaths);
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.persisted()).toEqual({});
    });
});

describe("a confirmed restoration of offline deletions", () => {
    useScanTimers();

    const restore = async () => OfflineDeletionDecisions.RESTORE;

    it("forgets the records in the store before the first file is restored", async () => {
        let storedAtFirstRestore: Record<string, number> | undefined;
        const f = createScan(17, {
            beforeRestore: () => {
                storedAtFirstRestore ??= { ...f.persisted() };
            },
        });

        await f.scan({ confirmOfflineDeletions: restore });

        expect(storedAtFirstRestore).toEqual({});
    });

    it("does not delete a file whose restoration failed when a later scan finds fewer candidates", async () => {
        const f = createScan(17, { failRestore: (path) => failing.has(path) });
        const failing = new Set<string>(f.candidatePaths.slice(0, 5));
        const restored = f.candidatePaths.slice(5);

        await expect(f.scan({ confirmOfflineDeletions: restore, continueOnFileFailure: true })).resolves.toBe(
            VaultScanResults.COMPLETED_WITH_FILE_FAILURES
        );

        expect(f.restoredPaths.sort()).toEqual(restored);
        expect(f.persisted()).toEqual(f.recordsOf(restored, DOC_MTIME));

        // The next start. Five missing files are fewer than the limit of sixteen, so nobody would be asked.
        const second = vi.fn(restore);
        await f.scan({ confirmOfflineDeletions: second, continueOnFileFailure: true });

        expect(second).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        // They are ordinary database-only entries now, so the scan tried to restore them again.
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(17 + 5);
    });

    it("restores a file whose restoration failed when the host retries it as a standalone pair", async () => {
        const f = createScan(17, { failRestore: (path) => failing.has(path) });
        const failing = new Set<string>([f.candidatePaths[0]]);
        const retained: string[] = [];

        await f.scan({
            confirmOfflineDeletions: restore,
            continueOnFileFailure: true,
            onReflectionFailed: (target) => void retained.push(target.documentId),
        });
        expect(retained).toEqual([f.candidatePaths[0]]);

        // The host retries the retained failure with the current absence, outside any scan.
        failing.clear();
        await processFilePair(f.host, f.log, { file: undefined, doc: f.docs[0] }, { mode: FullScanModes.NEWER_WINS });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.restoredPaths.sort()).toEqual(f.candidatePaths);
    });

    it("restores the remaining files when the connection is replaced during the restoration", async () => {
        let restorations = 0;
        const f = createScan(17, {
            beforeRestore: () => {
                if (++restorations === 8) f.replaceConnection();
            },
        });
        const confirmOfflineDeletions = vi.fn(restore);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The repeated collection finds no candidate, because the answer was recorded before the first attempt.
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect([...new Set(f.restoredPaths)].sort()).toEqual(f.candidatePaths);
    });

    it("leaves a file for a later scan when another operation observes it again after the answer", async () => {
        const f = createScan(17, {
            beforeRestore: () => {
                // A standalone pair, for example, sees the file of the last candidate while the scan is restoring.
                rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), observedAgain, RETURNED_MTIME);
            },
        });
        const observedAgain = f.candidatePaths[16];

        await f.scan({ confirmOfflineDeletions: restore });

        // The stale pair is neither restored over the observed file nor recorded as a deletion.
        expect(f.restoredPaths.sort()).toEqual(f.candidatePaths.slice(0, 16));
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()[observedAgain]).toBe(RETURNED_MTIME);
    });

    it("uses the comparison key when filename case is not significant", async () => {
        const f = createScan(17, { caseSensitive: false, failRestore: (path) => path === f.candidatePaths[0] });

        await f.scan({ confirmOfflineDeletions: restore, continueOnFileFailure: true });

        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths.slice(1), DOC_MTIME));
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("keeps the files for a later scan when the answer cannot be recorded", async () => {
        const f = createScan(17);
        const failure = new Error("store is full");
        f.kvDB.set.mockRejectedValueOnce(failure);
        const confirmOfflineDeletions = vi.fn(restore);

        await f.scan({ confirmOfflineDeletions });

        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("restore 17 files missing from storage could not be recorded"),
            LOG_LEVEL_NOTICE
        );
        expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);
        expect(f.log).toHaveBeenCalledWith(
            `Offline deletion kept for a later scan: ${f.candidatePaths[0]}`,
            LOG_LEVEL_VERBOSE
        );
        // The records are back in place.
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
    });

    it("restores the files in the next scan when the answer could not be recorded, instead of deciding by number", async () => {
        const f = createScan(17);
        const [returned, ...missing] = f.candidatePaths;
        f.kvDB.set.mockRejectedValueOnce(new Error("store is full"));
        const confirmOfflineDeletions = vi.fn(restore);
        await f.scan({ confirmOfflineDeletions });
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();

        // Sixteen files are within the limit, and no list names them. The person asked for a restoration, and
        // that answer is still in force because nothing could record it.
        f.returnToStorage(returned);
        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.restoredPaths.sort()).toEqual(missing);
    });

    it("keeps the files when the last-seen store is replaced before the answer is recorded", async () => {
        const f = createScan(17);
        const replacement = { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) };

        await f.scan({
            confirmOfflineDeletions: async () => {
                // A reset selects another store while the host is asking; the captured one is no longer written.
                f.host.services.keyValueDB.kvDB = replacement;
                return OfflineDeletionDecisions.RESTORE;
            },
        });

        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining("could not be recorded"), LOG_LEVEL_NOTICE);
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(replacement.set).not.toHaveBeenCalled();
    });

    it("puts the records back and stops when the database becomes unavailable before the answer is recorded", async () => {
        const f = createScan(17);
        const status = captureFileStatus(f.host.services.keyValueDB);

        const result = await f.scan({
            confirmOfflineDeletions: async () => {
                // The pairs are still collected again; the database is lost before the records are written.
                f.connection.findAllNormalDocs.mockImplementationOnce(async function* () {
                    yield* f.docs;
                    f.availability.ready = false;
                });
                return OfflineDeletionDecisions.RESTORE;
            },
        });

        expect(result).toBe(VaultScanResults.FAILED);
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
        for (const path of f.candidatePaths) expect(getFileMTimeFromMap(status, path)).toBe(LAST_SEEN);
        // The interruption ends the attempt; it is not reported as an answer which was kept for later.
        expect(f.log).not.toHaveBeenCalledWith(expect.anything(), LOG_LEVEL_NOTICE);
    });
});

describe("pairs collected again once the host has been asked", () => {
    useScanTimers();

    it.each(DECISIONS)("collects storage and the database again after the answer %s", async (decision) => {
        const f = createScan(17);

        await f.scan({ confirmOfflineDeletions: async () => decision });

        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(f.connection.findAllNormalDocs).toHaveBeenCalledTimes(2);
    });

    it.each(DECISIONS)(
        "does not overwrite a file which returned beside an entry outside the question after the answer %s",
        async (decision) => {
            // An entry without a last-seen record is no candidate: a scan restores it by a forced reflection.
            const f = createScan(17, { unseen: 1 });
            const [outside] = f.unseenPaths;

            await f.scan({
                confirmOfflineDeletions: async () => {
                    f.returnToStorage(outside);
                    return decision;
                },
            });

            expect(f.restoredPaths).not.toContain(outside);
            // The returned file is newer than its entry, so the ordinary comparison stores it.
            expect(f.storedPaths()).toEqual([outside]);
            expect(f.persisted()[outside]).toBe(RETURNED_MTIME);
            // The question did not name it, so it is not reported as a deletion which was withdrawn.
            expect(f.log).not.toHaveBeenCalledWith(expect.stringContaining("returned to storage"), LOG_LEVEL_INFO);
        }
    );

    it("does not delete a candidate whose revision changed while the host was asking", async () => {
        const f = createScan(17);
        const [newer, covered, ...unchanged] = f.candidatePaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                // Replication stores revisions from another device; their reflection has not reached storage.
                f.replaceDoc(newer, { mtime: ARRIVED_MTIME });
                f.replaceDoc(covered);
                return OfflineDeletionDecisions.DELETE;
            },
        });

        expect(f.deletedPaths()).toEqual(unchanged);
        expect(f.log).toHaveBeenCalledWith("Offline deletions above the limit of 16: delete 15 files", LOG_LEVEL_INFO);
        // A revision newer than the last-seen record is not a deletion, so the scan restores it.
        expect(f.restoredPaths).toEqual([newer]);
        // A revision which the record still covers stays a candidate, at a revision which the question did not name.
        expect(f.persisted()).toEqual({
            ...f.recordsOf([newer], ARRIVED_MTIME),
            ...f.recordsOf([covered], LAST_SEEN),
        });
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("1 offline deletions changed or appeared"),
            LOG_LEVEL_INFO
        );
        expect(f.log).toHaveBeenCalledWith(`Offline deletion kept for a later scan: ${covered}`, LOG_LEVEL_VERBOSE);
    });

    it("does not restore a candidate whose revision changed while the host was asking, unless it is newer", async () => {
        const f = createScan(17);
        const [newer, covered, ...unchanged] = f.candidatePaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                f.replaceDoc(newer, { mtime: ARRIVED_MTIME });
                f.replaceDoc(covered);
                return OfflineDeletionDecisions.RESTORE;
            },
        });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.restoredPaths.sort()).toEqual([newer, ...unchanged]);
        // The changed candidate keeps its record, so a later scan decides about it again.
        expect(f.persisted()).toEqual({
            ...f.recordsOf([newer], ARRIVED_MTIME),
            ...f.recordsOf([covered], LAST_SEEN),
            ...f.recordsOf(unchanged, DOC_MTIME),
        });
    });

    it("keeps a deletion which appears while the host is asking", async () => {
        const f = createScan(17, { unseen: 1 });
        const [uncounted] = f.unseenPaths;
        const confirmOfflineDeletions = vi.fn(async () => {
            // A record written meanwhile turns this entry into a deletion which the question did not name.
            rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), uncounted, LAST_SEEN);
            return OfflineDeletionDecisions.DELETE;
        });

        await f.scan({ confirmOfflineDeletions });

        // Eighteen candidates are still above the limit, but the second collection does not ask again.
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({ [uncounted]: LAST_SEEN });
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("1 offline deletions changed or appeared"),
            LOG_LEVEL_INFO
        );
        expect(f.log).toHaveBeenCalledWith(`Offline deletion kept for a later scan: ${uncounted}`, LOG_LEVEL_VERBOSE);
    });

    it("keeps a candidate whose entry carries no revision, because the question cannot be matched to it", async () => {
        const f = createScan(17);
        for (const doc of f.docs) delete doc._rev;

        await f.scan({ confirmOfflineDeletions: async () => OfflineDeletionDecisions.DELETE });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
    });

    it("plans deletion recovery from the pairs which were collected after the answer", async () => {
        const f = createScan(17);
        const [deletedElsewhere, ...others] = f.candidatePaths;
        const recoverDatabaseDeletion = vi.fn(async (_doc: MetaEntry, _cleanupOnly?: boolean) => ({
            status: "applied",
            file: "absent",
            provenance: "cleared",
            reason: "completed",
        }));
        Object.assign(f.fileHandler, {
            supportsDeletionRecovery: () => true,
            listDeletionRecoveryPaths: vi.fn(async () => []),
            recoverDatabaseDeletion,
        });

        await f.scan({
            confirmOfflineDeletions: async () => {
                // Another device's deletion of one candidate arrives while the host is asking.
                f.replaceDoc(deletedElsewhere, { deleted: true });
                return OfflineDeletionDecisions.DELETE;
            },
        });

        // The entry is now a retained deletion whose record survives, which is cleanup for deletion recovery.
        expect(recoverDatabaseDeletion).toHaveBeenCalledExactlyOnceWith(f.docs[0], true);
        expect(f.deletedPaths()).toEqual(others);
        expect(f.persisted()).toEqual({});
    });

    it.each(DECISIONS)(
        "applies nothing when the pairs cannot be collected again after the answer %s",
        async (decision) => {
            const f = createScan(17);
            const failure = new Error("storage unavailable");

            await expect(
                f.scan({
                    confirmOfflineDeletions: async () => {
                        f.storageAccess.getFiles.mockRejectedValueOnce(failure);
                        return decision;
                    },
                })
            ).rejects.toBe(failure);

            expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
            expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
            expect(f.kvDB.set).not.toHaveBeenCalled();
            expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
        }
    );

    it("lets the next scan apply the answer when the pairs could not be collected again", async () => {
        const f = createScan(17);
        const [returned, ...missing] = f.candidatePaths;
        const failure = new Error("storage unavailable");
        const confirmOfflineDeletions = vi.fn(async () => {
            f.storageAccess.getFiles.mockRejectedValueOnce(failure);
            return OfflineDeletionDecisions.RESTORE;
        });
        await expect(f.scan({ confirmOfflineDeletions })).rejects.toBe(failure);

        // Sixteen files are within the limit. The person asked for a restoration, and that answer is still in force.
        f.returnToStorage(returned);
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.restoredPaths.sort()).toEqual(missing);
    });

    it("stops before applying the answer when the database becomes unavailable while the host is asking", async () => {
        const f = createScan(17);

        const result = await f.scan({
            confirmOfflineDeletions: async () => {
                f.availability.ready = false;
                return OfflineDeletionDecisions.DELETE;
            },
        });

        expect(result).toBe(VaultScanResults.FAILED);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
    });

    it("applies the answer which a person gave when the collection is repeated after a connection replacement", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi.fn(async () => {
            // Recovery replaces the connection while the dialogue is open, as a resumed mobile application does.
            f.replaceConnection();
            return OfflineDeletionDecisions.DELETE;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The attempt is discarded and repeated, but the person is not asked a second time.
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(3);
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("keeps a person's later through a repeated collection without asking again", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi.fn(async () => {
            f.replaceConnection();
            return OfflineDeletionDecisions.LATER;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("applies an answer from an earlier attempt only to the entries which the question named", async () => {
        const f = createScan(17);
        const [changed, ...unchanged] = f.candidatePaths;
        const confirmOfflineDeletions = vi.fn(async () => {
            f.replaceConnection();
            // A revision from another device arrives as well; the record still covers it.
            f.replaceDoc(changed);
            return OfflineDeletionDecisions.DELETE;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(unchanged);
        expect(f.deferred()).toEqual(f.keysOf([changed]));
    });

    it("asks again after a connection replacement when nobody answered the first question", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi
            .fn<NonNullable<FullScanOptions["confirmOfflineDeletions"]>>()
            .mockImplementationOnce(async () => {
                f.replaceConnection();
                // An unattended host resolves to no decision.
                return undefined;
            })
            .mockImplementation(async () => OfflineDeletionDecisions.DELETE);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("asks again in the next scan call, which keeps nothing from the one before", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.LATER);
        await f.scan({ confirmOfflineDeletions });

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        // The second answer leaves the list as it is stored, so nothing had to be written. That counts as
        // recorded too, and the third scan asks as well.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(3);
    });

    it.each([
        { answer: "delete", button: 2 },
        { answer: "later", button: 0 },
    ])(
        "applies the answer $answer once through the scan which useOfflineScanner registers when the connection is replaced",
        async ({ answer, button }) => {
            const f = createScan(17);
            const ask = f.answerDialogue((buttons) => {
                // Recovery replaces the connection each time the dialogue is open.
                f.replaceConnection();
                return buttons[button];
            });
            useOfflineScanner(f.host);
            const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;

            // This is the scan which a host runs at start-up, so the answer has to reach its repeated attempt too.
            await expect(scanVault(false)).resolves.toBe(VaultScanResults.COMPLETED);
            await vi.runAllTimersAsync();

            expect(ask).toHaveBeenCalledOnce();
            expect(f.deletedPaths()).toEqual(answer === "delete" ? f.candidatePaths : []);
            expect(f.deferred()).toEqual(answer === "later" ? f.keysOf(f.candidatePaths) : []);
        }
    );

    it.each([OfflineDeletionDecisions.DELETE, OfflineDeletionDecisions.RESTORE, OfflineDeletionDecisions.LATER])(
        "applies the answer %s when the connection is replaced before the question and again while the host is asking",
        async (decision) => {
            const f = createScan(17);
            // The first attempt loses its connection while it lists storage, before anybody is asked.
            f.storageAccess.getFiles.mockImplementationOnce(async () => {
                f.replaceConnection();
                return [];
            });
            const confirmOfflineDeletions = vi.fn(async () => {
                // The repeated attempt asks, and loses its connection while the dialogue is open.
                f.replaceConnection();
                return decision;
            });

            // Both attempts of the scan are used up after the person has answered. A third one applies the answer.
            await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

            expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
            expect(f.deletedPaths()).toEqual(decision === OfflineDeletionDecisions.DELETE ? f.candidatePaths : []);
            expect(f.restoredPaths.sort()).toEqual(
                decision === OfflineDeletionDecisions.RESTORE ? f.candidatePaths : []
            );
            expect(f.deferred()).toEqual(decision === OfflineDeletionDecisions.LATER ? f.keysOf(f.candidatePaths) : []);
        }
    );

    it("repeats the scan which useOfflineScanner registers once more to apply an answer", async () => {
        const f = createScan(17);
        f.storageAccess.getFiles.mockImplementationOnce(async () => {
            f.replaceConnection();
            return [];
        });
        const ask = f.answerDialogue((buttons) => {
            f.replaceConnection();
            return buttons[2];
        });
        useOfflineScanner(f.host);
        const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;

        await expect(scanVault(false)).resolves.toBe(VaultScanResults.COMPLETED);
        await vi.runAllTimersAsync();

        expect(ask).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("does not repeat the attempt a third time once the answer has been applied", async () => {
        const replacedAfterListing = new Set<number>();
        const f = createScan(17, {
            beforeRestore: () => {
                // The connection is replaced during the first restoration of the first attempt and of the second.
                const listings = f.storageAccess.getFiles.mock.calls.length;
                if (listings <= 3 && !replacedAfterListing.has(listings)) {
                    replacedAfterListing.add(listings);
                    f.replaceConnection();
                }
            },
        });
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.RESTORE);

        // Each attempt had applied the answer before it was discarded, so no answer waits for a third attempt.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(3);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("asks again in the next scan call after a repeated attempt has applied the answer", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi
            .fn<NonNullable<FullScanOptions["confirmOfflineDeletions"]>>()
            .mockImplementationOnce(async () => {
                f.replaceConnection();
                return OfflineDeletionDecisions.LATER;
            })
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();

        // The answer was applied and its scan call has ended, so it is no longer in force.
        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
    });

    it("asks again in the next call of the scan which useOfflineScanner registers", async () => {
        const f = createScan(17);
        const ask = f.answerDialogue((buttons) => buttons[0]);
        useOfflineScanner(f.host);
        const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;
        await scanVault(false);
        await vi.runAllTimersAsync();

        await scanVault(false);
        await vi.runAllTimersAsync();

        expect(ask).toHaveBeenCalledTimes(2);
    });

    it("lists nothing after a restoration which a repeated attempt had to finish", async () => {
        let restorations = 0;
        const f = createScan(17, {
            beforeRestore: () => {
                if (++restorations === 8) f.replaceConnection();
            },
        });
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.RESTORE);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect([...new Set(f.restoredPaths)].sort()).toEqual(f.candidatePaths);
        // The first attempt forgot the records, so the entries which it had not reached are ordinary restorations
        // in the repeated attempt. Nobody has to be asked about them again.
        expect(f.deferred()).toEqual([]);
    });

    it("lets the next scan call apply an answer which no attempt of its own call could apply", async () => {
        const f = createScan(17);
        const [returned, ...missing] = f.candidatePaths;
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            // The connection is replaced before the question, and again when the third attempt collects.
            if (++listings === 1 || listings === 4) f.replaceConnection();
            return await list();
        });
        const confirmOfflineDeletions = vi.fn(async () => {
            // The second attempt asks, and loses its connection while the dialogue is open.
            f.replaceConnection();
            return OfflineDeletionDecisions.LATER;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(listings).toBe(4);
        expect(f.deferred()).toEqual([]);

        // Sixteen files are within the limit, and the list names none of them. The person has answered about them
        // all the same, so the next scan applies that answer instead of deciding by number.
        f.returnToStorage(returned);
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(missing));

        // The answer has been applied, and the scan after that is requested later than the answer, so it asks.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
    });

    it("ends a scan call which nobody answered after its second replaced attempt, although an answer waits", async () => {
        const f = createScan(17);
        const failure = new Error("storage unavailable");
        const confirmOfflineDeletions = vi.fn(async () => {
            f.storageAccess.getFiles.mockRejectedValueOnce(failure);
            return OfflineDeletionDecisions.DELETE;
        });
        // The answer of this call waits, because its second collection failed.
        await expect(f.scan({ confirmOfflineDeletions })).rejects.toBe(failure);
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            if (++listings <= 2) f.replaceConnection();
            return await list();
        });

        // The further attempt belongs to the scan call which was given the answer. Any other call ends as usual.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);

        expect(listings).toBe(2);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("does not carry the answer to another key-value store which holds the same records", async () => {
        const f = createScan(17);
        // Another store object with the records of the first one.
        const records = { ...f.persisted() };
        const otherStore = {
            get: vi.fn(async (key: string) => (key === FILE_STATUS_MAP_KEY ? { ...records } : undefined)),
            set: vi.fn(async () => {}),
        };
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => {
                f.replaceConnection();
                f.host.services.keyValueDB.kvDB = otherStore;
                return OfflineDeletionDecisions.DELETE;
            })
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The answer belongs to the first store. The repeated attempt reads the other one, finds seventeen
        // candidates there, and has to ask about them.
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("logs the repeated attempt of the asking call without a notice", async () => {
        const f = createScan(17);
        const inForce = expect.stringContaining("is in force; it is applied without asking again: delete.");
        const confirmOfflineDeletions = vi.fn(async () => {
            f.replaceConnection();
            return OfflineDeletionDecisions.DELETE;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The person has just answered this scan call, so its repetition needs no notice.
        expect(f.log).toHaveBeenCalledWith(inForce, LOG_LEVEL_INFO);
        expect(f.log).not.toHaveBeenCalledWith(inForce, LOG_LEVEL_NOTICE);
    });

    it("tells a person when a scan other than the asking call applies the answer", async () => {
        const f = createScan(17);
        const inForce = expect.stringContaining("is in force; it is applied without asking again: delete.");
        const failure = new Error("storage unavailable");
        const confirmOfflineDeletions = vi.fn(async () => {
            f.storageAccess.getFiles.mockRejectedValueOnce(failure);
            return OfflineDeletionDecisions.DELETE;
        });
        await expect(f.scan({ confirmOfflineDeletions })).rejects.toBe(failure);
        f.log.mockClear();

        // Some time later another scan applies the answer. No dialogue shows that, so a notice does.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.log).toHaveBeenCalledWith(inForce, LOG_LEVEL_NOTICE);
    });
});

describe("an answer about offline deletions and other scan calls", () => {
    useScanTimers();

    /** Let the pending promise chains advance without firing the scan's timers. */
    const settle = async () => {
        for (let i = 0; i < 20; i++) {
            await vi.advanceTimersByTimeAsync(1);
            for (let j = 0; j < 50; j++) await Promise.resolve();
        }
    };
    type Scan = ReturnType<typeof createScan>;
    const scanWith = (f: Scan, confirmOfflineDeletions: Confirmation) =>
        synchroniseAllFilesBetweenDBandStorage(f.host, f.log, {} as any, {
            mode: FullScanModes.NEWER_WINS,
            confirmOfflineDeletions,
        });
    /** A question which stays open until the test answers it. */
    const openQuestion = () => {
        let settleQuestion!: (decision: OfflineDeletionDecision) => void;
        const confirm = vi.fn<Confirmation>(() => new Promise((resolve) => (settleQuestion = resolve)));
        return { confirm, answer: (decision: OfflineDeletionDecision) => settleQuestion(decision) };
    };
    /** Record a deletion in the listed documents, as the database does. */
    const recordDeletions = (f: Scan) =>
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            f.replaceDoc(path, { deleted: true });
            return true;
        });

    it.each(DECISIONS)(
        "lets a scan call which runs before the attempt is repeated apply the answer %s instead of asking",
        async (decision) => {
            const f = createScan(17);
            recordDeletions(f);
            const [returned, ...missing] = f.candidatePaths;
            const first = openQuestion();
            // The second call would be given another answer, if it asked.
            const confirmSecond = vi.fn<Confirmation>(async () =>
                decision === OfflineDeletionDecisions.DELETE
                    ? OfflineDeletionDecisions.LATER
                    : OfflineDeletionDecisions.DELETE
            );

            const firstScan = scanWith(f, first.confirm);
            await settle();
            expect(first.confirm).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
            // Recovery replaces the connection while the dialogue is open, and another scan call queues.
            f.replaceConnection();
            const secondScan = scanWith(f, confirmSecond);
            await settle();
            // One of the seventeen files returns, for example because the vault folder is still being restored.
            f.returnToStorage(returned);
            first.answer(decision);
            await expect(Promise.all([firstScan, secondScan])).resolves.toEqual([
                VaultScanResults.COMPLETED,
                VaultScanResults.COMPLETED,
            ]);
            await vi.runAllTimersAsync();

            // The first call's attempt was discarded with the answer, and the second call ran before it was
            // repeated. Sixteen files are within the limit, but a person has answered about them: nobody is asked
            // again, and nothing is decided by number.
            expect(first.confirm).toHaveBeenCalledOnce();
            expect(confirmSecond).not.toHaveBeenCalled();
            expect(f.deletedPaths()).toEqual(decision === OfflineDeletionDecisions.DELETE ? missing : []);
            expect([...new Set(f.restoredPaths)].sort()).toEqual(
                decision === OfflineDeletionDecisions.RESTORE ? missing : []
            );
            expect(f.deferred()).toEqual(decision === OfflineDeletionDecisions.LATER ? f.keysOf(missing) : []);
        }
    );

    it("asks once when the scan which useOfflineScanner registers is called again while its dialogue is open", async () => {
        const f = createScan(17);
        recordDeletions(f);
        const [returned, ...missing] = f.candidatePaths;
        let chooseButton!: (button: string) => void;
        let buttonsShown: readonly string[] = [];
        const ask = vi.fn(
            (_message: string, buttons: readonly string[], _opt: unknown) =>
                new Promise<string>((resolve) => {
                    buttonsShown = buttons;
                    chooseButton = resolve;
                })
        );
        f.host.services.API.confirm = { askSelectStringDialogue: ask };
        useOfflineScanner(f.host);
        const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;

        const startUp = scanVault(false) as Promise<unknown>;
        await settle();
        expect(ask).toHaveBeenCalledOnce();
        f.replaceConnection();
        // For example the command which scans storage and the database again.
        const again = scanVault(true) as Promise<unknown>;
        await settle();
        f.returnToStorage(returned);
        // The person decides later.
        chooseButton(buttonsShown[0]);
        await expect(Promise.all([startUp, again])).resolves.toEqual([
            VaultScanResults.COMPLETED,
            VaultScanResults.COMPLETED,
        ]);
        await vi.runAllTimersAsync();

        expect(ask).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(missing));
    });

    it("lets a scan call which cannot ask apply the person's answer, whatever the number of deletions", async () => {
        const f = createScan(40);
        recordDeletions(f);
        const first = openQuestion();

        const firstScan = scanWith(f, first.confirm);
        await settle();
        f.replaceConnection();
        // A scan without the confirmation. By itself it would keep forty candidates, which exceed the limit.
        const secondScan = synchroniseAllFilesBetweenDBandStorage(f.host, f.log, {} as any, {
            mode: FullScanModes.NEWER_WINS,
        });
        await settle();
        first.answer(OfflineDeletionDecisions.DELETE);
        await expect(Promise.all([firstScan, secondScan])).resolves.toEqual([
            VaultScanResults.COMPLETED,
            VaultScanResults.COMPLETED,
        ]);
        await vi.runAllTimersAsync();

        // The limit holds back deletions which nobody decided about. A person has decided about these.
        expect(first.confirm).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("keeps an entry listed which only the question named when another scan call applies the person's later", async () => {
        const f = createScan(18);
        const [conflicted] = f.candidatePaths;
        const first = openQuestion();
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.DELETE);

        const firstScan = scanWith(f, first.confirm);
        await settle();
        f.replaceConnection();
        const secondScan = scanWith(f, confirmSecond);
        await settle();
        // The entry stops being a candidate while the dialogue is open.
        f.replaceDoc(conflicted, { rev: "1-a", conflicts: ["2-b"] });
        first.answer(OfflineDeletionDecisions.LATER);
        await Promise.all([firstScan, secondScan]);
        await vi.runAllTimersAsync();

        expect(confirmSecond).not.toHaveBeenCalled();
        // The person was asked about all eighteen, so the one which no scan can decide about at present stays listed.
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("lets a scan call ask which runs after a question which nobody answered, and covers the call which had asked", async () => {
        const f = createScan(17);
        let settleQuestion!: (decision: undefined) => void;
        const confirmNobody = vi.fn<Confirmation>(() => new Promise((resolve) => (settleQuestion = resolve)));
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.LATER);

        const firstScan = scanWith(f, confirmNobody);
        await settle();
        f.replaceConnection();
        const secondScan = scanWith(f, confirmSecond);
        await settle();
        // The first question settles without a decision, so nothing is in force when the second call decides.
        settleQuestion(undefined);
        await expect(Promise.all([firstScan, secondScan])).resolves.toEqual([
            VaultScanResults.COMPLETED,
            VaultScanResults.COMPLETED,
        ]);
        await vi.runAllTimersAsync();

        expect(confirmSecond).toHaveBeenCalledOnce();
        // The first call had been requested before the person answered the second one, so its repeated attempt
        // applies that answer instead of asking about the listed files at once.
        expect(confirmNobody).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("covers a scan call which was requested while the dialogue was open, although the asking call has ended", async () => {
        const f = createScan(17);
        const first = openQuestion();
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.DELETE);

        const firstScan = scanWith(f, first.confirm);
        await settle();
        // No connection is replaced. The second call waits for the scan lock until the first one has finished.
        const secondScan = scanWith(f, confirmSecond);
        await settle();
        first.answer(OfflineDeletionDecisions.LATER);
        await expect(firstScan).resolves.toBe(VaultScanResults.COMPLETED);
        await expect(secondScan).resolves.toBe(VaultScanResults.COMPLETED);
        await vi.runAllTimersAsync();

        // The person answered while the second call was already waiting, so the answer covers it as well.
        expect(first.confirm).toHaveBeenCalledOnce();
        expect(confirmSecond).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("raises no notice when the answer leaves a covered scan call nothing to do", async () => {
        const f = createScan(17);
        recordDeletions(f);
        const inForce = expect.stringContaining("is in force; it is applied without asking again: delete.");
        const first = openQuestion();
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.LATER);

        const firstScan = scanWith(f, first.confirm);
        await settle();
        // The second call waits behind the dialogue, so the answer covers it.
        const secondScan = scanWith(f, confirmSecond);
        await settle();
        f.log.mockClear();
        first.answer(OfflineDeletionDecisions.DELETE);
        await Promise.all([firstScan, secondScan]);
        await vi.runAllTimersAsync();

        // The first call recorded every deletion, so the second one finds no file missing.
        expect(confirmSecond).not.toHaveBeenCalled();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.log).toHaveBeenCalledWith(inForce, LOG_LEVEL_INFO);
        expect(f.log).not.toHaveBeenCalledWith(inForce, LOG_LEVEL_NOTICE);
    });

    it("raises no notice when every file has returned before a covered scan call applies the person's later", async () => {
        const f = createScan(17);
        const first = openQuestion();
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.DELETE);
        const logSecond = vi.fn<LogFunction>();
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            // Listings 1 and 2 belong to the asking call. Before the covered call collects, every file is back, for
            // example because the vault folder has finished downloading.
            if (++listings === 3) {
                for (const path of f.candidatePaths) f.returnToStorage(path);
            }
            return await list();
        });

        const firstScan = scanWith(f, first.confirm);
        await settle();
        // The second call waits behind the dialogue, so the answer covers it.
        const secondScan = synchroniseAllFilesBetweenDBandStorage(f.host, logSecond, {} as any, {
            mode: FullScanModes.NEWER_WINS,
            confirmOfflineDeletions: confirmSecond,
        });
        await settle();
        first.answer(OfflineDeletionDecisions.LATER);
        await Promise.all([firstScan, secondScan]);
        await vi.runAllTimersAsync();

        expect(listings).toBe(3);
        expect(confirmSecond).not.toHaveBeenCalled();
        // The second call keeps nothing, so it has nothing to tell the person.
        expect(logSecond.mock.calls.filter(([, level]) => level === LOG_LEVEL_NOTICE)).toEqual([]);
        expect(logSecond).toHaveBeenCalledWith(
            expect.stringContaining("No file is an offline deletion at present"),
            LOG_LEVEL_INFO
        );
        expect(f.deferred()).toEqual([]);
    });

    it("writes no last-seen map when a covered scan call finds nothing left to restore", async () => {
        const f = createScan(17);
        const first = openQuestion();
        const logSecond = vi.fn<LogFunction>();
        const set = f.kvDB.set.getMockImplementation()!;
        let refuse = false;
        f.kvDB.set.mockImplementation(async (key: string, value: unknown) => {
            // Once the covered call has collected, the store refuses the next write of the last-seen map.
            if (key === FILE_STATUS_MAP_KEY && refuse) {
                refuse = false;
                throw new Error("store is busy");
            }
            await set(key, value);
        });
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            if (++listings === 3) refuse = true;
            return await list();
        });

        const firstScan = scanWith(f, first.confirm);
        await settle();
        const secondScan = synchroniseAllFilesBetweenDBandStorage(f.host, logSecond, {} as any, {
            mode: FullScanModes.NEWER_WINS,
            confirmOfflineDeletions: async () => OfflineDeletionDecisions.DELETE,
        });
        await settle();
        first.answer(OfflineDeletionDecisions.RESTORE);
        await Promise.all([firstScan, secondScan]);
        await vi.runAllTimersAsync();

        // The asking call restored every file, so the covered call has no record to forget and no map to write
        // before a restoration. It must not report a restoration which could not be recorded.
        expect(f.restoredPaths.sort()).toEqual(f.candidatePaths);
        expect(logSecond).not.toHaveBeenCalledWith(expect.stringContaining("could not be recorded"), LOG_LEVEL_NOTICE);
    });

    it("keeps a recorded answer applied when a covered scan call cannot record it again", async () => {
        const f = createScan(17);
        const [returned, ...missing] = f.candidatePaths;
        const set = f.kvDB.set.getMockImplementation()!;
        let listWrites = 0;
        f.kvDB.set.mockImplementation(async (key: string, value: unknown) => {
            // The store accepts the list once. Then a file returns, so that the next scan wants to write the list
            // again, and the store refuses.
            if (key === DEFERRED_DELETIONS_KEY && ++listWrites > 1) throw new Error("store is full");
            await set(key, value);
            if (key === DEFERRED_DELETIONS_KEY) f.returnToStorage(returned);
        });
        const first = openQuestion();
        const confirmSecond = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.DELETE);
        const confirmThird = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.LATER);

        const firstScan = scanWith(f, first.confirm);
        await settle();
        // The second call waits behind the dialogue, so the answer covers it.
        const secondScan = scanWith(f, confirmSecond);
        await settle();
        first.answer(OfflineDeletionDecisions.LATER);
        await Promise.all([firstScan, secondScan]);
        await vi.runAllTimersAsync();
        expect(confirmSecond).not.toHaveBeenCalled();
        expect(listWrites).toBe(2);
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));

        // The first attempt recorded the answer. The write which the store refused would only have removed the
        // entry of the file which returned, so the store still holds every entry which has to stay listed. The
        // answer is not put back in force: a scan which is requested now decides afresh, and asks.
        await scanWith(f, confirmThird);
        await vi.runAllTimersAsync();
        expect(confirmThird).toHaveBeenCalledExactlyOnceWith(missing, 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("asks afresh in a scan call which is requested after the answer, and lets the repetition apply that later answer", async () => {
        const f = createScan(40);
        const first = openQuestion();
        let deletedWhenAskedAgain = -1;
        let askedAgain: readonly string[] = [];
        const confirmLater = vi.fn<Confirmation>(async (paths) => {
            deletedWhenAskedAgain = f.deletedPaths().length;
            askedAgain = [...paths].sort();
            return OfflineDeletionDecisions.LATER;
        });
        let laterScan: Promise<unknown> | undefined;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            if (!laterScan) {
                // The connection is replaced while the first deletion is recorded, and a scan is requested then.
                f.replaceConnection();
                laterScan = scanWith(f, confirmLater);
            }
            f.replaceDoc(path, { deleted: true });
            return true;
        });

        const firstScan = scanWith(f, first.confirm);
        await settle();
        first.answer(OfflineDeletionDecisions.DELETE);
        await expect(firstScan).resolves.toBe(VaultScanResults.COMPLETED);
        await expect(laterScan).resolves.toBe(VaultScanResults.COMPLETED);
        await vi.runAllTimersAsync();

        // The first call had applied the answer before its attempt was discarded. The scan which was requested
        // afterwards is not covered by it: more files than the limit are still missing, so it asks.
        const remaining = f.candidatePaths.filter((path) => !f.deletedPaths().includes(path));
        expect(first.confirm).toHaveBeenCalledOnce();
        expect(confirmLater).toHaveBeenCalledOnce();
        expect(deletedWhenAskedAgain).toBeGreaterThan(0);
        expect(askedAgain).toEqual(remaining);
        // The repeated attempt of the first call applies the person's last word, which is to decide later.
        expect(f.deletedPaths()).toHaveLength(deletedWhenAskedAgain);
        expect(f.deferred()).toEqual(f.keysOf(remaining));
    });
});

describe("an answer about offline deletions and an explicit change of the database selection", () => {
    useScanTimers();

    /** Put the readiness gate of the database service into the fixture, so that a selection can be retired. */
    const useReadinessGate = (f: ReturnType<typeof createScan>) => {
        const readiness = new DatabaseUseNotifier({
            isClosing: () => false,
            isReady: () => true,
            isSelectionCurrent: () => true,
            reportCheckError: vi.fn(),
        });
        f.host.services.database.readiness = readiness;
        return readiness;
    };

    it("ends the request when the database is reset while the host is asking, although an answer waits", async () => {
        const f = createScan(17);
        const readiness = useReadinessGate(f);
        // Files which are in storage only. A scan of the reset database would store each of them.
        for (const path of ["Local-0.md", "Local-1.md"]) f.returnToStorage(path);
        const emptyStore = { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) };
        const ask = vi.fn(async (_message: string, buttons: readonly string[], _opt: unknown) => {
            // A reset retires the selection, destroys the documents, and opens an empty key-value store.
            readiness.invalidate();
            await readiness.trackTransition("explicit", async () => {
                f.docs.length = 0;
                f.host.services.keyValueDB.kvDB = emptyStore;
                return true;
            });
            return buttons[2];
        });
        f.host.services.API.confirm = { askSelectStringDialogue: ask };
        useOfflineScanner(f.host);
        const [[scanVault]] = f.host.services.vault.scanVault.addHandler.mock.calls;

        // The scan stays tied to the selection which it captured. No further attempt starts on the new one.
        await expect(scanVault(false)).resolves.toBe(VaultScanResults.FAILED);
        await vi.runAllTimersAsync();

        expect(ask).toHaveBeenCalledOnce();
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(f.fileHandler.storeFileToDB).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(emptyStore.set).not.toHaveBeenCalled();
    });

    it("ends the request when the database is reopened while the host is asking, and keeps the answer for the next scan", async () => {
        const f = createScan(17);
        const readiness = useReadinessGate(f);
        const confirmOfflineDeletions = vi.fn(async () => {
            // An explicit reopen of the same selection retires the reference which the scan captured.
            readiness.invalidate();
            await readiness.trackTransition("explicit", async () => true);
            return OfflineDeletionDecisions.DELETE;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);
        expect(f.storageAccess.getFiles).toHaveBeenCalledTimes(2);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();

        // The key-value store is the same, so the person's answer is still in force for it.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });
});

describe("a file which returns to storage while the host is asking", () => {
    useScanTimers();

    function createScanWithReturningFiles(decision: OfflineDeletionDecision) {
        const f = createScan(17);
        const returned = f.candidatePaths.slice(0, 2);
        const absent = f.candidatePaths.slice(2);
        const confirmOfflineDeletions = vi.fn(async () => {
            for (const path of returned) f.returnToStorage(path);
            return decision;
        });
        return { f, returned, absent, confirmOfflineDeletions };
    }

    it("does not record its deletion", async () => {
        const { f, returned, absent, confirmOfflineDeletions } = createScanWithReturningFiles(
            OfflineDeletionDecisions.DELETE
        );

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        expect(f.deletedPaths()).toEqual(absent);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        // It is newer than its entry, so the scan stores it as it does for any ordinary pair.
        expect(f.storedPaths()).toEqual(returned);
        expect(f.persisted()).toEqual(f.recordsOf(returned, RETURNED_MTIME));
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining("2 files returned to storage"), LOG_LEVEL_INFO);
        expect(f.log).toHaveBeenCalledWith(
            `No longer an offline deletion; the file is in storage again: ${returned[0]}`,
            LOG_LEVEL_VERBOSE
        );
    });

    it("is not overwritten when the other files are restored", async () => {
        const { f, returned, absent, confirmOfflineDeletions } = createScanWithReturningFiles(
            OfflineDeletionDecisions.RESTORE
        );

        await f.scan({ confirmOfflineDeletions });

        expect(f.restoredPaths.sort()).toEqual(absent);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.storedPaths()).toEqual(returned);
        expect(f.persisted()).toEqual({
            ...f.recordsOf(returned, RETURNED_MTIME),
            ...f.recordsOf(absent, DOC_MTIME),
        });
    });

    it("is compared as an ordinary pair when the host decides later", async () => {
        const { f, returned, absent, confirmOfflineDeletions } = createScanWithReturningFiles(
            OfflineDeletionDecisions.LATER
        );

        await f.scan({ confirmOfflineDeletions });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.storedPaths()).toEqual(returned);
        expect(f.persisted()).toEqual({
            ...f.recordsOf(returned, RETURNED_MTIME),
            ...f.recordsOf(absent, LAST_SEEN),
        });
        // The notice gives the number which exceeded the limit, although fifteen files are still missing.
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("17 files missing from storage exceed the limit of 16"),
            LOG_LEVEL_NOTICE
        );
    });

    it("is recognised by its comparison key when filename case is not significant", async () => {
        const f = createScan(17, { caseSensitive: false });
        const [returned, ...absent] = f.candidatePaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                f.returnToStorage(returned);
                return OfflineDeletionDecisions.DELETE;
            },
        });

        // The question remembered the entry under its folded key, which differs from the spelling of the file.
        expect(Object.keys(f.recordsOf([returned], RETURNED_MTIME))).not.toEqual([returned]);
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining("1 files returned to storage"), LOG_LEVEL_INFO);
        expect(f.deletedPaths()).toEqual(absent);
        expect(f.persisted()).toEqual(f.recordsOf([returned], RETURNED_MTIME));
    });
});

describe("an answer to decide later about offline deletions", () => {
    useScanTimers();

    type Scan = ReturnType<typeof createScan>;
    const DEFERRED_NOTICE =
        "files are missing from storage, among them files about which an earlier question has not been settled";
    const decideLater = () => vi.fn(async () => OfflineDeletionDecisions.LATER);

    it.each([
        {
            name: "another device has deleted one of them",
            settle: (f: Scan, path: string) => f.replaceDoc(path, { deleted: true }),
        },
        {
            name: "one of them has returned to storage",
            settle: (f: Scan, path: string) => void f.returnToStorage(path),
        },
    ])("asks again about the files which a person left for later when $name", async ({ settle }) => {
        const f = createScan(17);
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));

        const [settled, ...missing] = f.candidatePaths;
        settle(f, settled);
        await f.scan({ confirmOfflineDeletions });

        // Sixteen candidates are within the limit, so only the earlier answer makes this scan ask.
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toMatchObject(f.recordsOf(missing, LAST_SEEN));
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining(`16 ${DEFERRED_NOTICE}`), LOG_LEVEL_NOTICE);
        // The second answer covers the files which are missing now.
        expect(f.deferred()).toEqual(f.keysOf(missing));
    });

    it.each([OfflineDeletionDecisions.DELETE, OfflineDeletionDecisions.RESTORE])(
        "applies the answer %s to files which were left for later, and no longer asks about them",
        async (decision) => {
            const f = createScan(17);
            const answers: OfflineDeletionDecision[] = [OfflineDeletionDecisions.LATER, decision];
            const confirmOfflineDeletions = vi.fn(async () => answers.shift());
            await f.scan({ confirmOfflineDeletions });
            const [returned, ...missing] = f.candidatePaths;
            f.returnToStorage(returned);

            await f.scan({ confirmOfflineDeletions });

            expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
            const deleted = decision === OfflineDeletionDecisions.DELETE ? missing : [];
            expect(f.deletedPaths()).toEqual(deleted);
            expect(f.restoredPaths.sort()).toEqual(decision === OfflineDeletionDecisions.RESTORE ? missing : []);
            expect(f.log).toHaveBeenCalledWith(
                `Offline deletions which were left for later: ${decision} 16 files`,
                LOG_LEVEL_INFO
            );
            expect(f.deferred()).toEqual([]);

            // The file which had returned is deleted while the application is not running. Nobody left this
            // deletion for later, so it is recorded without asking.
            f.removeFromStorage(returned);
            await f.scan({ confirmOfflineDeletions });

            expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
            expect(f.deletedPaths()).toEqual([returned, ...deleted]);
        }
    );

    it("forgets the answer without asking once every file has returned", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        for (const path of f.candidatePaths) f.returnToStorage(path);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.kvDB.set).toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, []);
        expect(f.deferred()).toEqual([]);
    });

    it("leaves an empty list unwritten when a scan finds nothing which was left for later", async () => {
        const f = createScan(16);

        await f.scan({ confirmOfflineDeletions: decideLater() });

        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.kvDB.get).toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY);
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
    });

    it.each([
        { name: "chooses to decide later", choose: (buttons: readonly string[]) => buttons[0] },
        { name: "dismisses the dialogue", choose: () => false as const },
    ])("remembers the answer of a person who $name in the host's dialogue", async ({ choose }) => {
        const f = createScan(17);
        const ask = f.answerDialogue(choose);
        const confirmOfflineDeletions = createOfflineDeletionConfirmation(f.host);
        await f.scan({ confirmOfflineDeletions });
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);

        await f.scan({ confirmOfflineDeletions });

        expect(ask).toHaveBeenCalledTimes(2);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        // The first question gives the limit as its reason, and the second one the earlier answer.
        expect(ask.mock.calls[0][0]).toContain("This is more than the 16 deletions");
        expect(ask.mock.calls[1][0]).toContain("16 files are in the local database but missing from storage.");
        expect(ask.mock.calls[1][0]).toContain("an earlier question about files which are still missing");
        expect(ask.mock.calls[1][0]).toContain(missing[0]);
        expect(ask.mock.calls[1][0]).not.toContain(returned);
    });

    it("does not remember the default action with which an unattended host answers", async () => {
        const f = createScan(17);
        const ask = vi.spyOn(f.confirm, "askSelectStringDialogue");
        const confirmOfflineDeletions = createOfflineDeletionConfirmation(f.host);
        await f.scan({ confirmOfflineDeletions });
        // The headless host is still asked, which puts the question into its log.
        expect(ask).toHaveBeenCalledOnce();
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);

        await f.scan({ confirmOfflineDeletions });

        // Nobody left the sixteen files for later, so the scan decides by their number alone.
        expect(ask).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(missing);
    });

    it.each([
        {
            name: "the question fails",
            confirm: async (): Promise<OfflineDeletionDecision> => {
                throw new Error("dialogue unavailable");
            },
        },
        { name: "the answer is unrecognised", confirm: async () => "everything" as never },
        { name: "nobody was asked", confirm: nobodyAsked },
        { name: "the host supplies no confirmation", confirm: undefined },
    ])("does not remember that the files were kept when $name", async ({ confirm }) => {
        const f = createScan(17);
        const confirmOfflineDeletions = confirm && vi.fn(confirm);
        await f.scan({ confirmOfflineDeletions });
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);

        await f.scan({ confirmOfflineDeletions });

        if (confirmOfflineDeletions) expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(missing);
    });

    it.each([
        { name: "is given no confirmation", confirmFor: (_f: Scan): Confirmation | undefined => undefined },
        {
            name: "is answered by an unattended host",
            confirmFor: (f: Scan) => createOfflineDeletionConfirmation(f.host),
        },
        {
            name: "cannot ask because the question fails",
            confirmFor: (_f: Scan) => async (): Promise<OfflineDeletionDecision> => {
                throw new Error("dialogue unavailable");
            },
        },
    ])("keeps the files which a person left for later when a scan $name, however few they are", async (second) => {
        const f = createScan(17);
        await f.scan({ confirmOfflineDeletions: decideLater() });
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);
        f.log.mockClear();

        await f.scan({ confirmOfflineDeletions: second.confirmFor(f) });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toMatchObject(f.recordsOf(missing, LAST_SEEN));
        // The notice gives the earlier answer as the reason, because sixteen files do not exceed the limit.
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining(`16 ${DEFERRED_NOTICE}`), LOG_LEVEL_NOTICE);
        expect(f.log).not.toHaveBeenCalledWith(expect.stringContaining("exceed the limit"), LOG_LEVEL_NOTICE);
        // Nobody answered this time, so the person's answer stands as it was recorded.
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("remembers the candidates of the collection which follows the answer", async () => {
        const f = createScan(17, { unseen: 1 });
        const [uncounted] = f.unseenPaths;
        const [returned, ...missing] = f.candidatePaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                // While the dialogue is open, one file returns and another entry becomes a candidate.
                f.returnToStorage(returned);
                rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), uncounted, LAST_SEEN);
                return OfflineDeletionDecisions.LATER;
            },
        });

        expect(f.deferred()).toEqual(f.keysOf([...missing, uncounted]));
    });

    it("replaces the list when as many files are missing as before, but not the same ones", async () => {
        const f = createScan(17);
        const [returned, ...missing] = f.candidatePaths;
        const appeared = f.docs.find((doc) => doc.path.startsWith("Conflicted-")).path;
        await f.scan({ confirmOfflineDeletions: decideLater() });

        await f.scan({
            confirmOfflineDeletions: async () => {
                // While the dialogue is open, one file returns, and the conflict of an entry whose file an
                // earlier scan saw is resolved, which makes that entry a candidate.
                f.returnToStorage(returned);
                f.replaceDoc(appeared);
                rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), appeared, LAST_SEEN);
                return OfflineDeletionDecisions.LATER;
            },
        });

        expect(f.deferred()).toHaveLength(17);
        expect(f.deferred()).toEqual(f.keysOf([...missing, appeared]));
    });

    it("keeps asking about a file left for later which a later answer did not reach", async () => {
        const f = createScan(17);
        const [changed, ...unchanged] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });

        await f.scan({
            confirmOfflineDeletions: async () => {
                // A revision from another device arrives while the dialogue is open; the record still covers it.
                f.replaceDoc(changed);
                return OfflineDeletionDecisions.DELETE;
            },
        });

        expect(f.deletedPaths()).toEqual(unchanged);
        // The answer named another revision of this entry, so the earlier answer still stands for it.
        expect(f.deferred()).toEqual(f.keysOf([changed]));
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith([changed], 16);
    });

    it("keeps a file left for later listed while its entry is not a candidate, and asks once it is one again", async () => {
        const f = createScan(17);
        const [conflicted, ...others] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });
        // Sixteen files return. The entry of the last one gains a conflict, which a scan skips.
        for (const path of others) f.returnToStorage(path);
        f.replaceDoc(conflicted, { conflicts: ["3-c"] });

        const whileConflicted = decideLater();
        await f.scan({ confirmOfflineDeletions: whileConflicted });

        expect(whileConflicted).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf([conflicted]));

        // The conflict is resolved, and the file is still missing.
        f.replaceDoc(conflicted);
        const afterwards = decideLater();
        await f.scan({ confirmOfflineDeletions: afterwards });

        expect(afterwards).toHaveBeenCalledExactlyOnceWith([conflicted], 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("no longer lists a file left for later once the database records its deletion", async () => {
        const f = createScan(17);
        const [deletedElsewhere, ...others] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });
        for (const path of others) f.returnToStorage(path);
        // Another device deleted the file, and the deletion has replicated.
        f.replaceDoc(deletedElsewhere, { deleted: true });

        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual([]);
    });

    it.each([
        { answer: OfflineDeletionDecisions.DELETE, listed: 1 },
        { answer: OfflineDeletionDecisions.LATER, listed: 18 },
    ])(
        "keeps a listed entry which is not a candidate when a person answers $answer about the others",
        async ({ answer, listed }) => {
            const f = createScan(18);
            const [conflicted] = f.candidatePaths;
            await f.scan({ confirmOfflineDeletions: decideLater() });
            f.replaceDoc(conflicted, { conflicts: ["3-c"] });

            await f.scan({ confirmOfflineDeletions: async () => answer });

            expect(f.deferred()).toContain(f.keysOf([conflicted])[0]);
            expect(f.deferred()).toHaveLength(listed);
        }
    );

    it.each([
        { answer: OfflineDeletionDecisions.DELETE, listed: 1 },
        { answer: OfflineDeletionDecisions.LATER, listed: 18 },
    ])(
        "keeps a listed entry which is not a candidate when a repeated attempt applies the answer $answer",
        async ({ answer, listed }) => {
            const f = createScan(18);
            const [conflicted] = f.candidatePaths;
            await f.scan({ confirmOfflineDeletions: decideLater() });
            f.replaceDoc(conflicted, { conflicts: ["3-c"] });

            await f.scan({
                confirmOfflineDeletions: async () => {
                    // The attempt which asked is discarded, so its repetition applies the answer.
                    f.replaceConnection();
                    return answer;
                },
            });

            expect(f.deferred()).toContain(f.keysOf([conflicted])[0]);
            expect(f.deferred()).toHaveLength(listed);
        }
    );

    it.each([OfflineDeletionDecisions.DELETE, OfflineDeletionDecisions.RESTORE])(
        "asks again about a file which the question named when the answer %s did not reach it",
        async (answer) => {
            const f = createScan(17);
            const [changed, ...unchanged] = f.candidatePaths;

            await f.scan({
                confirmOfflineDeletions: async () => {
                    // A revision from another device arrives while the dialogue is open; the record still covers it.
                    f.replaceDoc(changed);
                    return answer;
                },
            });

            // The person was asked about this file, and the answer was applied to another revision of it.
            expect(f.deferred()).toEqual(f.keysOf([changed]));
            if (answer === OfflineDeletionDecisions.DELETE) expect(f.deletedPaths()).toEqual(unchanged);
            const confirmOfflineDeletions = decideLater();
            await f.scan({ confirmOfflineDeletions });
            expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith([changed], 16);
            expect(f.deletedPaths()).not.toContain(changed);
        }
    );

    it("remembers a file which the question named when it stops being a candidate before a person decides later", async () => {
        const f = createScan(17);
        const [conflicted, ...others] = f.candidatePaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                // The entry gains a conflict while the dialogue is open, which a scan skips.
                f.replaceDoc(conflicted, { conflicts: ["3-c"] });
                return OfflineDeletionDecisions.LATER;
            },
        });

        expect(f.deferred()).toHaveLength(17);
        expect(f.deferred()).toContain(f.keysOf([conflicted])[0]);

        // Every other file returns, the conflict is resolved, and this file is still missing.
        for (const path of others) f.returnToStorage(path);
        f.replaceDoc(conflicted);
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith([conflicted], 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("does not start to remember a candidate which appeared while a person was answering delete", async () => {
        const f = createScan(17, { unseen: 1 });
        const [uncounted] = f.unseenPaths;

        await f.scan({
            confirmOfflineDeletions: async () => {
                rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), uncounted, LAST_SEEN);
                return OfflineDeletionDecisions.DELETE;
            },
        });

        // The scan keeps the new candidate, but nobody chose to decide later about it.
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
        expect(f.persisted()).toEqual({ [uncounted]: LAST_SEEN });
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
    });

    it("leaves the recorded answer as it is when a restoration cannot be recorded", async () => {
        const f = createScan(17);
        await f.scan({ confirmOfflineDeletions: decideLater() });
        f.kvDB.set.mockClear();
        f.kvDB.set.mockRejectedValueOnce(new Error("store is full"));

        await f.scan({ confirmOfflineDeletions: async () => OfflineDeletionDecisions.RESTORE });

        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("keeps the recorded answer through a scan which does not decide about offline deletions", async () => {
        const f = createScan(17, { failRestore: () => true });
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });

        const listReads = () => f.kvDB.get.mock.calls.filter(([key]) => key === DEFERRED_DELETIONS_KEY).length;
        const readsBefore = listReads();

        // A scan which applies the database tries to restore the files. Here every restoration fails.
        await f.scan({ mode: FullScanModes.DB_APPLY, continueOnFileFailure: true });

        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(17);
        // Such a scan decides nothing about offline deletions, so it does not consult the list either.
        expect(listReads()).toBe(readsBefore);
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("recognises the files which were left for later by comparison key when filename case is not significant", async () => {
        const f = createScan(17, { caseSensitive: false });
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        // The list holds folded keys, which differ from the spelling of the entries.
        expect(f.deferred()).not.toEqual(f.candidatePaths);
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("completes the scan when the answer cannot be recorded, and keeps it in force until a scan records it", async () => {
        const f = createScan(17);
        const failure = new Error("store is full");
        f.failDeferredList({ set: failure });
        const confirmOfflineDeletions = decideLater();

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(f.recordsOf(f.candidatePaths, LAST_SEEN));
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("left for later could not be recorded"),
            LOG_LEVEL_INFO
        );
        expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);

        // Sixteen files are within the limit, and the store holds no list. The person decided later about them
        // all the same, so the next scan applies that answer again instead of deciding by number.
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual([]);

        // Once the store accepts the list, the scan which applies the answer records it.
        f.failDeferredList({});
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(missing));

        // The answer has been applied and recorded, so the scan after that asks about the listed files.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 16);
    });

    it("does not decide by number about a file which the answer did not reach when the list could not take it up", async () => {
        const f = createScan(17);
        const [changed, ...unchanged] = f.candidatePaths;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            f.replaceDoc(path, { deleted: true });
            return true;
        });
        f.failDeferredList({ set: new Error("store is full") });
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => {
                // A revision from another device arrives while the dialogue is open; the record still covers it.
                f.replaceDoc(changed);
                return OfflineDeletionDecisions.DELETE;
            })
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        await f.scan({ confirmOfflineDeletions });
        expect(f.deletedPaths()).toEqual(unchanged);
        expect(f.deferred()).toEqual([]);

        // One candidate is within the limit, and the store holds no list. The question named the file, and the
        // answer did not reach it, so the answer stays in force and the next scan keeps the file.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(unchanged);

        // Once the store accepts the list, the file is listed, and the scan after that asks about it.
        f.failDeferredList({});
        await f.scan({ confirmOfflineDeletions });
        expect(f.deferred()).toEqual(f.keysOf([changed]));
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        // Sixteen entries are logical deletions now, so 139 live pairs are left and the limit is fourteen.
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith([changed], 14);
        expect(f.deletedPaths()).toEqual(unchanged);
    });

    it("keeps the answer in force when the store holds only some of the entries which have to stay listed", async () => {
        const f = createScan(18);
        const [conflicted, changed, ...unchanged] = f.candidatePaths;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            f.replaceDoc(path, { deleted: true });
            return true;
        });
        // The list names one file already, and its entry is not a candidate at present.
        await f.kvDB.set(DEFERRED_DELETIONS_KEY, f.keysOf([conflicted]));
        f.replaceDoc(conflicted, { conflicts: ["3-c"] });
        f.failDeferredList({ set: new Error("store is full") });
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => {
                // A revision from another device arrives while the dialogue is open; the record still covers it.
                f.replaceDoc(changed);
                return OfflineDeletionDecisions.DELETE;
            })
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        await f.scan({ confirmOfflineDeletions });
        expect(f.deletedPaths()).toEqual(unchanged);
        expect(f.deferred()).toEqual(f.keysOf([conflicted]));

        // The store holds the entry which was listed before, but not the one which the answer did not reach. One
        // candidate is within the limit and not listed, so only the answer in force keeps it.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(unchanged);
    });

    it("keeps the answer in force when a repeated attempt cannot list a file which it did not reach", async () => {
        const f = createScan(17);
        const late = f.candidatePaths[16];
        let replaced = false;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            if (!replaced) {
                // Recovery replaces the connection while the first deletion is recorded.
                replaced = true;
                f.replaceConnection();
            }
            f.replaceDoc(path, { deleted: true });
            return true;
        });
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            // Listings 1 and 2 belong to the first attempt, which records the answer: the list has nothing to take
            // up. Before the repeated attempt collects, a revision from another device arrives for a file whose
            // deletion the first attempt had not recorded yet. The record still covers it. The store then refuses
            // writes of the list.
            if (++listings === 3) {
                f.replaceDoc(late);
                f.failDeferredList({ set: new Error("store is busy") });
            }
            return await list();
        });
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => OfflineDeletionDecisions.DELETE)
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(listings).toBe(3);
        expect(f.deletedPaths()).toEqual(f.candidatePaths.slice(0, 16));
        expect(f.deferred()).toEqual([]);

        // One candidate is within the limit, and the store holds no list. The answer did not reach that revision
        // and nothing could list the file, so the answer is in force again and the next scan keeps the file.
        f.failDeferredList({});
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).not.toContain(late);
        expect(f.deferred()).toEqual(f.keysOf([late]));

        // The file is listed now, so the scan after that asks about it. Sixteen entries are logical deletions,
        // which leaves 139 live pairs and a limit of fourteen.
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith([late], 14);
        expect(f.deletedPaths()).not.toContain(late);
    });

    it("keeps the answer in force when a repeated attempt is interrupted while it lists a file which it did not reach", async () => {
        const f = createScan(17);
        const late = f.candidatePaths[16];
        let replaced = false;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            if (!replaced) {
                // Recovery replaces the connection while the first deletion is recorded.
                replaced = true;
                f.replaceConnection();
            }
            f.replaceDoc(path, { deleted: true });
            return true;
        });
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            // Before the repeated attempt collects, a revision from another device arrives for a file whose
            // deletion the first attempt had not recorded yet. The record still covers it.
            if (++listings === 3) f.replaceDoc(late);
            return await list();
        });
        const get = f.kvDB.get.getMockImplementation()!;
        let listReads = 0;
        f.kvDB.get.mockImplementation(async (key: string) => {
            // Recovery replaces the connection once more while the repeated attempt reads the list, so the write
            // of the list which follows is not admitted.
            if (key === DEFERRED_DELETIONS_KEY && ++listReads === 2) f.replaceConnection();
            return await get(key);
        });
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => OfflineDeletionDecisions.DELETE)
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        // The first attempt had recorded the answer. The repeated one is discarded before it can list the file,
        // so the answer waits again and a third attempt applies it.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(listings).toBe(4);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths.slice(0, 16));
        expect(f.deferred()).toEqual(f.keysOf([late]));
    });

    it("does not list a file which a deletion removed from the collection together with its record", async () => {
        const f = createScan(17);
        let deletions = 0;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            // Recovery replaces the connection while the first deletion is recorded.
            if (++deletions === 1) f.replaceConnection();
            // A host which removes the metadata of deleted files: the next collection does not return the entry.
            f.docs.splice(
                f.docs.findIndex((doc) => doc.path === path),
                1
            );
            // The host also forgets the last-seen record of the path which it deleted.
            const { [path]: _forgotten, ...remaining } = f.persisted();
            await f.kvDB.set(FILE_STATUS_MAP_KEY, remaining);
            return true;
        });
        const confirmOfflineDeletions = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.DELETE);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The repeated attempt finds neither an entry nor a record for the file which the first attempt deleted.
        // Nothing is left of it to delete, and it can never become a candidate again, so it is not listed.
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(deletions).toBe(17);
        expect(f.deferred()).toEqual([]);
    });

    it("keeps a file listed which left the collection while its record stays, and asks when it returns", async () => {
        const f = createScan(17);
        let first: string | undefined;
        f.fileHandler.deleteFileFromDB.mockImplementation(async (path: string) => {
            if (!first) {
                // Recovery replaces the connection while the first deletion is recorded, before its record is
                // forgotten in the store.
                first = path;
                f.replaceConnection();
            }
            f.docs.splice(
                f.docs.findIndex((doc) => doc.path === path),
                1
            );
            return true;
        });
        const confirmOfflineDeletions = vi
            .fn<Confirmation>()
            .mockImplementationOnce(async () => OfflineDeletionDecisions.DELETE)
            .mockImplementation(async () => OfflineDeletionDecisions.LATER);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // The repeated attempt read the record again. The entry can return while the record stays, so it is listed.
        expect(f.deferred()).toEqual(f.keysOf([first!]));

        // The entry returns at another revision, whose time is not newer than the record, for example because
        // another device restored the file from its trash. Nobody was asked about that revision.
        f.docs.push(makeDoc(first!, { rev: "3-c" }));
        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith([first], 14);
        expect(f.deletedPaths().filter((path) => path === first)).toHaveLength(1);
    });

    it("does not list a file which a restoration can no longer find once its record is gone", async () => {
        const f = createScan(17);
        const [vanished, ...found] = f.candidatePaths;
        const confirmOfflineDeletions = vi.fn<Confirmation>(async () => {
            // The entry leaves the collection while the dialogue is open, and its record is forgotten, as an
            // identity repair does.
            f.docs.splice(
                f.docs.findIndex((doc) => doc.path === vanished),
                1
            );
            await clearOfflineScannerLastSeen(f.host, vanished as FilePathWithPrefix);
            return OfflineDeletionDecisions.RESTORE;
        });

        await f.scan({ confirmOfflineDeletions });

        // Without a record the entry can never become a candidate again, so nobody needs to be asked about it.
        expect(f.restoredPaths.sort()).toEqual(found);
        expect(f.deferred()).toEqual([]);
    });

    it("no longer lists a file left for later which left the collection together with its record", async () => {
        const f = createScan(17);
        const [vanished, ...others] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
        // Every other file returns. The listed entry leaves the collection, and its record is forgotten.
        for (const path of others) f.returnToStorage(path);
        f.docs.splice(
            f.docs.findIndex((doc) => doc.path === vanished),
            1
        );
        await clearOfflineScannerLastSeen(f.host, vanished as FilePathWithPrefix);
        const confirmOfflineDeletions = decideLater();

        await f.scan({ confirmOfflineDeletions });

        // The scan finds no candidate, and nothing which the list names can become one again.
        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual([]);
    });

    it("keeps a file listed which the question named and which left the collection with its record when a person decides later", async () => {
        const f = createScan(17);
        const [vanished] = f.candidatePaths;
        const confirmOfflineDeletions = vi.fn<Confirmation>(async () => {
            // The entry leaves the collection while the dialogue is open. Its record stays.
            f.docs.splice(
                f.docs.findIndex((doc) => doc.path === vanished),
                1
            );
            return OfflineDeletionDecisions.LATER;
        });

        await f.scan({ confirmOfflineDeletions });

        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("keeps a file left for later listed in a scan which does not ask while it is out of the collection with its record", async () => {
        const f = createScan(17);
        const [vanished, ...others] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });
        for (const path of others) f.returnToStorage(path);
        f.docs.splice(
            f.docs.findIndex((doc) => doc.path === vanished),
            1
        );
        const confirmOfflineDeletions = decideLater();

        await f.scan({ confirmOfflineDeletions });

        // No candidate is left, so the scan does not ask. The entry keeps its record, so it stays listed.
        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf([vanished]));
    });

    it("keeps a file left for later listed when forgetting its record could not be written, and asks when it returns", async () => {
        const f = createScan(17);
        const [vanished, ...others] = f.candidatePaths;
        await f.scan({ confirmOfflineDeletions: decideLater() });
        for (const path of others) f.returnToStorage(path);
        f.docs.splice(
            f.docs.findIndex((doc) => doc.path === vanished),
            1
        );
        const set = f.kvDB.set.getMockImplementation()!;
        let refuseMap = false;
        f.kvDB.set.mockImplementation(async (key: string, value: unknown) => {
            if (key === FILE_STATUS_MAP_KEY && refuseMap) throw new Error("store is busy");
            await set(key, value);
        });
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        f.storageAccess.getFiles.mockImplementationOnce(async () => {
            // While the scan collects, an identity repair tries to forget the record. The store refuses writes of
            // the map for the rest of this scan, so the record stays in the store.
            refuseMap = true;
            await expect(clearOfflineScannerLastSeen(f.host, vanished as FilePathWithPrefix)).rejects.toThrow(
                "store is busy"
            );
            return await list();
        });
        const confirmOfflineDeletions = decideLater();

        await f.scan({ confirmOfflineDeletions });
        refuseMap = false;

        // The store still holds the record, so the entry can become a candidate again. It stays listed.
        expect(f.persisted()).toHaveProperty([vanished]);
        expect(f.deferred()).toEqual(f.keysOf([vanished]));

        // The entry returns at another revision, whose time is not newer than the record.
        f.docs.push(makeDoc(vanished, { rev: "3-c" }));
        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith([vanished], 16);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
    });

    it("keeps a file listed which the question named and which carries a conflict when the deletion is applied", async () => {
        const f = createScan(17);
        const [conflicted, ...others] = f.candidatePaths;
        const confirmOfflineDeletions = vi.fn<Confirmation>(async () => {
            // A conflicting revision arrives while the dialogue is open, so the entry is no longer a candidate.
            f.replaceDoc(conflicted, { rev: "1-a", conflicts: ["2-b"] });
            return OfflineDeletionDecisions.DELETE;
        });

        await f.scan({ confirmOfflineDeletions });

        expect(f.deletedPaths()).toEqual(others);
        expect(f.deferred()).toEqual(f.keysOf([conflicted]));
    });

    it("keeps a file listed which the question named and a restoration can no longer find", async () => {
        const f = createScan(17);
        const [vanished, ...found] = f.candidatePaths;
        const confirmOfflineDeletions = vi.fn<Confirmation>(async () => {
            // The entry leaves the collection while the dialogue is open, for example because its path is not
            // selected for the moment. Its record stays.
            f.docs.splice(
                f.docs.findIndex((doc) => doc.path === vanished),
                1
            );
            return OfflineDeletionDecisions.RESTORE;
        });

        await f.scan({ confirmOfflineDeletions });

        // Nothing could restore the file or forget its record, so it stays listed: once its entry is back, a scan
        // asks about it instead of recording the deletion by number.
        expect(f.restoredPaths.sort()).toEqual(found);
        expect(f.deferred()).toEqual(f.keysOf([vanished]));
    });

    it("repeats once more for an answer which was applied to the pairs but could not be recorded", async () => {
        const f = createScan(17);
        const list = f.storageAccess.getFiles.getMockImplementation()!;
        let listings = 0;
        f.storageAccess.getFiles.mockImplementation(async () => {
            // The first attempt loses its connection while it lists storage, before anybody is asked.
            if (++listings === 1) f.replaceConnection();
            return await list();
        });
        const set = f.kvDB.set.getMockImplementation()!;
        let listWrites = 0;
        f.kvDB.set.mockImplementation(async (key: string, value: unknown) => {
            if (key === DEFERRED_DELETIONS_KEY && ++listWrites === 1) {
                // The store refuses the list, and recovery replaces the connection at that moment.
                f.replaceConnection();
                throw new Error("store is full");
            }
            await set(key, value);
        });
        const confirmOfflineDeletions = decideLater();

        // Attempt 1: listing 1. Attempt 2: listings 2 and 3, the question, the refused list. Attempt 3: listing 4.
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(listings).toBe(4);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));
    });

    it("decides nothing, without failing, when the recorded answer cannot be read", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = decideLater();
        await f.scan({ confirmOfflineDeletions });
        const [returned, ...missing] = f.candidatePaths;
        f.returnToStorage(returned);
        const failure = new Error("store is unreadable");
        f.failDeferredList({ get: failure });
        f.log.mockClear();

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.log).toHaveBeenCalledWith(expect.stringContaining("left for later could not be read"), LOG_LEVEL_INFO);
        expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("16 files missing from storage are kept for a later scan, because the list"),
            LOG_LEVEL_NOTICE
        );
        expect(f.log).toHaveBeenCalledWith(`Offline deletion kept for a later scan: ${missing[0]}`, LOG_LEVEL_VERBOSE);
        // Sixteen files are within the limit, but the scan cannot tell whether a person was asked about them. It
        // neither records the deletions nor asks, and it leaves the list alone.
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.deferred()).toEqual(f.keysOf(f.candidatePaths));

        // Once the list can be read again, the scan asks about the files which were left for later.
        f.failDeferredList({});
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
        expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 16);
    });

    it("does not ask, even above the limit, while the list of files left for later cannot be read", async () => {
        const f = createScan(17);
        f.failDeferredList({ get: new Error("store is unreadable") });
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.DELETE);

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);

        // An answer would rewrite the list without the entries which could not be read.
        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());

        f.failDeferredList({});
        await f.scan({ confirmOfflineDeletions });
        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("reports nothing when the list cannot be read and no file is missing", async () => {
        const f = createScan(0);
        f.failDeferredList({ get: new Error("store is unreadable") });

        await expect(f.scan({ confirmOfflineDeletions: decideLater() })).resolves.toBe(VaultScanResults.COMPLETED);

        expect(f.log).not.toHaveBeenCalledWith(expect.stringContaining("kept for a later scan"), LOG_LEVEL_NOTICE);
        expect(f.kvDB.set).not.toHaveBeenCalledWith(DEFERRED_DELETIONS_KEY, expect.anything());
    });

    it("leaves an answer in force for the next scan while the list cannot be read", async () => {
        const f = createScan(17);
        const failure = new Error("storage unavailable");
        const confirmOfflineDeletions = vi.fn(async () => {
            f.storageAccess.getFiles.mockRejectedValueOnce(failure);
            return OfflineDeletionDecisions.DELETE;
        });
        // The answer of this scan call waits, because its second collection failed.
        await expect(f.scan({ confirmOfflineDeletions })).rejects.toBe(failure);
        f.failDeferredList({ get: new Error("store is unreadable") });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();

        f.failDeferredList({});
        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.COMPLETED);
        expect(confirmOfflineDeletions).toHaveBeenCalledOnce();
        expect(f.deletedPaths()).toEqual(f.candidatePaths);
    });

    it("does not write the answer when the key-value store is replaced while the person is deciding", async () => {
        const f = createScan(17);
        const replacement = { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) };

        await f.scan({
            confirmOfflineDeletions: async () => {
                // A reset selects another store while the dialogue is open; the captured one is no longer written.
                f.host.services.keyValueDB.kvDB = replacement;
                return OfflineDeletionDecisions.LATER;
            },
        });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(replacement.set).not.toHaveBeenCalled();
        expect(f.log).toHaveBeenCalledWith(
            expect.stringContaining("left for later could not be recorded"),
            LOG_LEVEL_INFO
        );
    });

    it("stops without asking when the database becomes unavailable before the recorded answer is read", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = decideLater();
        f.connection.findAllNormalDocs.mockImplementationOnce(async function* () {
            yield* f.docs;
            f.availability.ready = false;
        });

        await expect(f.scan({ confirmOfflineDeletions })).resolves.toBe(VaultScanResults.FAILED);

        // The interruption ends the attempt; it is not treated as a list which could not be read.
        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.log).not.toHaveBeenCalledWith(expect.stringContaining("could not be read"), expect.anything());
    });

    it("stops when the database becomes unavailable before the answer is recorded", async () => {
        const f = createScan(17);

        const result = await f.scan({
            confirmOfflineDeletions: async () => {
                // The pairs are still collected again; the database is lost before the list is written.
                f.connection.findAllNormalDocs.mockImplementationOnce(async function* () {
                    yield* f.docs;
                    f.availability.ready = false;
                });
                return OfflineDeletionDecisions.LATER;
            },
        });

        expect(result).toBe(VaultScanResults.FAILED);
        expect(f.kvDB.set).not.toHaveBeenCalled();
        // The interruption ends the attempt; it is not reported as a list which could not be written.
        expect(f.log).not.toHaveBeenCalledWith(expect.stringContaining("could not be recorded"), expect.anything());
    });
});

describe("createOfflineDeletionConfirmation", () => {
    const pathsOf = (count: number) => Array.from({ length: count }, (_, i) => `missing-${i}.md` as FilePathWithPrefix);
    const paths = pathsOf(17);
    const ABOVE_LIMIT = "This is more than the 16 deletions which are recorded without confirmation.";
    const LEFT_FOR_LATER =
        "LiveSync is asking again because an earlier question about files which are still missing has not been settled.";

    /** Build a host whose dialogue a person answers, unless `unattended` says that nobody does. */
    function createHost(answer: (buttons: readonly string[]) => string | false, unattended?: boolean) {
        const askSelectStringDialogue = vi.fn(async (_message: string, buttons: readonly string[], _opt: unknown) =>
            answer(buttons)
        );
        const confirm =
            unattended === undefined ? { askSelectStringDialogue } : { askSelectStringDialogue, unattended };
        const host = { services: { context: createServiceContext(), API: { confirm } } };
        return { host: host as any, askSelectStringDialogue };
    }

    it("lists only the first ten paths and defaults to deciding later", async () => {
        const { host, askSelectStringDialogue } = createHost((buttons) => buttons[2]);

        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBe(OfflineDeletionDecisions.DELETE);

        const [message, buttons, opt] = askSelectStringDialogue.mock.calls[0];
        expect(buttons).toHaveLength(3);
        expect(opt).toMatchObject({ defaultAction: buttons[0] });
        expect(message).toContain("17");
        expect(message).toContain("16");
        expect(message).toContain("missing-9.md");
        expect(message).not.toContain("missing-10.md");
        // An empty line ends the list, so the count of the remaining paths is not shown inside its last item.
        expect(message).toContain("- `missing-9.md`\n\n…and 7 more");
    });

    it("offers the decision to decide later first and the deletion last, for a host which focuses its first button", async () => {
        const { host, askSelectStringDialogue } = createHost(() => false);

        await createOfflineDeletionConfirmation(host)(paths, 16);

        const [, buttons, opt] = askSelectStringDialogue.mock.calls[0];
        // A host such as Obsidian gives the keyboard focus to the first button, so Enter must not delete.
        expect(buttons).toEqual(["Decide later", "Restore the files", "Delete on other devices too"]);
        expect(opt).toMatchObject({ defaultAction: "Decide later" });
    });

    it.each([
        { count: 17, reason: ABOVE_LIMIT, other: LEFT_FOR_LATER },
        // Within the limit, a scan asks only because a person left some of the files for later.
        { count: 16, reason: LEFT_FOR_LATER, other: ABOVE_LIMIT },
        { count: 3, reason: LEFT_FOR_LATER, other: ABOVE_LIMIT },
    ])("gives the reason for asking about $count files when the limit is sixteen", async ({ count, reason, other }) => {
        const { host, askSelectStringDialogue } = createHost((buttons) => buttons[0]);

        await createOfflineDeletionConfirmation(host)(pathsOf(count), 16);

        const [message] = askSelectStringDialogue.mock.calls[0];
        expect(message).toContain(`${count} files are in the local database but missing from storage.`);
        expect(message).toContain(reason);
        expect(message).not.toContain(other);
        // Either message lists the paths and warns about a vault folder which is only partly available.
        expect(message).toContain("- `missing-0.md`");
        expect(message).toContain("recording these deletions will delete the files on every device.");
    });

    it.each([17, 16])(
        "names the button which suits files moved or renamed while LiveSync was not running, for %i files",
        async (count) => {
            const { host, askSelectStringDialogue } = createHost((buttons) => buttons[0]);

            await createOfflineDeletionConfirmation(host)(pathsOf(count), 16);

            const [message, buttons] = askSelectStringDialogue.mock.calls[0];
            // The advice quotes the label of the button which records the deletions, character for character.
            expect(message).toContain(
                `moved or renamed these files while LiveSync was not running, choose '${buttons[2]}'.`
            );
        }
    );

    it.each([
        { answer: (buttons: readonly string[]) => buttons[1], expected: OfflineDeletionDecisions.RESTORE },
        { answer: (buttons: readonly string[]) => buttons[0], expected: OfflineDeletionDecisions.LATER },
        { answer: () => false as const, expected: OfflineDeletionDecisions.LATER },
        { answer: () => "something else", expected: OfflineDeletionDecisions.LATER },
    ])("maps a dialogue answer to $expected", async ({ answer, expected }) => {
        const { host } = createHost(answer);
        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBe(expected);
    });

    it.each([
        { name: "its default action", answer: (buttons: readonly string[]) => buttons[0] },
        { name: "the button which deletes", answer: (buttons: readonly string[]) => buttons[2] },
    ])("resolves to no decision when an unattended host answers with $name", async ({ answer }) => {
        const { host, askSelectStringDialogue } = createHost(answer, true);

        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBeUndefined();

        // The host is still asked, so that the question reaches its log.
        expect(askSelectStringDialogue).toHaveBeenCalledOnce();
    });

    it("takes the answer of a host which declares that a person answers", async () => {
        const { host } = createHost((buttons) => buttons[2], false);

        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBe(OfflineDeletionDecisions.DELETE);
    });

    it("resolves to no decision for the headless confirmation, which nobody answers", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            const host = { services: { context: createServiceContext(), API: { confirm: new HeadlessConfirm() } } };

            await expect(createOfflineDeletionConfirmation(host as any)(paths, 16)).resolves.toBeUndefined();

            expect(log).toHaveBeenCalledOnce();
        } finally {
            log.mockRestore();
        }
    });
});

describe("offline deletion decision", () => {
    const settings = { handleFilenameCaseSensitive: true };
    const host = {
        services: { setting: { currentSettings: () => settings }, path: { getPath: (doc: MetaEntry) => doc.path } },
    } as any;
    const newerWins = { mode: FullScanModes.NEWER_WINS } as FullScanOptions;

    it("uses one decision for planning and for standalone processing", async () => {
        const kvDB = {
            get: vi.fn(async () => ({
                "even.md": DOC_MTIME,
                "seen.md": LAST_SEEN,
                "older.md": 1,
                "conflict.md": LAST_SEEN,
            })),
            set: vi.fn(async () => {}),
        };
        const fileStatus = captureFileStatus({ kvDB } as any);
        await loadFileStatus(fileStatus);
        const pairs: FilePair[] = [
            { file: undefined, doc: makeDoc("even.md") },
            { file: undefined, doc: makeDoc("seen.md") },
            { file: undefined, doc: makeDoc("older.md") },
            { file: undefined, doc: makeDoc("unseen.md") },
            { file: undefined, doc: makeDoc("conflict.md", { conflicts: ["2-b"] }) },
            { file: undefined, doc: makeDoc("seen-deleted.md", { deleted: true }) },
        ];

        const planned = collectOfflineLocalDeletions(host, pairs, fileStatus, newerWins).map((pair) => pair.doc.path);
        expect(planned).toEqual(["even.md", "seen.md"]);
        expect(collectOfflineLocalDeletions(host, pairs, fileStatus, { mode: FullScanModes.DB_APPLY })).toEqual([]);
        expect(isOfflineLocalDeletion(pairs[1], newerWins, undefined)).toBe(false);

        // A standalone pair is not limited: it records the counted deletion without asking.
        const deleteFileFromDB = vi.fn(async () => true);
        const standalone = {
            services: { ...host.services, keyValueDB: { kvDB } },
            serviceModules: { fileHandler: { deleteFileFromDB } },
        } as any;
        await processFilePair(standalone, vi.fn(), pairs[1], newerWins);
        expect(deleteFileFromDB).toHaveBeenCalledExactlyOnceWith("seen.md");
    });
});

class TestFileHandler extends ServiceFileHandlerBase {}

const SYNCED = 1_700_000_000_000;
const syncedBody = (path: string) => `content of ${path}\n`;

function makeVaultFile(path: string, body: string, mtime = SYNCED): UXFileInfo {
    return {
        name: path,
        path: path as FilePathWithPrefix,
        stat: { type: "file", ctime: SYNCED, mtime, size: new Blob([body]).size },
        body: createTextBlob(body),
    } as UXFileInfo;
}

/**
 * Build a vault of notes which an earlier scan saw, on an in-memory database with the real file handler. Only
 * storage and the key-value store are stand-ins. The first `missing` notes have left storage, and the first
 * `unseen` of those have no last-seen record.
 */
async function createVault(total: number, missing: number, unseen = 0) {
    const name = `offline-deletion-limit-${crypto.randomUUID()}`;
    const db = new PouchDB<EntryDoc>(name, { adapter: "memory" });
    const storage = new Map<string, UXFileInfo>();
    const stored = new Map<string, unknown>();
    const keyValueDB = {
        kvDB: {
            get: async (key: string): Promise<unknown> => structuredClone(stored.get(key)),
            set: async (key: string, value: unknown) => {
                stored.set(key, structuredClone(value));
            },
        },
    };
    const provenance = new Map<FilePathWithPrefix, FileReflectionProvenanceRecord>();
    const settings = { ...DEFAULT_SETTINGS, useOnlyLocalChunk: true, writeDocumentsIfConflicted: false };
    const setting = { currentSettings: () => settings };
    const pathService = {
        path2id: async (value: string) => value,
        id2path: (id: string, entry?: { path?: string }) => entry?.path ?? id,
        getPath: (entry: { path: FilePathWithPrefix }) => entry.path,
        compareFileFreshness: (file: UXFileInfoStub, entry: { mtime: number }) =>
            compareMTime(file.stat.mtime, entry.mtime),
        markChangesAreSame: vi.fn(),
    };
    const events = createLiveSyncEventHub();
    const API = { addLog: vi.fn() };
    const localDatabase = new LiveSyncLocalDB(name, {
        services: {
            API,
            setting,
            path: pathService,
            context: { events },
            database: { createPouchDBInstance: () => db },
            databaseEvents: {
                onDatabaseInitialisation: async () => true,
                onDatabaseHasReady: async () => true,
                onCloseDatabase: async () => true,
                onUnloadDatabase: async () => true,
            },
            replicator: {
                onCloseActiveReplication: async () => true,
                runBoundedRemoteActivity: async <T>(task: () => Promise<T>): Promise<T> => await task(),
            },
        },
    } as unknown as LiveSyncLocalDBEnv);
    expect(await localDatabase.initializeDatabase()).toBe(true);

    const stubOf = ({ name, path, stat }: UXFileInfo): UXFileInfoStub => ({ name, path, stat: { ...stat } });
    const stubAt = async (path: string) => (storage.has(path) ? stubOf(storage.get(path)!) : null);
    const storageAccess = {
        getFiles: async () => [...storage.values()].map(stubOf),
        getStub: stubAt,
        getFileStub: stubAt,
        hasPendingFileEvent: () => false,
        readStubContent: async (stub: UXFileInfoStub) => storage.get(stub.path) ?? false,
        ensureDir: async () => true,
        writeFileAuto: async (path: string, body: string | string[], times: { mtime: number }) => {
            storage.set(path, makeVaultFile(path, typeof body === "string" ? body : body.join(""), times.mtime));
            return true;
        },
        stat: async (path: string) => storage.get(path)?.stat ?? null,
        touched: async () => {},
        triggerFileEvent: vi.fn(),
        deleteVaultItem: async (target: string | { path: string }) => {
            storage.delete(typeof target === "string" ? target : target.path);
        },
    };
    const use: DatabaseUse = {
        isCurrent: () => true,
        runWhenReady: async (operation) => ({ ready: true, value: await operation() }),
    };
    const services = {
        API,
        path: pathService,
        setting,
        context: { events },
        events,
        database: { localDatabase, localDatabaseDirect: localDatabase, readiness: { capture: () => use } },
        vault: { isTargetFile: async () => true, isValidPath: () => true, isFileSizeTooLarge: () => false },
        storageAccess,
        conflict: { queueCheckFor: vi.fn(), queueCheckForIfOpen: vi.fn() },
        keyValueDB,
        fileReflectionProvenance: {
            listPaths: async () => [...provenance.keys()],
            get: async (key: FilePathWithPrefix) => provenance.get(key),
            set: async (key: FilePathWithPrefix, value: FileReflectionProvenanceRecord) => {
                provenance.set(key, value);
            },
            delete: async (key: FilePathWithPrefix) => {
                provenance.delete(key);
            },
        },
        fileProcessing: { processFileEvent: { addHandler: vi.fn() } },
        replication: { processSynchroniseResult: { addHandler: vi.fn() } },
    } as unknown as ServiceFileHandlerDependencies & ServiceDatabaseFileAccessDependencies;
    const access = new ServiceDatabaseFileAccessBase(services);
    services.databaseFileAccess = access;
    const fileHandler = new TestFileHandler(services);

    const paths = Array.from({ length: total }, (_, i) => `note-${String(i).padStart(3, "0")}.md`);
    const lastSeen: Record<string, number> = {};
    for (const [i, path] of paths.entries()) {
        const file = makeVaultFile(path, syncedBody(path));
        expect(await access.storeWithBaseRevision(file, undefined, true)).not.toBe(false);
        if (i >= missing) storage.set(path, file);
        if (i >= unseen) lastSeen[path] = SYNCED;
    }
    stored.set(FILE_STATUS_MAP_KEY, lastSeen);

    const host = { services, serviceModules: { fileHandler, storageAccess, databaseFileAccess: access } } as any;
    const meta = async (path: string) => {
        const entry = await access.fetchEntryMeta(path as FilePathWithPrefix, undefined, true);
        if (!entry) throw new Error(`No database entry for ${path}`);
        return entry;
    };
    return {
        storage,
        unseenPaths: paths.slice(0, unseen),
        candidatePaths: paths.slice(unseen, missing),
        meta,
        scan: async (options: Partial<FullScanOptions>) => {
            const result = await synchroniseAllFilesBetweenDBandStorage(host, vi.fn(), {} as any, {
                mode: FullScanModes.NEWER_WINS,
                ...options,
            });
            // Settle the scheduled save before the database is destroyed.
            await flushFileStatus(captureFileStatus(keyValueDB as any));
            return result;
        },
        /** Store a revision from another device, whose reflection has not reached storage. */
        arrive: async (path: string, body: string, mtime: number) => {
            const revision = await access.storeWithBaseRevision(
                makeVaultFile(path, body, mtime),
                (await meta(path))._rev,
                true
            );
            if (revision === false) throw new Error(`Could not store a revision of ${path}`);
            return revision;
        },
        /** Apply another device's deletion of a note, as replication does while the application is running. */
        deleteElsewhere: async (path: string) => {
            expect(await localDatabase.deleteDBEntry(path as FilePathWithPrefix)).toBe(true);
            await fileHandler._anyProcessReplicatedDoc(await meta(path));
        },
        /** The live database revisions which hold this content. */
        liveRevisionsWith: (path: string, body: string) =>
            access.findLiveContentRevisions(path as FilePathWithPrefix, body),
        dispose: async () => {
            localDatabase.offRemoteChunkFetchedHandler?.();
            await localDatabase.managers.teardownManagers();
            await db.destroy();
        },
    };
}

describe("an answer about offline deletions with the real file handler and an in-memory database", () => {
    it.each(DECISIONS)(
        "keeps the content of a file which returned beside an entry outside the question after the answer %s",
        async (decision) => {
            // Thirty notes, of which twenty are missing. Five of those have no record, so they are not candidates.
            const v = await createVault(30, 20, 5);
            try {
                const [outside] = v.unseenPaths;
                const returnedBody = "edited while the vault folder was not visible\n";
                const confirmOfflineDeletions = vi.fn(async () => {
                    // The folder becomes visible again while the question is open.
                    v.storage.set(outside, makeVaultFile(outside, returnedBody, SYNCED + 900_000));
                    return decision;
                });

                await v.scan({ confirmOfflineDeletions });

                expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(v.candidatePaths, 10);
                expect(await v.storage.get(outside)!.body.text()).toBe(returnedBody);
                // The returned file is newer than its entry, so the scan stored it instead of overwriting it. This
                // vault records no provenance, so the handler keeps the content beside the earlier revision.
                expect(await v.liveRevisionsWith(outside, returnedBody)).toHaveLength(1);
            } finally {
                await v.dispose();
            }
        }
    );

    it("keeps a revision which arrived while the host was asking, and restores it when it is newer", async () => {
        const v = await createVault(30, 20);
        try {
            const [newer, covered, ...unchanged] = v.candidatePaths;
            const newerBody = "edited on another device\n";
            const arrived: Record<string, string> = {};

            await v.scan({
                confirmOfflineDeletions: async () => {
                    // Replication stores both revisions; their reflection has not reached storage yet.
                    arrived[newer] = await v.arrive(newer, newerBody, SYNCED + 3_600_000);
                    arrived[covered] = await v.arrive(covered, "restored on another device\n", SYNCED - 3_600_000);
                    return OfflineDeletionDecisions.DELETE;
                },
            });

            // A revision newer than the last-seen record is restored.
            expect(await v.meta(newer)).toMatchObject({ _rev: arrived[newer] });
            expect(await v.storage.get(newer)!.body.text()).toBe(newerBody);
            // A revision which the record still covers stays in the database, for a later scan to decide.
            expect(await v.meta(covered)).toMatchObject({ _rev: arrived[covered] });
            expect((await v.meta(covered)).deleted).toBeFalsy();
            expect(v.storage.has(covered)).toBe(false);
            for (const path of unchanged) expect((await v.meta(path)).deleted).toBe(true);
        } finally {
            await v.dispose();
        }
    });

    it("asks again about files left for later once another device has deleted one of them", async () => {
        // Thirty notes, of which eleven are missing: one more than the limit of ten.
        const v = await createVault(30, 11);
        try {
            const confirmOfflineDeletions = vi.fn<Confirmation>(async () => OfflineDeletionDecisions.LATER);
            await v.scan({ confirmOfflineDeletions });
            expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(v.candidatePaths, 10);

            // While the application is running, another device deletes one of the eleven.
            const [gone, ...missing] = v.candidatePaths;
            await v.deleteElsewhere(gone);
            await v.scan({ confirmOfflineDeletions });

            // Ten candidates are within the limit, so only the earlier answer makes the scan ask.
            expect(confirmOfflineDeletions).toHaveBeenCalledTimes(2);
            expect(confirmOfflineDeletions).toHaveBeenLastCalledWith(missing, 10);
            for (const path of missing) expect((await v.meta(path)).deleted).toBeFalsy();

            // The person now confirms the deletions, and the scan records them.
            confirmOfflineDeletions.mockResolvedValueOnce(OfflineDeletionDecisions.DELETE);
            await v.scan({ confirmOfflineDeletions });

            expect(confirmOfflineDeletions).toHaveBeenCalledTimes(3);
            for (const path of missing) expect((await v.meta(path)).deleted).toBe(true);
        } finally {
            await v.dispose();
        }
    });
});
