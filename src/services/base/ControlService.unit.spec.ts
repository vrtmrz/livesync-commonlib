import { describe, expect, it, vi } from "vitest";
import type { FilePathWithPrefix } from "@lib/common/types";
import { ControlService, type ControlServiceDependencies, type StartupScanPolicy } from "./ControlService.ts";
import { ServiceContext } from "./ServiceBase.ts";
import { InjectableDatabaseEventService } from "../implements/injectable/InjectableDatabaseEventService";
import {
    VaultScanResults,
    type OfflineDeletionLimitReport,
    type VaultScanOptions,
    type VaultScanResult,
} from "./VaultScanResult.ts";

vi.mock("octagonal-wheels/concurrency/task", () => ({
    cancelAllPeriodicTask: vi.fn(),
    cancelAllTasks: vi.fn(),
}));

vi.mock("octagonal-wheels/concurrency/processor", () => ({
    stopAllRunningProcessors: vi.fn(),
}));

describe("ControlService unload", () => {
    it("reports failed unload preparation after completing resource cleanup", async () => {
        const close = vi.fn(async () => {});
        const onAppUnload = vi.fn(async () => []);
        const onUnload = vi.fn(async () => true);
        const service = new ControlService(new ServiceContext(), {
            appLifecycleService: {
                onLoaded: { addHandler: vi.fn() },
                onBeforeUnload: vi.fn(async () => false),
                onAppUnload,
                onUnload,
            },
            databaseService: { closeDatabase: close },
            APIService: { addLog: vi.fn() },
        } as unknown as ControlServiceDependencies);
        await expect(service.onUnload()).rejects.toThrow("Unload preparation failed");
        expect(onAppUnload).toHaveBeenCalledOnce();
        expect(onUnload).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
    });

    it("awaits lifecycle-owned Replicator retirement before closing the local database", async () => {
        const order: string[] = [];
        const closeReplication = vi.fn();
        const getActiveReplicator = vi.fn(() => ({ closeReplication }));
        const dependencies = {
            appLifecycleService: {
                onLoaded: { addHandler: vi.fn() },
                onBeforeUnload: vi.fn(async () => true),
                onAppUnload: vi.fn(async () => []),
                onUnload: vi.fn(async () => {
                    order.push("lifecycle-unload");
                    return true;
                }),
            },
            replicatorService: { getActiveReplicator },
            settingService: {},
            databaseService: {
                closeDatabase: vi.fn(async () => {
                    order.push("database-close");
                }),
            },
            fileProcessingService: {},
            APIService: { addLog: vi.fn() },
        } as unknown as ControlServiceDependencies;
        const service = new ControlService(new ServiceContext(), dependencies);

        await service.onUnload();

        expect(order).toEqual(["lifecycle-unload", "database-close"]);
        expect(getActiveReplicator).not.toHaveBeenCalled();
        expect(closeReplication).not.toHaveBeenCalled();
    });
});


describe("ControlService local completion", () => {
    function createService(commit: () => Promise<boolean>) {
        const dependencies = {
            appLifecycleService: {
                onLoaded: { addHandler: vi.fn() },
                onSuspending: vi.fn(async () => true),
                isSuspended: vi.fn(() => false),
                onResuming: vi.fn(async () => true),
                onResumed: vi.fn(async () => true),
            },
            settingService: {
                onBeforeRealiseSetting: vi.fn(async () => true),
                onRealiseSetting: vi.fn(async () => true),
                onSettingRealised: vi.fn(async () => true),
            },
            databaseService: { localDatabase: { refreshSettings: vi.fn() } },
            fileProcessingService: { commitPendingFileEvents: vi.fn(commit) },
            APIService: { addLog: vi.fn() },
        };
        const service = new ControlService(new ServiceContext(), dependencies as unknown as ControlServiceDependencies);
        return { service, dependencies };
    }

    it("does not realise settings or resume after local file processing fails", async () => {
        const { service, dependencies } = createService(async () => false);
        await expect(service.applySettings()).rejects.toThrow();
        expect(dependencies.settingService.onRealiseSetting).not.toHaveBeenCalled();
        expect(dependencies.appLifecycleService.onResuming).not.toHaveBeenCalled();
        expect(dependencies.settingService.onSettingRealised).not.toHaveBeenCalled();
    });

    it("waits for local processing before resuming settings", async () => {
        let complete!: (result: boolean) => void;
        const pending = new Promise<boolean>((resolve) => { complete = resolve; });
        const { service, dependencies } = createService(() => pending);
        const applying = service.applySettings();
        try {
            await vi.waitFor(() => expect(dependencies.fileProcessingService.commitPendingFileEvents).toHaveBeenCalled());
            expect(dependencies.settingService.onRealiseSetting).not.toHaveBeenCalled();
        } finally {
            complete(true);
            await applying;
        }
        expect(dependencies.appLifecycleService.onResuming).toHaveBeenCalledOnce();
    });
});

