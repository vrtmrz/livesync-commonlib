import { unique } from "octagonal-wheels/collection";
import { forEachInScope } from "octagonal-wheels/concurrency/scoped.iteration";
import { withScope } from "octagonal-wheels/resource/scope";
import {
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type FilePathWithPrefixLC,
    type ObsidianLiveSyncSettings,
} from "@lib/common/types";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import type { UnresolvedErrorManager } from "@lib/services/base/UnresolvedErrorManager";
import {
    VaultScanResults,
    type OfflineDeletionLimitReport,
    type VaultScanResult,
} from "@lib/services/base/VaultScanResult";
import {
    runOfflineScan,
    ScanInterruptedError,
    type RunOnScanDatabase,
    type ScanAttemptContext,
    type ScanFileOperations,
} from "./database";
import { loadFileStatus, flushFileStatus, saveFileStatus, type FileStatusContext } from "./fileStatus";
import { collectFilesOnStorage, collectDatabaseFiles } from "./files";
import { getPathFromEntry } from "./paths";
import {
    planDeletionRecovery,
    processDeletionRecoveryPair,
    type DeletionRecoveryContext,
    type DeletionRecoveryProgress,
} from "./scan.deletionRecovery";
import {
    collectOfflineLocalDeletions,
    countTrackedFilePairs,
    getOfflineDeletionLimit,
    processFilePairWithContext,
} from "./scan.filePair";
import { FilePairProcessResults, type FullScanOptions, type FilePair, type FilePairProcessResult } from "./types";

/**
 * Run one scan at a time for each backing-store owner.
 * @param host - Borrowed scan services and file-operation capabilities.
 * @param log - Operation-local diagnostics and progress reporting.
 * @param _errorManager - Retained for compatibility with existing callers. File failures are reported through the scan result and log.
 * @param options - Freshness, explicit-policy, suspension, and failure handling options.
 * @returns The aggregate result after required bookkeeping has been attempted.
 * @remarks File processing retains ten scanner slots; deletion recovery shares
 * its separate three-file admission limit. Each attempt reuses one collection.
 * Enabled recovery awaits the final map write; other policies retain their
 * existing scheduled-save contract. A scan which finds more offline local deletions than its limit stops before
 * it processes any pair, as {@link synchroniseFilePairs} describes, and fails.
 * @throws If preparation or collection fails on the current connection before a per-file result can be reported.
 */
export async function synchroniseAllFilesBetweenDBandStorage(
    host: NecessaryServices<"setting" | "vault" | "path" | "database" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    _errorManager: UnresolvedErrorManager,
    options: FullScanOptions
): Promise<VaultScanResult> {
    return await runOfflineScan(host, log, async (attempt) => {
        const outcome = await synchroniseFilePairs(host, log, options, attempt);
        return await attempt.runOnDatabase(() => {
            outcome.report();
            return outcome.result;
        });
    });
}

/**
 * Join one storage listing and one Metadata collection by comparison identity.
 * @param run - Recheck the database connection after the asynchronous storage listing.
 * @returns Selected pairs with unresolved identities quarantined.
 * @remarks A quarantined path must not become a storage-only database write.
 */
async function collectScanPairs(
    host: NecessaryServices<"setting" | "vault" | "path" | "database", "storageAccess">,
    settings: ObsidianLiveSyncSettings,
    log: LogFunction,
    showingNotice: boolean,
    run: RunOnScanDatabase
): Promise<FilePair[]> {
    const { storageFileNameMap, storageFileNameCI2CS } = await collectFilesOnStorage(host, settings, log);
    const { databaseFileNameMap, databaseFileNameCI2CS, quarantinedFileNamesLC } = await run(() =>
        collectDatabaseFiles(host, settings, log, showingNotice)
    );

    const pairs: FilePair[] = [];
    for (const fileNameLC of unique([
        ...Object.keys(storageFileNameCI2CS),
        ...Object.keys(databaseFileNameCI2CS),
    ] as FilePathWithPrefixLC[])) {
        if (quarantinedFileNamesLC.has(fileNameLC)) {
            continue;
        }
        const fileName = fileNameLC in storageFileNameCI2CS ? storageFileNameCI2CS[fileNameLC] : undefined;
        const file = fileName ? storageFileNameMap[fileName] : undefined;
        const databaseName = fileNameLC in databaseFileNameCI2CS ? databaseFileNameCI2CS[fileNameLC] : undefined;
        const doc = databaseName ? databaseFileNameMap[databaseName] : undefined;
        const pair: FilePair = { file, doc } as FilePair;
        pairs.push(pair);
    }

    return pairs;
}

