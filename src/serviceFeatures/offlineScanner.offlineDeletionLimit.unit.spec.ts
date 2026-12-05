import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseUse } from "@lib/services/base/IService";
import { EVEN } from "@lib/common/models/shared.const.symbols";
import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE, type FilePathWithPrefix, type MetaEntry } from "@lib/common/types";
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
    type FullScanOptions,
} from "./offlineScanner";
import { captureFileStatus, loadFileStatus, rememberFileMTime } from "./offlineScanner/fileStatus";
import { collectOfflineLocalDeletions } from "./offlineScanner/scan.filePair";

const TOTAL_PAIRS = 155;
const LAST_SEEN = 2_000_000;
const DOC_MTIME = 1_000_000;

function readyScanDatabase<T>(localDatabase: T) {
    const use: DatabaseUse = {
        isCurrent: () => true,
        runWhenReady: async (operation) => ({ ready: true, value: await operation() }),
    };
    return { localDatabase, localDatabaseDirect: localDatabase, readiness: { capture: () => use } };
}

function makeDoc(path: string, options: { deleted?: boolean; mtime?: number; conflicts?: string[] } = {}): MetaEntry {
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

/**
 * Build a scan of 155 pairs: `candidates` database-only entries whose files were seen on an earlier run and
 * `unseen` database-only entries without a last-seen record, padded with deleted database-only entries, which
 * the scan skips without I/O.
 */
function createScan(candidates: number, unseen = 0) {
    const docs: MetaEntry[] = [];
    let persisted: Record<string, number> = {};
    for (let i = 0; i < TOTAL_PAIRS; i++) {
        const kind = i < candidates ? "missing" : i < candidates + unseen ? "unseen" : "deleted";
        const path = `${kind}-${String(i).padStart(3, "0")}.md`;
        docs.push(makeDoc(path, { deleted: kind === "deleted" }));
        if (kind === "missing") persisted[path] = LAST_SEEN;
    }
    const kvDB = {
        get: vi.fn(async () => ({ ...persisted })),
        set: vi.fn(async (_key: string, value: Record<string, number>) => {
            persisted = { ...value };
        }),
    };
    const fileHandler = {
        deleteFileFromDB: vi.fn(async (_path: string) => true),
        reflectDatabaseEntry: vi.fn(async () => ({ status: "completed" as const })),
    };
    const confirm = new HeadlessConfirm();
    const host = {
        services: {
            context: createServiceContext(),
            API: { confirm },
            setting: { currentSettings: () => ({ handleFilenameCaseSensitive: true }) },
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
            database: readyScanDatabase({
                findAllNormalDocs: vi.fn(async function* () {
                    yield* docs;
                }),
            }),
            keyValueDB: { kvDB },
        },
        serviceModules: { storageAccess: { getFiles: vi.fn(async () => []) }, fileHandler },
    } as any;
    const log = vi.fn<LogFunction>();
    const pathsOf = (kind: string) => docs.filter((doc) => doc.path.startsWith(`${kind}-`)).map((doc) => doc.path);
    const candidatePaths = pathsOf("missing");
    const unseenPaths = pathsOf("unseen");
    const scan = async (options: Partial<FullScanOptions> = {}) => {
        const result = await synchroniseAllFilesBetweenDBandStorage(host, log, {} as any, {
            mode: FullScanModes.NEWER_WINS,
            ...options,
        });
        await vi.runAllTimersAsync();
        return result;
    };
    return { host, fileHandler, confirm, log, candidatePaths, unseenPaths, scan, persisted: () => persisted };
}

describe("offline deletion limit", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("allows ten deletions or a tenth of the compared pairs, whichever is larger", () => {
        expect(getOfflineDeletionLimit(0)).toBe(10);
        expect(getOfflineDeletionLimit(100)).toBe(10);
        expect(getOfflineDeletionLimit(155)).toBe(16);
        expect(getOfflineDeletionLimit(1000)).toBe(100);
    });

    it("records sixteen of 155 offline deletions without asking", async () => {
        const f = createScan(16);
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.LATER);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).not.toHaveBeenCalled();
        expect(f.fileHandler.deleteFileFromDB.mock.calls.map(([path]) => path).sort()).toEqual(f.candidatePaths);
        expect(f.persisted()).toEqual({});
    });

    it("asks before recording seventeen and deletes the counted paths when confirmed", async () => {
        const f = createScan(17);
        const confirmOfflineDeletions = vi.fn(async () => OfflineDeletionDecisions.DELETE);

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        // The applied deletions are exactly the planned candidates.
        expect(f.fileHandler.deleteFileFromDB.mock.calls.map(([path]) => path).sort()).toEqual(f.candidatePaths);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({});
    });

    it("keeps a deletion which appears after the candidates were counted", async () => {
        const f = createScan(17, 1);
        const [uncounted] = f.unseenPaths;
        const confirmOfflineDeletions = vi.fn(async () => {
            // A record written while the host is asking turns this entry into a deletion which the plan did not count.
            rememberFileMTime(captureFileStatus(f.host.services.keyValueDB), uncounted, LAST_SEEN);
            return OfflineDeletionDecisions.DELETE;
        });

        await f.scan({ confirmOfflineDeletions });

        expect(confirmOfflineDeletions).toHaveBeenCalledExactlyOnceWith(f.candidatePaths, 16);
        expect(f.fileHandler.deleteFileFromDB.mock.calls.map(([path]) => path).sort()).toEqual(f.candidatePaths);
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({ [uncounted]: LAST_SEEN });
    });

    it("restores the files and records the database times when asked to restore", async () => {
        const f = createScan(17);

        await f.scan({ confirmOfflineDeletions: async () => OfflineDeletionDecisions.RESTORE });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).toHaveBeenCalledTimes(17);
        expect(f.persisted()).toEqual(Object.fromEntries(f.candidatePaths.map((path) => [path, DOC_MTIME])));
    });

    it.each([
        { name: "the host chooses later", confirm: async () => OfflineDeletionDecisions.LATER },
        { name: "the host cannot ask", confirm: undefined },
        {
            name: "the question fails",
            confirm: async (): Promise<typeof OfflineDeletionDecisions.DELETE> => {
                throw new Error("dialogue unavailable");
            },
        },
        { name: "the answer is unrecognised", confirm: async () => "everything" as never },
    ])("keeps the files and their last-seen records when $name", async ({ confirm }) => {
        const f = createScan(17);

        await f.scan({ confirmOfflineDeletions: confirm });

        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.fileHandler.reflectDatabaseEntry).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(Object.fromEntries(f.candidatePaths.map((path) => [path, LAST_SEEN])));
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
        expect(opt.defaultAction).toBe(buttons[2]);
        expect(f.fileHandler.deleteFileFromDB).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual(Object.fromEntries(f.candidatePaths.map((path) => [path, LAST_SEEN])));
    });
});

