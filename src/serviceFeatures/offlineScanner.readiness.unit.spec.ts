import { describe, expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { ContentReadError } from "@lib/common/LSError";
import { BASE_IS_NEW, EVEN } from "@lib/common/models/shared.const.symbols";
import { DEFAULT_SETTINGS, LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE, type DocumentID } from "@lib/common/types";
import { DatabaseUseNotifier } from "@lib/services/base/DatabaseUseNotifier";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { ExtraOnRemote, performFullScan, VaultScanResults, type FullScanOptions } from "./offlineScanner";

function makeFile(path: string) {
    return { path, stat: { size: 4, mtime: 10000 } };
}

function makeDocument(path: string) {
    return { _id: path, _rev: "1-test", path, type: "newnote", children: [], size: 4, mtime: 10000 };
}

function makeDatabase(paths: string[] = []) {
    return {
        findAllDocs: vi.fn(async function* () {}),
        findAllNormalDocs: vi.fn(async function* () {
            yield* paths.map(makeDocument);
        }),
    };
}

function fixture(paths: string[] = [], documents: string[] = []) {
    let files = paths.map(makeFile);
    let owner = makeDatabase(documents);
    const readiness = new DatabaseUseNotifier({
        isClosing: () => false,
        isReady: () => true,
        isSelectionCurrent: () => true,
        reportCheckError: vi.fn(),
    });
    const runWhenReady = vi.spyOn(readiness.capture(), "runWhenReady");
    const getLocalDatabase = vi.fn(() => owner);
    const onLocalDatabaseError = vi.fn(async (_database: unknown, _error: unknown) => true);
    const database = {
        readiness,
        get localDatabaseDirect() {
            return owner;
        },
        get localDatabase() {
            return getLocalDatabase();
        },
        onLocalDatabaseError,
    };
    const settings = {
        ...DEFAULT_SETTINGS,
        isConfigured: true,
        handleFilenameCaseSensitive: true,
        automaticallyDeleteMetadataOfDeletedFiles: 1,
    };
    const kv = { get: vi.fn().mockResolvedValue(undefined), set: vi.fn() };
    let selectedKV = kv;
    const fileHandler = {
        storeFileToDB: vi.fn(async (_file: { path: string }) => true),
        deleteFileFromDBIfStorageMissing: vi.fn(async (_path: string) => "deleted" as const),
        canSkipUnchangedFile: vi.fn(async (_file: { path: string }) => false),
        tryRecordUntrackedFileRevision: vi.fn().mockResolvedValue(false),
    };
    const getFiles = vi.fn(async () => files);
    const deleteFromStorage = vi.fn(async (_path: string) => {});
    const compareFileFreshness = vi.fn(() => BASE_IS_NEW as typeof BASE_IS_NEW | typeof EVEN);
    const host = {
        services: {
            context: createServiceContext(),
            database,
            keyValueDB: {
                get kvDB() {
                    return selectedKV;
                },
            },
            setting: { currentSettings: () => settings },
            vault: {
                isTargetFile: vi.fn().mockResolvedValue(true),
                isValidPath: vi.fn().mockReturnValue(true),
                isFileSizeTooLarge: vi.fn().mockReturnValue(false),
            },
            path: {
                getPath: (doc: { path: string }) => doc.path,
                path2id: async (path: string) => path,
                compareFileFreshness,
            },
        },
        serviceModules: {
            storageAccess: { getFiles, delete: deleteFromStorage },
            fileHandler,
        },
    };
    const log = vi.fn();
    const errors = { showError: vi.fn(), clearError: vi.fn() };
    return {
        begin: (showingNotice = false, options: Partial<FullScanOptions> = {}) =>
            performFullScan(host as any, log, errors as any, {
                continueOnFileFailure: true,
                showingNotice,
                strictContentCheck: false,
                ...options,
            }),
        hold: () => {
            readiness.hold();
            return (ready: boolean) => readiness.resume(async () => ready);
        },
        replace: (next: typeof owner, explicit: boolean) => {
            owner = next;
            if (explicit) {
                readiness.invalidate();
            }
        },
        list: (next: string[]) => {
            files = next.map(makeFile);
        },
        replaceKV: (next: typeof kv) => {
            selectedKV = next;
        },
        owner,
        runWhenReady,
        getLocalDatabase,
        onLocalDatabaseError,
        kv,
        fileHandler,
        deleteFromStorage,
        getFiles,
        compareFileFreshness,
        log,
    };
}

describe("offline scan database readiness", () => {
    it("waits before reading the initialised marker or expired deletion history", async () => {
        const scan = fixture();
        const resume = scan.hold();
        const outcome = scan.begin(true);

        await vi.waitFor(() =>
            expect(scan.runWhenReady.mock.calls.length > 0 || scan.kv.get.mock.calls.length > 0).toBe(true)
        );
        expect(scan.kv.get).not.toHaveBeenCalled();
        expect(scan.owner.findAllDocs).not.toHaveBeenCalled();
        resume(true);

        await expect(outcome).resolves.toBe(VaultScanResults.COMPLETED);
        expect(scan.owner.findAllDocs).toHaveBeenCalledOnce();
        expect(scan.kv.set).toHaveBeenCalledWith("initialized", true);
        expect(scan.log).toHaveBeenCalledWith("Initialisation complete.", LOG_LEVEL_NOTICE, "syncAll");
    });

    it.each(["healthy", "new-selection"] as const)(
        "checks readiness again after the unchanged-Metadata check with a %s database",
        async (result) => {
            const path = "equal-time.md";
            const scan = fixture([path], [path]);
            const unchanged = promiseWithResolvers<boolean>();
            scan.compareFileFreshness.mockReturnValue(EVEN);
            scan.fileHandler.canSkipUnchangedFile.mockReturnValue(unchanged.promise);

            const outcome = scan.begin();
            await vi.waitFor(() => expect(scan.fileHandler.canSkipUnchangedFile).toHaveBeenCalledOnce());
            const resume = scan.hold();
            const admissionsBefore = scan.runWhenReady.mock.calls.length;
            unchanged.resolve(false);

            await vi.waitFor(() => expect(scan.runWhenReady.mock.calls.length).toBeGreaterThan(admissionsBefore));
            expect(scan.fileHandler.tryRecordUntrackedFileRevision).not.toHaveBeenCalled();
            expect(scan.fileHandler.storeFileToDB).not.toHaveBeenCalled();

            if (result === "new-selection") {
                scan.replace(makeDatabase([path]), true);
            }
            await resume(true);
            if (result === "healthy") {
                await expect(outcome).resolves.toBe(VaultScanResults.COMPLETED);
                expect(scan.fileHandler.tryRecordUntrackedFileRevision).toHaveBeenCalledOnce();
                expect(scan.fileHandler.storeFileToDB).toHaveBeenCalledOnce();
            } else {
                await expect(outcome).resolves.toBe(VaultScanResults.FAILED);
                expect(scan.fileHandler.tryRecordUntrackedFileRevision).not.toHaveBeenCalled();
                expect(scan.fileHandler.storeFileToDB).not.toHaveBeenCalled();
                expect(scan.kv.set).not.toHaveBeenCalledWith("initialized", true);
            }
        }
    );

    it.each(["healthy", "recovered", "new-selection", "unavailable"] as const)(
        "settles the admitted ten files before continuing a %s database",
        async (result) => {
            const paths = Array.from({ length: 12 }, (_, index) => `file-${index}.md`);
            const started = promiseWithResolvers<void>();
            const finishActive = promiseWithResolvers<boolean>();
            const finishTenth = promiseWithResolvers<boolean>();
            const scan = fixture(paths);
            const active = new Set<string>();
            scan.fileHandler.storeFileToDB.mockImplementation(async ({ path }) => {
                if (active.size < 10) {
                    active.add(path);
                    if (active.size === 10) {
                        started.resolve();
                        if (result === "recovered") {
                            return finishTenth.promise;
                        }
                    }
                    return finishActive.promise;
                }
                return true;
            });
            const outcome = scan.begin();
            await started.promise;

            const resume = scan.hold();
            const readsBeforeHold = scan.runWhenReady.mock.calls.length;
            finishActive.resolve(true);
            await vi.waitFor(() =>
                expect(
                    scan.runWhenReady.mock.calls.length > readsBeforeHold ||
                        scan.fileHandler.storeFileToDB.mock.calls.length > 10
                ).toBe(true)
            );
            expect(scan.fileHandler.storeFileToDB).toHaveBeenCalledTimes(10);

            const nextOwner = makeDatabase();
            if (result === "recovered" || result === "new-selection") {
                scan.list(["new-file.md"]);
                scan.replace(nextOwner, result === "new-selection");
            }
            const readsBeforeResume = scan.getLocalDatabase.mock.calls.length;
            resume(result !== "unavailable");
            if (result === "recovered") {
                await vi.waitFor(() =>
                    expect(scan.getLocalDatabase.mock.calls.length).toBeGreaterThan(readsBeforeResume)
                );
                expect(scan.getFiles).toHaveBeenCalledOnce();
                expect(scan.fileHandler.storeFileToDB).toHaveBeenCalledTimes(10);
                finishTenth.resolve(true);
            }
            await expect(outcome).resolves.toBe(
                result === "unavailable" || result === "new-selection"
                    ? VaultScanResults.FAILED
                    : VaultScanResults.COMPLETED
            );
            const subsequent = scan.fileHandler.storeFileToDB.mock.calls.slice(10).map(([file]) => file.path);
            if (result === "healthy") {
                expect(subsequent.sort()).toEqual(paths.filter((path) => !active.has(path)).sort());
                expect(scan.getFiles).toHaveBeenCalledOnce();
            } else if (result === "recovered") {
                expect(subsequent).toEqual(["new-file.md"]);
                expect(scan.getFiles).toHaveBeenCalledTimes(2);
                expect(nextOwner.findAllNormalDocs).toHaveBeenCalledOnce();
            } else {
                expect(subsequent).toEqual([]);
                expect(nextOwner.findAllNormalDocs).not.toHaveBeenCalled();
                expect(scan.kv.set).not.toHaveBeenCalledWith("initialized", true);
                expect(
                    scan.log.mock.calls.every(([message]) => !String(message).startsWith("Synchronisation completed"))
                ).toBe(true);
            }
        }
    );

    it("does not write delayed observations into a replacement selection's key-value store", async () => {
        vi.useFakeTimers();
        try {
            const scan = fixture(["file.md"]);
            const replacementKV = { get: vi.fn(), set: vi.fn() };
            scan.fileHandler.storeFileToDB.mockImplementation(async () => {
                scan.replace(makeDatabase(), true);
                scan.replaceKV(replacementKV);
                return true;
            });

            await expect(scan.begin()).resolves.toBe(VaultScanResults.FAILED);
            await vi.runAllTimersAsync();
            expect(replacementKV.set).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("reports a delayed last-seen write failure through the scan logger", async () => {
        vi.useFakeTimers();
        try {
            const scan = fixture(["file.md"]);
            const error = new Error("Last-seen write failed");
            scan.kv.set.mockImplementation(async (key: string) => {
                if (key === "fileStatusMap") {
                    throw error;
                }
            });

            await expect(scan.begin()).resolves.toBe(VaultScanResults.COMPLETED);
            expect(scan.log).not.toHaveBeenCalledWith(error, LOG_LEVEL_VERBOSE);
            await vi.runAllTimersAsync();

            expect(scan.kv.set).toHaveBeenCalledWith("fileStatusMap", expect.any(Object));
            expect(scan.log.mock.calls.filter(([message]) => message === error)).toEqual([[error, LOG_LEVEL_VERBOSE]]);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(["storage", "database"] as const)(
        "keeps the replacement store untouched when a %s deletion finishes after a database switch",
        async (side) => {
            vi.useFakeTimers();
            try {
                const path = "deleted.md";
                const scan = side === "storage" ? fixture([path]) : fixture([], [path]);
                const started = promiseWithResolvers<void>();
                const finish = promiseWithResolvers<boolean>();
                if (side === "storage") {
                    scan.deleteFromStorage.mockImplementation(async () => {
                        started.resolve();
                        await finish.promise;
                    });
                } else {
                    scan.kv.get.mockImplementation(async (key: string) =>
                        key === "fileStatusMap" ? { [path]: 10000 } : undefined
                    );
                    scan.fileHandler.deleteFileFromDBIfStorageMissing.mockImplementation(async () => {
                        started.resolve();
                        await finish.promise;
                        return "deleted" as const;
                    });
                }
                const options = side === "storage" ? { extraOnRemote: ExtraOnRemote.DELETE_LOCAL_MISSING } : {};
                const outcome = scan.begin(false, options);
                await started.promise;

                const replacement = { get: vi.fn(), set: vi.fn() };
                scan.replace(makeDatabase(), true);
                scan.replaceKV(replacement);
                finish.resolve(true);
                await expect(outcome).resolves.toBe(VaultScanResults.FAILED);
                await vi.runAllTimersAsync();

                expect(replacement.set).not.toHaveBeenCalled();
            } finally {
                vi.useRealTimers();
            }
        }
    );

    it("offers a metadata read failure to the current owner without falling through to storage writes", async () => {
        const paths = ["unreadable.md", "healthy.md"];
        const scan = fixture(paths, paths);
        const observed = new ContentReadError({
            documentId: "unreadable.md" as DocumentID,
            resources: ["local-database"],
            cause: new Error("individual metadata read failed"),
        });
        scan.compareFileFreshness.mockReturnValue(EVEN);
        scan.fileHandler.canSkipUnchangedFile.mockImplementation(async ({ path }) => {
            if (path === "unreadable.md") throw observed;
            return true;
        });

        await expect(scan.begin()).resolves.toBe(VaultScanResults.COMPLETED_WITH_FILE_FAILURES);
        expect(scan.onLocalDatabaseError).toHaveBeenCalledExactlyOnceWith(scan.owner, observed);
        expect(scan.fileHandler.canSkipUnchangedFile).toHaveBeenCalledTimes(2);
        expect(scan.fileHandler.tryRecordUntrackedFileRevision).not.toHaveBeenCalled();
        expect(scan.fileHandler.storeFileToDB).not.toHaveBeenCalled();
        expect(scan.log).toHaveBeenCalledWith(observed, LOG_LEVEL_VERBOSE);
        const notices = scan.log.mock.calls.filter(([, level]) => level === LOG_LEVEL_NOTICE);
        expect(notices).toEqual([
            [
                expect.stringContaining(
                    "Synchronisation completed: 2 files processed (0 completed, 1 skipped, 1 failed)"
                ),
                LOG_LEVEL_NOTICE,
                "syncAll",
            ],
        ]);
        expect(notices[0][0]).not.toContain("unreadable.md");
        expect(scan.log).toHaveBeenCalledWith(
            expect.stringContaining("Offline scan failed to synchronise unreadable.md"),
            LOG_LEVEL_VERBOSE
        );
    });

    it.each(["completed reconciliation", "verified unchanged metadata"] as const)(
        "checks a later local failure after a healthy check and fresh %s",
        async (healthyWork) => {
            const firstFiles = Array.from({ length: 10 }, (_, index) => `file-${index}.md`);
            const paths = [...firstFiles, "fresh-healthy.md", "later-loss.md"];
            const scan = fixture(paths, paths);
            const firstTen = promiseWithResolvers<void>();
            const finishFirstTen = promiseWithResolvers<void>();
            const finishLaterRead = promiseWithResolvers<void>();
            const firstCheck = promiseWithResolvers<boolean>();
            const firstError = new ContentReadError({
                documentId: firstFiles[0] as DocumentID,
                resources: ["local-database"],
                cause: new Error("isolated document failure"),
            });
            const laterError = new ContentReadError({
                documentId: "later-loss.md" as DocumentID,
                resources: ["local-database"],
                cause: new Error("later physical failure"),
            });
            scan.onLocalDatabaseError
                .mockImplementationOnce(async () => {
                    const resume = scan.hold();
                    const ready = await firstCheck.promise;
                    resume(ready);
                    return ready;
                })
                .mockImplementationOnce(async () => {
                    scan.hold()(false);
                    return false;
                });
            scan.compareFileFreshness.mockReturnValue(EVEN);
            let initialReads = 0;
            scan.fileHandler.canSkipUnchangedFile.mockImplementation(async ({ path }) => {
                if (firstFiles.includes(path)) {
                    initialReads++;
                    if (initialReads === 10) {
                        firstTen.resolve();
                    }
                    await finishFirstTen.promise;
                    if (path === firstFiles[0]) {
                        throw firstError;
                    }
                    return true;
                }
                if (path === "later-loss.md") {
                    await finishLaterRead.promise;
                    throw laterError;
                }
                return healthyWork === "verified unchanged metadata";
            });

            const outcome = scan.begin();
            await firstTen.promise;
            finishFirstTen.resolve();
            await vi.waitFor(() => expect(scan.onLocalDatabaseError).toHaveBeenCalledOnce());
            expect(scan.fileHandler.canSkipUnchangedFile).toHaveBeenCalledTimes(10);
            firstCheck.resolve(true);
            if (healthyWork === "verified unchanged metadata") {
                await vi.waitFor(() =>
                    expect(scan.log).toHaveBeenCalledWith(
                        expect.stringContaining(
                            "fresh-healthy.md skipped using unchanged storage and revision metadata"
                        ),
                        expect.any(Number)
                    )
                );
                expect(scan.fileHandler.storeFileToDB).not.toHaveBeenCalled();
            } else {
                await vi.waitFor(() => expect(scan.fileHandler.storeFileToDB).toHaveBeenCalledOnce());
            }
            finishLaterRead.resolve();

            await expect(outcome).resolves.toBe(VaultScanResults.FAILED);
            expect(scan.onLocalDatabaseError.mock.calls).toEqual([
                [scan.owner, firstError],
                [scan.owner, laterError],
            ]);
            expect(scan.kv.set).not.toHaveBeenCalledWith("initialized", true);
            expect(scan.log.mock.calls.filter(([, level]) => level === LOG_LEVEL_NOTICE)).toEqual([]);
        }
    );

    it("reports the failed count once and keeps path diagnostics in the log", async () => {
        const paths = ["failed-1.md", "failed-2.md", "failed-3.md", "failed-4.md"];
        const scan = fixture(paths);
        scan.fileHandler.storeFileToDB.mockRejectedValue(new Error("synthetic failure"));

        await expect(scan.begin(true)).resolves.toBe(VaultScanResults.COMPLETED_WITH_FILE_FAILURES);
        const notices = scan.log.mock.calls.filter(([, level]) => level === LOG_LEVEL_NOTICE);
        expect(notices).toEqual([
            ["Initialising", LOG_LEVEL_NOTICE, "syncAll"],
            [
                expect.stringContaining(
                    "Synchronisation completed: 4 files processed (0 completed, 0 skipped, 4 failed)"
                ),
                LOG_LEVEL_NOTICE,
                "syncAll",
            ],
        ]);
        for (const path of paths) {
            expect(scan.log).toHaveBeenCalledWith(
                expect.stringContaining(`Offline scan failed to synchronise ${path}`),
                LOG_LEVEL_VERBOSE
            );
            expect(notices.every(([message]) => !String(message).includes(path))).toBe(true);
        }
    });
});
