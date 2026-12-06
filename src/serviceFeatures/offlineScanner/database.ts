import { isLocalDatabaseReadError } from "@lib/common/LSError";
import { LOG_LEVEL_VERBOSE, type LOG_LEVEL } from "@lib/common/types";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { DatabaseUse, IDatabaseService } from "@lib/services/base/IService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { VaultScanResults, type VaultScanResult } from "@lib/services/base/VaultScanResult";
import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { captureFileStatus, noteForgottenDuringScan, type FileStatusContext } from "./fileStatus";
import { FilePairProcessResults, type FilePairProcessResult } from "./types";

type DatabaseOwner = IDatabaseService["localDatabase"];

/**
 * Stop starting scan work and let the coordinator drain the work already admitted.
 */
export abstract class ScanInterruptedError extends Error {}

/**
 * End the scan when the captured database selection can no longer admit work.
 */
export class ScanDatabaseUnavailableError extends ScanInterruptedError {
    override readonly name = "ScanDatabaseUnavailableError";

    constructor() {
        super("The scan database is unavailable.");
    }
}

/**
 * Discard the attempt's observations when recovery replaced its physical connection.
 */
export class ScanDatabaseConnectionReplacedError extends ScanInterruptedError {
    override readonly name = "ScanDatabaseConnectionReplacedError";

    constructor() {
        super("The scan database connection was replaced.");
    }
}

/**
 * Start a scan operation after checking the readiness and physical owner of its attempt.
 */
export type RunOnScanDatabase = <T>(operation: () => T | Promise<T>) => Promise<T>;
/**
 * Offer an observed read error to the current database owner for inspection.
 */
export type ReportScanReadFailure = (error: unknown) => void;

/**
 * Database checks and failure handling for one admitted file pair.
 * @remarks Finish each handler call before waiting for the next operation, so the wait occurs outside the document lock.
 */
export interface ScanFileOperations {
    /** Check readiness again before a follow-up operation, outside the document lock. */
    runOnDatabase: RunOnScanDatabase;
    /** Confirm that last-seen bookkeeping still belongs to this scan. */
    isOwnerCurrent(): boolean;
    reportReadFailure: ReportScanReadFailure;
    /**
     * Let a newly admitted file's verified Metadata read qualify the scan to report another failure.
     */
    recordVerifiedMetadata?(): void;
    /**
     * Level for per-file failure details. Scan completion reports aggregate counts separately.
     */
    failureLogLevel: LOG_LEVEL;
}

type ScanFileOperation = (operations: ScanFileOperations) => Promise<FilePairProcessResult>;
type RunScanFile = (operation: ScanFileOperation) => Promise<FilePairProcessResult>;

/**
 * Operations bound to one physical connection for a single scan attempt.
 */
export type ScanAttemptContext = {
    /** Backing store and last-seen state shared by this attempt and its scan lock. */
    fileStatus: FileStatusContext;
    runOnDatabase: RunOnScanDatabase;
    /**
     * Admit a file operation with the read-failure state current at the moment it starts.
     */
    runFile: RunScanFile;
};

type OfflineScan = (attempt: ScanAttemptContext) => Promise<VaultScanResult>;

async function runWhenScanDatabaseReady<T>(use: DatabaseUse, operation: () => T | Promise<T>): Promise<T> {
    const result = await use.runWhenReady(operation);
    if (!result.ready) {
        throw new ScanDatabaseUnavailableError();
    }
    return result.value;
}

/**
 * Admit work only on the physical connection that supplied this attempt's observations.
 * @param use - Reference captured for the logical selection when the scan started.
 * @param database - Service that exposes the active physical owner.
 * @param owner - Connection expected by this attempt.
 * @param operation - Work to start synchronously after the readiness and owner checks.
 * @returns The result of the admitted operation.
 * @throws {@link ScanDatabaseUnavailableError} if the selection cannot admit work.
 * @throws {@link ScanDatabaseConnectionReplacedError} if readiness was restored on a different owner.
 */
export function runWhenScanOwnerReady<T>(
    use: DatabaseUse,
    database: Pick<IDatabaseService, "localDatabase">,
    owner: DatabaseOwner,
    operation: () => T | Promise<T>
): Promise<T> {
    return runWhenScanDatabaseReady(use, () => {
        if (database.localDatabase !== owner) {
            throw new ScanDatabaseConnectionReplacedError();
        }
        return operation();
    });
}

type ReadFailureReport = { settled: boolean };
/**
 * The read-failure report shared by the files in one attempt.
 */
export type ScanReadFailureState = { report?: ReadFailureReport };

/**
 * Request a connection check for the first observed local read failure on the current owner.
 * @param state - Shared report state for this attempt.
 * @param error - Error observed while processing a file.
 * @param isOwnerCurrent - Check the selection reference and physical owner without waiting.
 * @param notifyOwner - Start the host's check, if configured.
 * @param log - Receive failures of the host's check at verbose level.
 * @remarks The file can finish without waiting for the check. A newly admitted file can reopen reporting
 * after verified work once the check fulfils.
 */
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

/**
 * Admit a file with the attempt's readiness and read-failure handling.
 * @returns The file-pair result reported by admitted work.
 * @throws Interruption and processing errors propagate to scoped iteration. Local read failures are also offered to the owner.
 */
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

/**
 * Run one attempt while noting the paths which ordinary file handling empties meanwhile.
 * @remarks The attempt processes its pairs from a storage listing which it took earlier. Its last-seen updates
 * therefore ignore a path which was deleted or moved away after the attempt began, so a record cannot outlive
 * its file.
 */
async function scanFromEarlierListing(scan: OfflineScan, attempt: ScanAttemptContext): Promise<VaultScanResult> {
    const endNote = noteForgottenDuringScan(attempt.fileStatus);
    try {
        return await scan(attempt);
    } finally {
        endNote();
    }
}

/**
 * Run one attempt under the backing-store scan lock.
 * @remarks Recheck unexpected failures after releasing the scan lock. If the connection was replaced,
 * the caller can repeat collection instead of reporting an error from the retired connection.
 */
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
    try {
        const fileStatus = captureFileStatus(host.services.keyValueDB);
        const attempt: ScanAttemptContext = { fileStatus, runOnDatabase: run, runFile };
        return await withLock(fileStatus.state.scanLock, () => run(() => scanFromEarlierListing(scan, attempt)));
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

/**
 * Run an offline scan against the selection captured when it was requested.
 * @param host - Owner of the database selection and backing-store scan lock.
 * @param log - Scan diagnostics, including the reason an attempt stopped.
 * @param scan - One attempt, including a fresh file collection and its reconciliation.
 * @returns The attempt's result, or a failed result when the selection is unavailable or the retry is exhausted.
 * @remarks A replacement connection for the same selection permits one retry. Explicit invalidation ends the request.
 * @throws Unexpected preparation or collection failures on the current connection.
 */
export async function runOfflineScan(
    host: NecessaryServices<"database" | "keyValueDB", never>,
    log: LogFunction,
    scan: OfflineScan
): Promise<VaultScanResult> {
    const database = host.services.database;
    const use = database.readiness.capture();
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await runWhenScanDatabaseReady(use, () => scanWithOwner(host, log, use, database, scan));
        } catch (error) {
            if (!(error instanceof ScanInterruptedError)) {
                throw error;
            }
            log(error.message, LOG_LEVEL_VERBOSE);
            if (!(error instanceof ScanDatabaseConnectionReplacedError)) {
                break;
            }
        }
    }
    return VaultScanResults.FAILED;
}
