import { describe, expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { ContentReadError } from "@lib/common/LSError";
import { LOG_LEVEL_VERBOSE, type DocumentID } from "@lib/common/types";
import type { ContentReadResource } from "@lib/interfaces/DatabaseFileAccess";
import type { DatabaseUse, IDatabaseService } from "@lib/services/base/IService";
import {
    reportScanReadFailure,
    runScannedFile,
    runWhenScanOwnerReady,
    ScanDatabaseConnectionReplacedError,
    ScanDatabaseUnavailableError,
    ScanInterruptedError,
    type RunOnScanDatabase,
    type ScanReadFailureState,
} from "./database";
import { FilePairProcessResults, type FilePairProcessResult } from "./types";

describe("offline scan connection admission", () => {
    it.each(["current", "replaced", "unavailable"] as const)(
        "starts work only on a ready physical owner when the database is %s",
        async (status) => {
            const readiness = promiseWithResolvers<boolean>();
            const database = { localDatabase: {} } as Pick<IDatabaseService, "localDatabase">;
            const owner = database.localDatabase;
            const use: DatabaseUse = {
                isCurrent: () => true,
                async runWhenReady(operation) {
                    if (!(await readiness.promise)) {
                        return { ready: false };
                    }
                    return { ready: true, value: await operation() };
                },
            };
            const operation = vi.fn(() => 42);
            const result = runWhenScanOwnerReady(use, database, owner, operation);
            expect(operation).not.toHaveBeenCalled();
            if (status === "replaced") {
                database.localDatabase = {} as typeof owner;
            }
            readiness.resolve(status !== "unavailable");
            if (status === "current") {
                await expect(result).resolves.toBe(42);
                expect(operation).toHaveBeenCalledOnce();
            } else {
                await expect(result).rejects.toBeInstanceOf(ScanInterruptedError);
                const interruption =
                    status === "replaced" ? ScanDatabaseConnectionReplacedError : ScanDatabaseUnavailableError;
                await expect(result).rejects.toBeInstanceOf(interruption);
                expect(operation).not.toHaveBeenCalled();
            }
        }
    );
});

function readError(path: string, resource: ContentReadResource = "local-database") {
    return new ContentReadError({
        documentId: path as DocumentID,
        resources: [resource],
        cause: new Error("Read failed"),
    });
}

function reportingFixture() {
    const state: ScanReadFailureState = {};
    const isOwnerCurrent = vi.fn(() => true);
    const notifyOwner = vi.fn((_error: unknown): Promise<boolean> | undefined => Promise.resolve(true));
    const log = vi.fn();
    const run: RunOnScanDatabase = async (operation) => operation();
    const report = (error: unknown) => reportScanReadFailure(state, error, isOwnerCurrent, notifyOwner, log);
    return {
        report,
        notifyOwner,
        log,
        isOwnerCurrent,
        runFile: (operation: Parameters<typeof runScannedFile>[4]) =>
            runScannedFile(run, state, isOwnerCurrent, report, operation),
    };
}

describe("offline scan read-failure reporting", () => {
    it("allows a later read failure to report when the owner has no check for the first one", () => {
        const scan = reportingFixture();
        const firstError = readError("first.md");
        const laterError = readError("later.md");
        scan.notifyOwner.mockReturnValueOnce(undefined);

        scan.report(firstError);
        scan.report(laterError);

        expect(scan.notifyOwner.mock.calls).toEqual([[firstError], [laterError]]);
    });

    it("logs a rejected owner check without scheduling another check for the same failure", async () => {
        const scan = reportingFixture();
        const firstError = readError("first.md");
        const rejected = new Error("Connection check failed");
        const check = promiseWithResolvers<boolean>();
        scan.notifyOwner.mockReturnValueOnce(check.promise);

        scan.report(firstError);
        check.reject(rejected);
        await vi.waitFor(() => expect(scan.log).toHaveBeenCalledWith(rejected, LOG_LEVEL_VERBOSE));
        scan.report(readError("later.md"));
        expect(scan.notifyOwner).toHaveBeenCalledExactlyOnceWith(firstError);
    });

    it("reports only local read failures for the current owner", () => {
        const scan = reportingFixture();
        const local = readError("local.md");
        scan.report(readError("remote.md", "remote"));
        scan.report(new Error("Unclassified failure"));
        scan.isOwnerCurrent.mockReturnValue(false);
        scan.report(local);
        expect(scan.notifyOwner).not.toHaveBeenCalled();

        scan.isOwnerCurrent.mockReturnValue(true);
        scan.report(local);
        expect(scan.notifyOwner).toHaveBeenCalledExactlyOnceWith(local);
    });

    it.each(["completed reconciliation", "verified Metadata"] as const)(
        "coalesces reports until a check settles and newly admitted work has %s",
        async (evidence) => {
            const scan = reportingFixture();
            const firstError = readError("first.md");
            const laterError = readError("later.md");
            const check = promiseWithResolvers<boolean>();
            const oldWork = promiseWithResolvers<FilePairProcessResult>();
            scan.notifyOwner.mockReturnValueOnce(check.promise);
            const oldFile = scan.runFile(() => oldWork.promise);

            scan.report(firstError);
            await scan.runFile(async () => FilePairProcessResults.COMPLETED);
            scan.report(laterError);
            expect(scan.notifyOwner).toHaveBeenCalledExactlyOnceWith(firstError);

            check.resolve(true);
            await check.promise;
            oldWork.resolve(FilePairProcessResults.COMPLETED);
            await oldFile;
            scan.report(laterError);
            expect(scan.notifyOwner).toHaveBeenCalledExactlyOnceWith(firstError);

            await scan.runFile(async ({ recordVerifiedMetadata }) => {
                if (evidence === "completed reconciliation") {
                    return FilePairProcessResults.COMPLETED;
                }
                recordVerifiedMetadata?.();
                return FilePairProcessResults.SKIPPED;
            });
            scan.report(laterError);
            expect(scan.notifyOwner.mock.calls).toEqual([[firstError], [laterError]]);
        }
    );

    it("keeps a newer report when in-flight work only observed the earlier report", async () => {
        const scan = reportingFixture();
        const firstError = readError("first.md");
        const laterError = readError("later.md");
        const finishing = promiseWithResolvers<void>();

        scan.report(firstError);
        const earlierFile = scan.runFile(async () => {
            await finishing.promise;
            return FilePairProcessResults.COMPLETED;
        });
        await scan.runFile(async () => FilePairProcessResults.COMPLETED);
        scan.report(laterError);
        finishing.resolve();
        await earlierFile;
        scan.report(readError("last.md"));

        expect(scan.notifyOwner.mock.calls).toEqual([[firstError], [laterError]]);
    });
});