describe("createOfflineDeletionConfirmation", () => {
    const paths = Array.from({ length: 17 }, (_, i) => `missing-${i}.md` as FilePathWithPrefix);

    function createHost(answer: (buttons: readonly string[]) => string | false) {
        const askSelectStringDialogue = vi.fn(async (_message: string, buttons: readonly string[], _opt: unknown) =>
            answer(buttons)
        );
        const host = { services: { context: createServiceContext(), API: { confirm: { askSelectStringDialogue } } } };
        return { host: host as any, askSelectStringDialogue };
    }

    it("lists only the first ten paths and defaults to deciding later", async () => {
        const { host, askSelectStringDialogue } = createHost((buttons) => buttons[0]);

        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBe(OfflineDeletionDecisions.DELETE);

        const [message, buttons, opt] = askSelectStringDialogue.mock.calls[0];
        expect(buttons).toHaveLength(3);
        expect(opt).toMatchObject({ defaultAction: buttons[2] });
        expect(message).toContain("17");
        expect(message).toContain("16");
        expect(message).toContain("missing-9.md");
        expect(message).not.toContain("missing-10.md");
        expect(message).toContain("7");
    });

    it.each([
        { answer: (buttons: readonly string[]) => buttons[1], expected: OfflineDeletionDecisions.RESTORE },
        { answer: (buttons: readonly string[]) => buttons[2], expected: OfflineDeletionDecisions.LATER },
        { answer: () => false as const, expected: OfflineDeletionDecisions.LATER },
        { answer: () => "something else", expected: OfflineDeletionDecisions.LATER },
    ])("maps a dialogue answer to $expected", async ({ answer, expected }) => {
        const { host } = createHost(answer);
        await expect(createOfflineDeletionConfirmation(host)(paths, 16)).resolves.toBe(expected);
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
        const pairs = [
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