type ScanProgress = {
    total: number;
    showingNotice: boolean;
    processed: number;
    completed: number;
    skipped: number;
    failed: number;
};

/**
 * Count a settled file outcome and emit the corresponding scan diagnostics.
 * @remarks An interruption is handled before this function and contributes no file outcome.
 */
function recordFilePairResult(
    progress: ScanProgress,
    result: FilePairProcessResult,
    path: string,
    log: LogFunction
): void {
    progress.processed++;
    switch (result) {
        case FilePairProcessResults.COMPLETED:
            progress.completed++;
            break;
        case FilePairProcessResults.SKIPPED:
            progress.skipped++;
            break;
        case FilePairProcessResults.FAILED:
            progress.failed++;
            log(
                `Offline scan failed to synchronise ${path} between storage and the local database; this path remains eligible for a later scan.`,
                LOG_LEVEL_VERBOSE
            );
            break;
    }
    if (progress.processed % 25 === 0) {
        log(
            `Processing: ${progress.processed}/${progress.total}`,
            progress.showingNotice ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
            "syncAll"
        );
    }
}

/**
 * Decide completeness from file and bookkeeping failures under the caller's partial-failure policy.
 */
function getScanResult(
    failedCount: number,
    maintenanceFailures: number,
    continueOnFileFailure?: boolean
): VaultScanResult {
    if (failedCount === 0 && maintenanceFailures === 0) {
        return VaultScanResults.COMPLETED;
    }
    if (continueOnFileFailure === true) {
        return VaultScanResults.COMPLETED_WITH_FILE_FAILURES;
    }
    return VaultScanResults.FAILED;
}

type ScanIterationContext = {
    readonly runFile: ScanAttemptContext["runFile"];
    readonly processPair: (pair: FilePair, fileOperations: ScanFileOperations) => Promise<FilePairProcessResult>;
    readonly progress: ScanProgress;
    readonly log: LogFunction;
    interruption?: ScanInterruptedError;
};

/**
 * Admit one pair and record its settled result.
 * @remarks An interruption stops later admission and leaves the interrupted pair out of the totals.
 */
async function synchronisePair(context: ScanIterationContext, pair: FilePair): Promise<void> {
    const { runFile, processPair, progress, log } = context;
    const path = pair.file?.path ?? pair.doc!.path;
    let result: FilePairProcessResult;
    try {
        result = await runFile((fileOperations) => processPair(pair, fileOperations));
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            context.interruption ??= error;
            return;
        }
        log(`Error while synchronising ${path}`, LOG_LEVEL_VERBOSE);
        log(error, LOG_LEVEL_VERBOSE);
        result = FilePairProcessResults.FAILED;
    }
    recordFilePairResult(progress, result, path, log);
}

async function synchroniseScanPhases(
    context: ScanIterationContext,
    phases: readonly Iterable<FilePair>[]
): Promise<void> {
    const isCancelled = () => context.interruption !== undefined;
    for (const phase of phases) {
        // Drain started work before returning the interruption to the scan's retry boundary.
        await withScope(undefined, (parent) =>
            forEachInScope({ ...parent, isCancelled }, phase, { concurrency: 10 }, (pair) =>
                synchronisePair(context, pair)
            )
        );
        if (context.interruption) {
            throw context.interruption;
        }
    }
}