describe("ControlService startup preparation", () => {
    it("uses the regular policy for default and headless start-up", async () => {
        const context = new ServiceContext();
        const databaseEvents = new InjectableDatabaseEventService(context);
        const initialiseDatabase = vi.fn(async () => VaultScanResults.COMPLETED);
        databaseEvents.initialiseDatabase.addHandler(initialiseDatabase);
        const service = new ControlService(context, {
            appLifecycleService: { onLoaded: { addHandler: vi.fn() } },
            APIService: { addLog: vi.fn() },
            databaseEventService: databaseEvents,
        } as unknown as ControlServiceDependencies);

        await expect(service.prepareDatabaseForStartup()).resolves.toBe(true);

        expect(initialiseDatabase).toHaveBeenCalledExactlyOnceWith(false, false, false, true, {
            strictContentCheck: true,
            onOfflineDeletionLimitExceeded: expect.any(Function),
        });
    });

    describe("offline deletion limit", () => {
        const LIMIT = 10;
        const notes = (from: number, count: number) =>
            Array.from({ length: count }, (_, i) => `Folder/note-${from + i}.md` as FilePathWithPrefix);
        const twelve = notes(1, 12);
        type Review = (report: OfflineDeletionLimitReport) => Promise<boolean> | boolean;

        /**
         * A host whose scan stops, as the offline scanner does, while more files than the limit are missing, unless
         * every one of them is confirmed or the scan was asked to ignore the limit. Otherwise the scan records what
         * is missing and returns `outcome`.
         */
        function createHost(
            initiallyMissing: FilePathWithPrefix[],
            review?: Review,
            policy?: Partial<StartupScanPolicy>
        ) {
            const state = {
                missing: [...initiallyMissing],
                outcome: VaultScanResults.COMPLETED as VaultScanResult,
                honoursConfirmation: true,
            };
            const recorded: FilePathWithPrefix[] = [];
            /** The confirmed paths which each scan was given, copied when the scan was called. */
            const confirmedAtScan: (FilePathWithPrefix[] | undefined)[] = [];
            const context = new ServiceContext();
            const databaseEvents = new InjectableDatabaseEventService(context);
            const initialiseDatabase = vi.fn(
                async (
                    _showingNotice?: boolean,
                    _reopenDatabase?: boolean,
                    _ignoreSuspending?: boolean,
                    _continueOnFileFailure?: boolean,
                    options?: VaultScanOptions
                ) => {
                    const confirmed = options?.confirmedOfflineDeletions;
                    confirmedAtScan.push(confirmed === undefined ? undefined : [...confirmed]);
                    const everyOneConfirmed =
                        state.honoursConfirmation &&
                        confirmed !== undefined &&
                        state.missing.every((path) => confirmed.has(path));
                    const proceeds = everyOneConfirmed || options?.ignoreOfflineDeletionLimit === true;
                    if (state.missing.length > LIMIT && !proceeds) {
                        options?.onOfflineDeletionLimitExceeded?.({ paths: [...state.missing], limit: LIMIT });
                        return VaultScanResults.FAILED;
                    }
                    if (state.outcome !== VaultScanResults.FAILED) recorded.push(...state.missing);
                    return state.outcome;
                }
            );
            databaseEvents.initialiseDatabase.addHandler(initialiseDatabase);
            const reviewed = vi.fn<Review>(review ?? (() => false));
            const addLog = vi.fn();
            class HostControlService extends ControlService {
                protected override getStartupScanPolicy(): StartupScanPolicy {
                    return { ...super.getStartupScanPolicy(), ...policy };
                }
                protected override async reviewOfflineDeletionsAtStartup(report: OfflineDeletionLimitReport) {
                    return review === undefined
                        ? await super.reviewOfflineDeletionsAtStartup(report)
                        : await reviewed(report);
                }
            }
            const service = new HostControlService(context, {
                appLifecycleService: { onLoaded: { addHandler: vi.fn() } },
                APIService: { addLog },
                databaseEventService: databaseEvents,
            } as unknown as ControlServiceDependencies);
            const ignored = () => initialiseDatabase.mock.calls.map((call) => call[4]?.ignoreOfflineDeletionLimit);
            return { service, state, recorded, confirmedAtScan, initialiseDatabase, reviewed, addLog, ignored };
        }

        it("stays stopped on a host which does not review", async () => {
            const host = createHost(twelve);

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.initialiseDatabase).toHaveBeenCalledOnce();
            expect(host.ignored()).toEqual([undefined]);
            expect(host.confirmedAtScan).toEqual([undefined]);
            expect(host.recorded).toEqual([]);
        });

        it("ignores the limit from the first scan when the policy of the host says so", async () => {
            const host = createHost(twelve, () => false, { ignoreOfflineDeletionLimit: true });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

            expect(host.ignored()).toEqual([true]);
            expect(host.reviewed).not.toHaveBeenCalled();
            expect(host.recorded).toEqual(twelve);
        });

        it.each([false, undefined])("does not ignore the limit for a policy of %s", async (decision) => {
            const host = createHost(twelve, () => false, { ignoreOfflineDeletionLimit: decision });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.ignored()).toEqual([undefined]);
            expect(host.reviewed).toHaveBeenCalledExactlyOnceWith({ paths: twelve, limit: LIMIT });
        });

        it("stays stopped when the host does not confirm", async () => {
            const host = createHost(twelve, () => false);

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.initialiseDatabase).toHaveBeenCalledOnce();
            expect(host.recorded).toEqual([]);
        });

        it("scans again after a confirmation, and gives that scan the confirmed paths", async () => {
            const host = createHost(twelve, () => true);

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.confirmedAtScan).toEqual([undefined, twelve]);
            // The limit stays in place: the scan records the deletions because every one of them is confirmed.
            expect(host.ignored()).toEqual([undefined, undefined]);
            expect(host.recorded).toEqual(twelve);
        });

        it("reviews again when one other file went missing during a review", async () => {
            const later = notes(101, 1);
            const answers = [true, false];
            const host = createHost(twelve, () => {
                if (answers.length === 2) host.state.missing.push(...later);
                return answers.shift() ?? false;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            // Nothing was recorded: the second review named all thirteen, and the host did not confirm them.
            expect(host.reviewed.mock.calls.map(([report]) => report.paths)).toEqual([twelve, [...twelve, ...later]]);
            expect(host.confirmedAtScan).toEqual([undefined, twelve]);
            expect(host.recorded).toEqual([]);
        });

        it("records the files of both reviews once both are confirmed", async () => {
            const later = notes(101, 1);
            let reviews = 0;
            const host = createHost(twelve, () => {
                if (reviews++ === 0) host.state.missing.push(...later);
                return true;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

            expect(host.reviewed).toHaveBeenCalledTimes(2);
            // Each scan is given the paths of the review before it, in a set of its own.
            expect(host.confirmedAtScan).toEqual([undefined, twelve, [...twelve, ...later]]);
            expect(host.recorded).toEqual([...twelve, ...later]);
        });

        it("takes only the paths of the last review as confirmed", async () => {
            const [another] = notes(101, 1);
            const [first, ...rest] = twelve;
            let reviews = 0;
            const host = createHost(twelve, () => {
                reviews++;
                // During the first review, the first file returns and another file goes missing.
                if (reviews === 1) host.state.missing.splice(0, host.state.missing.length, ...rest, another);
                // The second review does not name the first file, which goes missing again during it.
                if (reviews === 2) host.state.missing.push(first);
                return reviews < 3;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed.mock.calls.map(([report]) => report.paths)).toEqual([
                twelve,
                [...rest, another],
                [...rest, another, first],
            ]);
            expect(host.confirmedAtScan).toEqual([undefined, twelve, [...rest, another]]);
            expect(host.recorded).toEqual([]);
        });

        it("does not review again when no more files than the limit are missing by the next scan", async () => {
            const [another] = notes(101, 1);
            const host = createHost(twelve, () => {
                // Three of the twelve are back and another file is missing: ten, which is the limit.
                host.state.missing.splice(0, 3);
                host.state.missing.push(another);
                return true;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

            // Within the limit, a scan records what is missing as it always does.
            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.recorded).toEqual([...twelve.slice(3), another]);
        });

        it("records what is still missing when some of the confirmed files have returned", async () => {
            const host = createHost(twelve, () => {
                host.state.missing.pop();
                return true;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.COMPLETED);

            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.recorded).toEqual(twelve.slice(0, 11));
        });

        it("reviews every file again when other files are missing instead", async () => {
            const others = notes(201, 12);
            const answers = [true, false];
            const host = createHost(twelve, () => {
                if (answers.length === 2) host.state.missing.splice(0, host.state.missing.length, ...others);
                return answers.shift() ?? false;
            });

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed.mock.calls[1][0].paths).toEqual(others);
            expect(host.recorded).toEqual([]);
        });

        it("does not review a scan which failed for another reason", async () => {
            const host = createHost(twelve.slice(0, LIMIT), () => true);
            host.state.outcome = VaultScanResults.FAILED;

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed).not.toHaveBeenCalled();
            expect(host.initialiseDatabase).toHaveBeenCalledOnce();
        });

        it.each([VaultScanResults.FAILED, VaultScanResults.COMPLETED_WITH_FILE_FAILURES])(
            "returns the outcome %s of the scan which follows a confirmation, without another review",
            async (outcome) => {
                const host = createHost(twelve, () => true);
                host.state.outcome = outcome;

                await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(outcome);

                // The scan after the confirmation did not stop at the limit, so its earlier report is not used again.
                expect(host.reviewed).toHaveBeenCalledOnce();
                expect(host.initialiseDatabase).toHaveBeenCalledTimes(2);
            }
        );

        it("does not review again a report which names no unconfirmed path", async () => {
            const host = createHost(twelve, () => true);
            // A scanner which stops although every missing path is confirmed must not be asked about for ever.
            host.state.honoursConfirmation = false;

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.initialiseDatabase).toHaveBeenCalledTimes(2);
            expect(host.recorded).toEqual([]);
        });

        it.each([
            ["throws", () => Promise.reject(new Error("synthetic review failure"))],
            ["answers something other than true", () => "yes" as unknown as boolean],
        ] as const)("stays stopped when the review %s", async (_name, review) => {
            const host = createHost(twelve, review);

            await expect(host.service.prepareDatabaseForStartup()).resolves.toBe(VaultScanResults.FAILED);

            expect(host.reviewed).toHaveBeenCalledOnce();
            expect(host.initialiseDatabase).toHaveBeenCalledOnce();
            expect(host.recorded).toEqual([]);
        });

        it("logs a review which failed", async () => {
            const failure = new Error("synthetic review failure");
            const host = createHost(twelve, () => Promise.reject(failure));

            await host.service.prepareDatabaseForStartup();

            const logged = host.addLog.mock.calls.map(([message]) => message as unknown);
            const texts = logged.filter((message) => typeof message === "string");
            expect(
                texts.some((text) =>
                    text.endsWith("The review of offline deletions failed, so the start-up stays stopped.")
                )
            ).toBe(true);
            expect(logged).toContain(failure);
        });

        it("keeps the rest of the policy for every scan", async () => {
            const onReflectionFailed = vi.fn();
            const host = createHost(twelve, () => true, {
                strictContentCheck: false,
                ignoreSuspending: true,
                continueOnFileFailure: false,
                onReflectionFailed,
            });

            await host.service.prepareDatabaseForStartup();

            expect(host.initialiseDatabase).toHaveBeenCalledTimes(2);
            for (const call of host.initialiseDatabase.mock.calls) {
                expect(call.slice(0, 4)).toEqual([false, false, true, false]);
                expect(call[4]).toMatchObject({ strictContentCheck: false, onReflectionFailed });
            }
        });
    });
});
