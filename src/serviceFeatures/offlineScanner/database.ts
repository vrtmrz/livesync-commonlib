import { isLocalDatabaseReadError } from "@lib/common/LSError";
import { LOG_LEVEL_VERBOSE, type LOG_LEVEL } from "@lib/common/types";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { DatabaseUse, IDatabaseService } from "@lib/services/base/IService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { VaultScanResults, type VaultScanResult } from "@lib/services/base/VaultScanResult";
import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { fileStatus } from "./fileStatus";
import { FilePairProcessResults, type FilePairProcessResult } from "./types";

type DatabaseOwner = IDatabaseService["localDatabase"];

export class ScanInterruptedError extends Error {
    override readonly name = "ScanInterruptedError";

    constructor(readonly reason: "unavailable" | "replaced") {
        super(
            reason === "replaced" ? "The scan database connection was replaced." : "The scan database is unavailable."
        );
    }
}

export type RunOnScanDatabase = <T>(operation: () => T | Promise<T>) => Promise<T>;
export type ReportScanReadFailure = (error: unknown) => void;

export interface ScanFileOperations {
    /** Check readiness again before a follow-up operation, outside the document lock. */
    runOnDatabase: RunOnScanDatabase;
    /** Confirm that last-seen bookkeeping still belongs to this scan. */
    isOwnerCurrent(): boolean;
    reportReadFailure: ReportScanReadFailure;
    recordVerifiedMetadata?(): void;
    failureLogLevel: LOG_LEVEL;
}

type ScanFileOperation = (operations: ScanFileOperations) => Promise<FilePairProcessResult>;
type RunScanFile = (operation: ScanFileOperation) => Promise<FilePairProcessResult>;

export type ScanAttemptContext = {
    runOnDatabase: RunOnScanDatabase;
    runFile: RunScanFile;
};

type OfflineScan = (attempt: ScanAttemptContext) => Promise<VaultScanResult>;

async function runWhenScanDatabaseReady<T>(use: DatabaseUse, operation: () => T | Promise<T>): Promise<T> {
    const result = await use.runWhenReady(operation);
    if (!result.ready) {
        throw new ScanInterruptedError("unavailable");
    }
    return result.value;
}

export function runWhenScanOwnerReady<T>(
    use: DatabaseUse,
    database: Pick<IDatabaseService, "localDatabase">,
    owner: DatabaseOwner,
    operation: () => T | Promise<T>
): Promise<T> {
    return runWhenScanDatabaseReady(use, () => {
        if (database.localDatabase !== owner) {
            throw new ScanInterruptedError("replaced");
        }
        return operation();
    });
}

type ReadFailureReport = { settled: boolean };
export type ScanReadFailureState = { report?: ReadFailureReport };

export function reportScanReadFailure(
    state: ScanReadFailureState,
    error: unknown,
    isOwnerCurrent: () => boolean,
    notifyOwner: (error: unknown) => Promise<boolean> | undefined,
    log: LogFunction
): void {
    if (state.report || !isLocalDatabaseReadError(error) || !isOwnerCurrent()) {
        return;
    }
    const report = { settled: false };
    state.report = report;
    // The host enters the shared hold synchronously. Let admitted work drain while it checks the connection.
    const check = notifyOwner(error);
    if (!check) {
        state.report = undefined;
        return;
    }
    void check
        .then(() => {
            report.settled = true;
        })
        .catch((reportError) => log(reportError, LOG_LEVEL_VERBOSE));
}

function rearmScanReadFailure(
    state: ScanReadFailureState,
    earlierReport: ReadFailureReport,
    isOwnerCurrent: () => boolean
): void {
    // Only work newly admitted after this report may permit another probe.
    if (earlierReport.settled && state.report === earlierReport && isOwnerCurrent()) {
        state.report = undefined;
    }
}

export async function runScannedFile(
    run: RunOnScanDatabase,
    state: ScanReadFailureState,
    isOwnerCurrent: () => boolean,
    reportReadFailure: ReportScanReadFailure,
    operation: ScanFileOperation
): Promise<FilePairProcessResult> {
    try {
        return await run(() => processAdmittedFile(run, state, isOwnerCurrent, reportReadFailure, operation));
    } catch (error) {
        if (!(error instanceof ScanInterruptedError)) {
            reportReadFailure(error);
        }
        throw error;
    }
}

async function processAdmittedFile(
    run: RunOnScanDatabase,
    state: ScanReadFailureState,
    isOwnerCurrent: () => boolean,
    reportReadFailure: ReportScanReadFailure,
    operation: ScanFileOperation
): Promise<FilePairProcessResult> {
    const earlierReport = state.report;
    const recordVerifiedMetadata = earlierReport
        ? () => rearmScanReadFailure(state, earlierReport, isOwnerCurrent)
        : undefined;
    const result = await operation({
        runOnDatabase: run,
        isOwnerCurrent,
        reportReadFailure,
        recordVerifiedMetadata,
        failureLogLevel: LOG_LEVEL_VERBOSE,
    });
    if (result === FilePairProcessResults.COMPLETED) {
        recordVerifiedMetadata?.();
    }
    return result;
}

async function scanWithOwner(
    host: NecessaryServices<"keyValueDB", never>,
    log: LogFunction,
    use: DatabaseUse,
    database: IDatabaseService,
    scan: OfflineScan
): Promise<VaultScanResult> {
    const owner = database.localDatabase;
    const failureState: ScanReadFailureState = {};
    const run: RunOnScanDatabase = (operation) => runWhenScanOwnerReady(use, database, owner, operation);
    const isOwnerCurrent = () => use.isCurrent() && database.localDatabaseDirect === owner;
    const notifyOwner = (error: unknown) => database.onLocalDatabaseError?.(owner, error);
    const reportReadFailure: ReportScanReadFailure = (error) =>
        reportScanReadFailure(failureState, error, isOwnerCurrent, notifyOwner, log);
    const runFile: RunScanFile = (operation) =>
        runScannedFile(run, failureState, isOwnerCurrent, reportReadFailure, operation);
    const attempt: ScanAttemptContext = { runOnDatabase: run, runFile };
    try {
        return await withLock(fileStatus(host).scanLock, () => run(() => scan(attempt)));
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        // Collection I/O can fail when the owner retires its connection. Recheck outside the scan lock.
        return await run(() => {
            throw error;
        });
    }
}

/** Keep the request tied to its initial selection and repeat collection once after connection replacement. */
export async function runOfflineScan(
    host: NecessaryServices<"database" | "keyValueDB", never>,
    log: LogFunction,
    scan: OfflineScan
): Promise<VaultScanResult> {
    const database = host.services.database;
    const use = database.databaseUse.capture();
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await runWhenScanDatabaseReady(use, () => scanWithOwner(host, log, use, database, scan));
        } catch (error) {
            if (!(error instanceof ScanInterruptedError)) {
                throw error;
            }
            log(error.message, LOG_LEVEL_VERBOSE);
            if (error.reason !== "replaced") {
                break;
            }
        }
    }
    return VaultScanResults.FAILED;
}