async function persistScanFileStatus(
    fileStatus: FileStatusContext,
    recoveryEnabled: boolean,
    log: LogFunction
): Promise<boolean> {
    if (!recoveryEnabled) {
        saveFileStatus(fileStatus, log, true);
        return true;
    }

    try {
        // Commit the combined map after both phases so the final result accounts for persistence failures.
        await flushFileStatus(fileStatus);
        return true;
    } catch (error) {
        log("Deletion recovery bookkeeping could not be persisted; the scan remains incomplete.", LOG_LEVEL_NOTICE);
        log(error, LOG_LEVEL_VERBOSE);
        return false;
    }
}

function reportScanResult(
    progress: ScanProgress,
    recovery: DeletionRecoveryProgress | undefined,
    log: LogFunction
): void {
    const { processed, completed, skipped, failed, showingNotice } = progress;
    log(
        `Synchronisation completed: ${processed} files processed (${completed} completed, ${skipped} skipped, ${failed} failed)`,
        showingNotice || failed > 0 ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
        "syncAll"
    );
    if (recovery) {
        log(
            `Deletion recovery: ${recovery.applied} applied, ${recovery.deferred} deferred, ${recovery.pending} cleanup pending`,
            showingNotice && failed === 0 ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO
        );
    }
}

/** The result of one attempt, and the report which its caller emits after confirming readiness. */
export type ScanOutcome = {
    readonly result: VaultScanResult;
    readonly report: () => void;
    /** True when the attempt stopped because of the offline deletion limit, before it processed any pair. */
    readonly stoppedByOfflineDeletionLimit?: true;
};

/**
 * Compare the offline local deletions which a scan would record with its limit.
 * @returns The report of a scan which has to stop, or `undefined` when the scan may proceed.
 * @remarks Storage which is only partly visible makes every missing file look like a deletion made while the
 * application was not running, and a recorded deletion replicates to every device. No I/O is performed.
 */
function findOfflineDeletionsOverLimit(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: readonly FilePair[],
    fileStatus: FileStatusContext,
    options: FullScanOptions,
    log: LogFunction
): OfflineDeletionLimitReport | undefined {
    const deletions = collectOfflineLocalDeletions(host, pairs, fileStatus, options);
    const limit = getOfflineDeletionLimit(countTrackedFilePairs(pairs));
    if (deletions.length <= limit) {
        return undefined;
    }
    if (options.ignoreOfflineDeletionLimit === true) {
        log(
            `Recording ${deletions.length} offline deletions, above the limit of ${limit}, because this scan was asked to ignore the limit.`,
            LOG_LEVEL_INFO
        );
        return undefined;
    }
    const paths = deletions.map((pair) => getPathFromEntry(host, pair.doc!));
    // Above the limit, the scan records nothing which a person has not confirmed.
    const confirmed = options.confirmedOfflineDeletions;
    if (confirmed !== undefined && paths.every((path) => confirmed.has(path))) {
        log(
            `Recording ${paths.length} offline deletions, above the limit of ${limit}, because every one of them was confirmed.`,
            LOG_LEVEL_INFO
        );
        return undefined;
    }
    return { paths, limit };
}

/** The number of paths which the notice of a stopped scan names. Every path is in the log. */
const OFFLINE_DELETION_PREVIEW_COUNT = 10;

/**
 * Tell a person and the host why a scan stopped, and what the person can check.
 * @remarks The notice names the first paths, because a host can hide or truncate the information-level lines which
 * list all of them. A host which fails in its callback, at once or later, does not change the outcome of the scan.
 */
