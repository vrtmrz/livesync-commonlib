import { unique } from "octagonal-wheels/collection";
import { forEachInScope } from "octagonal-wheels/concurrency/scoped.iteration";
import { withScope } from "octagonal-wheels/resource/scope";
import {
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type FilePathWithPrefix,
    type FilePathWithPrefixLC,
    type ObsidianLiveSyncSettings,
} from "@lib/common/types";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import type { UnresolvedErrorManager } from "@lib/services/base/UnresolvedErrorManager";
import { VaultScanResults, type VaultScanResult } from "@lib/services/base/VaultScanResult";
import {
    runOfflineScan,
    ScanInterruptedError,
    type RunOnScanDatabase,
    type ScanAttemptContext,
    type ScanFileOperations,
} from "./database";
import { loadFileStatus, flushFileStatus, saveFileStatus, type FileStatusContext } from "./fileStatus";
import { collectFilesOnStorage, collectDatabaseFiles } from "./files";
import {
    planDeletionRecovery,
    processDeletionRecoveryPair,
    type DeletionRecoveryContext,
    type DeletionRecoveryProgress,
} from "./scan.deletionRecovery";
import { collectOfflineLocalDeletions, getOfflineDeletionLimit, processFilePairWithContext } from "./scan.filePair";
import { getPathFromEntry } from "./paths";
import {
    FilePairProcessResults,
    OfflineDeletionDecisions,
    type FullScanOptions,
    type FilePair,
    type FilePairProcessResult,
    type OfflineDeletionDecision,
} from "./types";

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
 * existing scheduled-save contract.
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

/**
 * Ask the host about offline deletions above the limit.
 * @returns The host's decision. A missing or failing confirmation, or an unrecognised answer, keeps the files for a later scan.
 */
async function askOfflineDeletions(
    options: FullScanOptions,
    paths: FilePathWithPrefix[],
    limit: number,
    log: LogFunction
): Promise<OfflineDeletionDecision> {
    if (!options.confirmOfflineDeletions) {
        return OfflineDeletionDecisions.LATER;
    }
    try {
        const answer = await options.confirmOfflineDeletions(paths, limit);
        return Object.values(OfflineDeletionDecisions).includes(answer) ? answer : OfflineDeletionDecisions.LATER;
    } catch (error) {
        log("Offline deletions could not be confirmed; they are kept for a later scan.", LOG_LEVEL_VERBOSE);
        log(error, LOG_LEVEL_VERBOSE);
        return OfflineDeletionDecisions.LATER;
    }
}

/**
 * Count offline local deletions before any pair is processed and decide how to handle them.
 * @param pairs - Pairs which ordinary pair processing will handle.
 * @param pairCount - The number of pairs compared by the scan, which sets the limit.
 * @returns The decision for each counted pair.
 * @remarks Up to the limit, the deletions are recorded without asking. Above it, the host decides for every
 * candidate. Candidates kept for later retain their last-seen records, so the next scan decides again.
 */
async function decideOfflineDeletions(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: readonly FilePair[],
    pairCount: number,
    fileStatus: FileStatusContext,
    options: FullScanOptions,
    log: LogFunction
): Promise<Map<FilePair, OfflineDeletionDecision>> {
    const candidates = collectOfflineLocalDeletions(host, pairs, fileStatus, options);
    const limit = getOfflineDeletionLimit(pairCount);
    let decision: OfflineDeletionDecision = OfflineDeletionDecisions.DELETE;
    if (candidates.length > limit) {
        const paths = candidates.map((pair) => getPathFromEntry(host, pair.doc!));
        decision = await askOfflineDeletions(options, paths, limit, log);
        if (decision === OfflineDeletionDecisions.LATER) {
            log(
                `${paths.length} files missing from storage exceed the limit of ${limit} offline deletions; they are kept for a later scan.`,
                LOG_LEVEL_NOTICE
            );
            for (const path of paths) {
                log(`Offline deletion kept for a later scan: ${path}`, LOG_LEVEL_VERBOSE);
            }
        } else {
            log(`Offline deletions above the limit of ${limit}: ${decision} ${paths.length} files`, LOG_LEVEL_INFO);
        }
    }
    return new Map(candidates.map((pair) => [pair, decision]));
}

/**
 * Finish interrupted cleanup before reconciling the remaining collected pairs.
 * @param options - File reconciliation policy and handling of partial failures.
 * @returns The aggregate result and a deferred report, which the caller emits after confirming readiness.
 * @remarks The attempt's last-seen state is shared with its scan lock. Both phases finish before the final write.
 * @throws A scan interruption if the selection or physical connection can no longer admit work.
 */
export async function synchroniseFilePairs(
    host: NecessaryServices<"setting" | "vault" | "path" | "database", "storageAccess" | "fileHandler">,
    log: LogFunction,
    options: FullScanOptions,
    { fileStatus, runOnDatabase, runFile }: ScanAttemptContext
): Promise<{ result: VaultScanResult; report: () => void }> {
    const settings = host.services.setting.currentSettings();
    const showingNotice = options.showingNotice ?? false;
    await runOnDatabase(() => loadFileStatus(fileStatus));
    const pairs = await collectScanPairs(host, settings, log, showingNotice, runOnDatabase);
    log(`Total files to synchronise: ${pairs.length}`, LOG_LEVEL_VERBOSE, "syncAll");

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
    const offlineDeletions = await decideOfflineDeletions(
        host,
        pairs.filter((pair) => !cleanup.has(pair) && !recoveries.has(pair)),
        pairs.length,
        fileStatus,
        options,
        log
    );
    const iteration: ScanIterationContext = {
        runFile,
        progress,
        log,
        processPair(pair, scan) {
            const cleanupOnly = cleanup.has(pair);
            if (cleanupOnly || recoveries.has(pair)) {
                return processDeletionRecoveryPair(recovery, pair, cleanupOnly, scan);
            }
            // A deletion which the plan did not count is never recorded without confirmation.
            const offlineDeletion = offlineDeletions.get(pair) ?? OfflineDeletionDecisions.LATER;
            return processFilePairWithContext(host, pair, { options, log, fileStatus, scan, offlineDeletion });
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