function reportOfflineDeletionsOverLimit(
    host: NecessaryServices<never, never>,
    { paths, limit }: OfflineDeletionLimitReport,
    options: FullScanOptions,
    log: LogFunction
): void {
    const translate = host.services.context.translate;
    for (const path of paths) {
        log(`Offline deletion not recorded: ${path}`, LOG_LEVEL_INFO);
    }
    const named = paths.slice(0, OFFLINE_DELETION_PREVIEW_COUNT).map((path) => `- ${path}`);
    if (paths.length > named.length) {
        named.push(translate("offlineScanner.msgMoreOfflineDeletions", { count: `${paths.length - named.length}` }));
    }
    // The paths are inserted afterwards, so that a `$` in a file name is not read as a replacement pattern.
    const notice = translate("offlineScanner.msgOfflineDeletionLimitExceeded", {
        count: `${paths.length}`,
        limit: `${limit}`,
    }).replace("${paths}", () => named.join("\n"));
    log(notice, LOG_LEVEL_NOTICE);

    const logHostFailure = (error: unknown) => {
        log("The host could not handle the report of offline deletions above the limit.", LOG_LEVEL_VERBOSE);
        log(error, LOG_LEVEL_VERBOSE);
    };
    try {
        // A host may pass an asynchronous function. The scan does not wait for it, but observes its rejection.
        const handled: unknown = options.onOfflineDeletionLimitExceeded?.({ paths, limit });
        void Promise.resolve(handled).catch(logHostFailure);
    } catch (error) {
        logHostFailure(error);
    }
}

/**
 * Finish interrupted cleanup before reconciling the remaining collected pairs.
 * @param options - File reconciliation policy and handling of partial failures.
 * @returns The aggregate result and a deferred report, which the caller emits after confirming readiness.
 * @remarks The attempt's last-seen state is shared with its scan lock. Both phases finish before the final write.
 * A scan which would record more offline local deletions than its limit stops after collection, before deletion
 * recovery is planned and before any pair is processed. It fails, and its deferred report lists the paths, explains
 * what to check, and calls `onOfflineDeletionLimitExceeded`. `ignoreOfflineDeletionLimit` lets one scan proceed.
 * @throws A scan interruption if the selection or physical connection can no longer admit work.
 */
export async function synchroniseFilePairs(
    host: NecessaryServices<"setting" | "vault" | "path" | "database", "storageAccess" | "fileHandler">,
    log: LogFunction,
    options: FullScanOptions,
    { fileStatus, runOnDatabase, runFile }: ScanAttemptContext
): Promise<ScanOutcome> {
    const settings = host.services.setting.currentSettings();
    const showingNotice = options.showingNotice ?? false;
    await runOnDatabase(() => loadFileStatus(fileStatus));
    const pairs = await collectScanPairs(host, settings, log, showingNotice, runOnDatabase);
    log(`Total files to synchronise: ${pairs.length}`, LOG_LEVEL_VERBOSE, "syncAll");

    const overLimit = findOfflineDeletionsOverLimit(host, pairs, fileStatus, options, log);
    if (overLimit) {
        return {
            result: VaultScanResults.FAILED,
            report: () => reportOfflineDeletionsOverLimit(host, overLimit, options, log),
            stoppedByOfflineDeletionLimit: true,
        };
    }

    const progress: ScanProgress = {
        total: pairs.length,
        showingNotice,
        processed: 0,
        completed: 0,
        skipped: 0,
        failed: 0,
    };
    const { enabled, recoveries, cleanup, maintenanceFailures } = await runOnDatabase(() =>
        planDeletionRecovery(host, pairs, fileStatus, options, log)
    );
    const recovery: DeletionRecoveryContext = {
        host,
        settings,
        ignoreSuspending: options.ignoreSuspending,
        fileStatus,
        log,
        progress: { applied: 0, deferred: 0, pending: 0 },
    };
    const iteration: ScanIterationContext = {
        runFile,
        progress,
        log,
        processPair(pair, scan) {
            const cleanupOnly = cleanup.has(pair);
            if (cleanupOnly || recoveries.has(pair)) {
                return processDeletionRecoveryPair(recovery, pair, cleanupOnly, scan);
            }
            return processFilePairWithContext(host, pair, { options, log, fileStatus, scan });
        },
    };
    await synchroniseScanPhases(iteration, [cleanup, pairs.filter((pair) => !cleanup.has(pair))]);

    const persisted = await runOnDatabase(() => persistScanFileStatus(fileStatus, enabled, log));
    return {
        result: getScanResult(
            progress.failed,
            maintenanceFailures + (persisted ? 0 : 1),
            options.continueOnFileFailure
        ),
        report: () => reportScanResult(progress, enabled ? recovery.progress : undefined, log),
    };
}
