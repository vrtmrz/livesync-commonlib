import { LOG_LEVEL_INFO, LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "@lib/common/types";
import { compareMTime, isDeletedEntry } from "@lib/common/utils";
import { BASE_IS_NEW, EVEN } from "@lib/common/models/shared.const.symbols";
import { stripAllPrefixes } from "@lib/string_and_binary/path";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { ScanInterruptedError, type ScanFileOperations } from "./database";
import {
    captureFileStatus,
    forgetFileMTime,
    getFileMTimeFromMap,
    rememberFileMTime,
    saveFileStatus,
    type FileStatusContext,
} from "./fileStatus";
import { syncStorageAndDatabaseWithContext, updateToDatabase, updateToStorageWithContext } from "./files";
import { convertCase, getPathFromEntry } from "./paths";
import {
    ExtraOnLocal,
    ExtraOnRemote,
    FilePairProcessResults,
    FullScanModes,
    OfflineDeletionDecisions,
    type FilePair,
    type FilePairAction,
    type FilePairProcessResult,
    type FilePairState,
    type FullScanOptions,
    type OfflineDeletionDecision,
} from "./types";

/**
 * Classify the storage and retained-Metadata observations of one pair.
 * @param pair - Selected observations from the shared scan collection.
 * @returns Their policy state without performing I/O or proving content equality.
 * @throws If neither side exists, violating the pair contract.
 */
export function getFilePairState(pair: FilePair): FilePairState {
    const { file, doc } = pair;
    if (file && doc) {
        return isDeletedEntry(doc) ? "both-db-deleted" : "both";
    }
    if (file) {
        return "storage-only";
    }
    if (doc) {
        return isDeletedEntry(doc) ? "db-only-deleted" : "db-only";
    }
    throw new Error("Corrupted file pair");
}

function shouldDeleteLocalWhenRemoteMissing(options: FullScanOptions): boolean {
    return (
        options.extraOnRemote === ExtraOnRemote.DELETE_LOCAL_MISSING ||
        options.extraOnLocal === ExtraOnLocal.DELETE_DB_MISSING
    );
}

function shouldDeleteLocalWhenRemoteDeleted(options: FullScanOptions): boolean {
    return (
        options.extraOnRemote === ExtraOnRemote.DELETE_LOCAL_MISSING ||
        options.extraOnLocal === ExtraOnLocal.DELETE_DB_DELETED ||
        options.extraOnLocal === ExtraOnLocal.DELETE_DB_MISSING
    );
}

/**
 * Select the existing action matrix without performing the action.
 * @param state - Classified storage/database presence and deletion state.
 * @param options - Scan mode and explicit extra-file policies.
 * @returns The ordinary action for this policy combination.
 * @remarks Guarded deletion recovery is selected separately from this action matrix;
 * this matrix retains its established explicit extra-file policies.
 */
export function resolveFilePairAction(state: FilePairState, options: FullScanOptions): FilePairAction {
    switch (options.mode) {
        case FullScanModes.DB_APPLY:
            switch (state) {
                case "both":
                case "db-only":
                    return "update-storage";
                case "storage-only":
                    return shouldDeleteLocalWhenRemoteMissing(options) ? "delete-local" : "skip";
                case "both-db-deleted":
                    return shouldDeleteLocalWhenRemoteDeleted(options) ? "delete-local" : "skip";
                case "db-only-deleted":
                    return "skip";
            }
            break;
        case FullScanModes.NEWER_WINS:
            switch (state) {
                case "both":
                    return "sync-newer";
                case "storage-only":
                    return shouldDeleteLocalWhenRemoteMissing(options) ? "delete-local" : "update-db";
                case "db-only":
                    return "update-storage";
                case "both-db-deleted":
                    if (shouldDeleteLocalWhenRemoteDeleted(options)) {
                        return "delete-local";
                    }
                    return options.extraOnLocal === ExtraOnLocal.APPEND_STORAGE_ONLY ? "update-db" : "skip";
                case "db-only-deleted":
                    return "skip";
            }
            break;
    }
    return "skip";
}

/**
 * Decide whether a database-only pair is a local deletion made while the application was not running.
 * @param pair - Selected observations from the shared scan collection.
 * @param options - Scan mode and explicit extra-file policies.
 * @param lastSeenMTime - The storage modification time last seen for the pair's comparison key.
 * @returns True when newer-wins treats the missing file as deleted instead of restoring it.
 * @remarks Full-scan planning and pair processing use this same decision, so the deletions which a scan
 * applies are the deletions which its plan counted.
 */
export function isOfflineLocalDeletion(
    pair: FilePair,
    options: FullScanOptions,
    lastSeenMTime: number | undefined
): boolean {
    const { doc } = pair;
    if (options.mode !== FullScanModes.NEWER_WINS || !doc || lastSeenMTime === undefined) {
        return false;
    }
    // Conflicted pairs are skipped before any action is selected.
    if ((doc._conflicts?.length ?? 0) > 0 || getFilePairState(pair) !== "db-only") {
        return false;
    }
    const recency = compareMTime(lastSeenMTime, doc.mtime);
    return recency === BASE_IS_NEW || recency === EVEN;
}

/**
 * Select the pairs which newer-wins would treat as offline local deletions.
 * @param host - Borrowed settings and path services.
 * @param pairs - Pairs which ordinary pair processing will handle.
 * @param fileStatus - Last-seen observations loaded for this scan.
 * @param options - Scan mode and explicit extra-file policies.
 * @returns The candidates in collection order. No I/O is performed.
 */
export function collectOfflineLocalDeletions(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: readonly FilePair[],
    fileStatus: FileStatusContext,
    options: FullScanOptions
): FilePair[] {
    const settings = host.services.setting.currentSettings();
    return pairs.filter((pair) => {
        if (!pair.doc) {
            return false;
        }
        const key = convertCase(settings, getPathFromEntry(host, pair.doc));
        return isOfflineLocalDeletion(pair, options, getFileMTimeFromMap(fileStatus, key));
    });
}

/**
 * Count the pairs which set the offline deletion limit.
 * @param pairs - Every pair compared by the scan.
 * @returns The number of pairs which hold a storage file or a live database entry.
 * @remarks A retained logical deletion without a file is history rather than vault content. Counting it would
 * raise the limit as deletions accumulate.
 */
export function countLiveFilePairs(pairs: readonly FilePair[]): number {
    let count = 0;
    for (const pair of pairs) {
        if (getFilePairState(pair) !== "db-only-deleted") {
            count++;
        }
    }
    return count;
}

/**
 * The largest number of offline local deletions which one scan records without asking.
 * @param livePairCount - The number of compared pairs which hold a storage file or a live database entry.
 * @returns Ten, or a tenth of those pairs rounded up when that is larger.
 */
export function getOfflineDeletionLimit(livePairCount: number): number {
    return Math.max(10, Math.ceil(livePairCount * 0.1));
}

/**
 * The handling which pair processing applies to an offline local deletion.
 * @remarks A restoration is not applied here. The scan forgets the last-seen record instead, which leaves an
 * ordinary database-only pair for the action matrix.
 */
export type OfflineDeletionHandling = Exclude<OfflineDeletionDecision, typeof OfflineDeletionDecisions.RESTORE>;

const OFFLINE_DELETION_ACTIONS = {
    [OfflineDeletionDecisions.DELETE]: "delete-db",
    [OfflineDeletionDecisions.LATER]: "skip",
} as const satisfies Record<OfflineDeletionHandling, FilePairAction>;

/**
 * Process a single file pair based on the determined action from the file pair state and scan options.
 */
export async function processFilePair(
    host: NecessaryServices<"setting" | "vault" | "path" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    pair: FilePair,
    options: FullScanOptions
): Promise<FilePairProcessResult> {
    return await processFilePairWithContext(host, pair, {
        options,
        fileStatus: captureFileStatus(host.services.keyValueDB),
        log,
    });
}

/**
 * Last-seen state and policy for one admitted pair.
 * @remarks Full scans also supply the current attempt's database operations.
 */
export interface FilePairContext {
    readonly options: FullScanOptions;
    readonly fileStatus: FileStatusContext;
    readonly log: LogFunction;
    readonly scan?: ScanFileOperations;
    /**
     * Handling of an offline local deletion, supplied by a full scan after counting its candidates.
     * Standalone calls omit it and record the deletion without asking.
     */
    readonly offlineDeletion?: OfflineDeletionHandling;
}

function recordFileMTime({ fileStatus, log }: FilePairContext, key: string, mtime: number): void {
    rememberFileMTime(fileStatus, key, mtime);
    saveFileStatus(fileStatus, log);
}

/** Allow last-seen updates for standalone calls or while the scan's physical owner remains current. */
function canPersistLastSeen(scan: ScanFileOperations | undefined): boolean {
    return scan?.isOwnerCurrent() ?? true;
}

function recordCompletedFileMTime(
    context: FilePairContext,
    result: FilePairProcessResult,
    key: string,
    mtime: number
): void {
    if (result === FilePairProcessResults.COMPLETED && canPersistLastSeen(context.scan)) {
        recordFileMTime(context, key, mtime);
    }
}

function clearDeletedFileMTime({ fileStatus, log, scan }: FilePairContext, key: string): void {
    forgetFileMTime(fileStatus, key);
    if (canPersistLastSeen(scan)) {
        saveFileStatus(fileStatus, log);
    }
}

/**
 * Reconcile an admitted pair and record the completed observations for its backing store.
 * @returns Whether the pair completed, was skipped, or failed.
 * @throws Scan interruptions propagate to scoped iteration so it can stop admitting work.
 */
export async function processFilePairWithContext(
    host: NecessaryServices<"setting" | "vault" | "path", "storageAccess" | "fileHandler">,
    pair: FilePair,
    context: FilePairContext
): Promise<FilePairProcessResult> {
    const { options, fileStatus, log, scan } = context;
    const { file, doc } = pair;
    const canonicalPath = doc ? getPathFromEntry(host, doc) : file?.path;
    if (!canonicalPath) {
        throw new Error("Corrupted file pair");
    }
    const path = canonicalPath;
    const fileMapKey = convertCase(host.services.setting.currentSettings(), canonicalPath);

    if (file) {
        recordFileMTime(context, fileMapKey, file.stat.mtime);
    }

    if (doc && (doc._conflicts?.length ?? 0) > 0) {
        log(`SKIP ${options.mode}: ${path} has conflicts`, LOG_LEVEL_INFO);
        return FilePairProcessResults.SKIPPED;
    }
    const state = getFilePairState(pair);
    let action = resolveFilePairAction(state, options);

    // If the file existed locally on a previous run and is now missing while DB-only,
    // treat it as an offline local deletion when local mtime is not older than DB mtime.
    if (isOfflineLocalDeletion(pair, options, getFileMTimeFromMap(fileStatus, fileMapKey))) {
        action = OFFLINE_DELETION_ACTIONS[context.offlineDeletion ?? OfflineDeletionDecisions.DELETE];
        log(`NEWER_WINS: Treating missing local file as deletion (${path}); action: ${action}`, LOG_LEVEL_VERBOSE);
    }

    try {
        switch (action) {
            case "update-db":
                if (!file) {
                    throw new Error(`Missing storage file for ${path}`);
                }
                return await updateToDatabase(host, log, LOG_LEVEL_INFO, file);
            case "update-storage":
                if (!doc) {
                    throw new Error(`Missing database entry for ${path}`);
                }
                const updateStorageResult = await updateToStorageWithContext(host, log, LOG_LEVEL_INFO, doc, context);
                recordCompletedFileMTime(context, updateStorageResult, fileMapKey, doc.mtime);
                return updateStorageResult;
            case "sync-newer":
                if (!file || !doc) {
                    throw new Error(`Cannot compare freshness for ${path}`);
                }
                const syncResult = await syncStorageAndDatabaseWithContext(
                    host,
                    log,
                    file,
                    LOG_LEVEL_INFO,
                    doc,
                    context
                );
                recordCompletedFileMTime(context, syncResult, fileMapKey, Math.max(file.stat.mtime, doc.mtime));
                return syncResult;
            case "delete-local":
                if (!file) {
                    log(`DELETE LOCAL: ${path} is already absent from storage`, LOG_LEVEL_VERBOSE);
                    return FilePairProcessResults.COMPLETED;
                }
                log(`DELETE LOCAL: ${file.path}`, LOG_LEVEL_INFO);
                await host.serviceModules.storageAccess.delete(file.path, true);
                clearDeletedFileMTime(context, fileMapKey);
                return FilePairProcessResults.COMPLETED;
            case "delete-db": {
                if (!doc) {
                    throw new Error(`Missing database entry for ${path}`);
                }
                log(`DELETE DATABASE: ${path}`, LOG_LEVEL_INFO);
                // deleteFileFromDB returns false when nothing was deleted, but the return
                // value was ignored and the fileStatusMap last-seen entry was wiped
                // regardless. The next scan then classified the doc as database-only with
                // no last-seen record -> update-storage -> the deleted file was resurrected
                // from the database. Only clear the last-seen record when the database
                // delete actually succeeded.
                const dbDeleted = await host.serviceModules.fileHandler.deleteFileFromDB(stripAllPrefixes(path));
                if (dbDeleted) {
                    clearDeletedFileMTime(context, fileMapKey);
                    return FilePairProcessResults.COMPLETED;
                } else {
                    log(
                        `DELETE DATABASE did not delete ${path}; keeping last-seen record to avoid resurrecting the file`,
                        scan?.failureLogLevel ?? LOG_LEVEL_NOTICE
                    );
                    return FilePairProcessResults.FAILED;
                }
            }
            case "skip":
                log(`SKIP ${options.mode}: ${path} (${state})`, LOG_LEVEL_VERBOSE);
                return FilePairProcessResults.SKIPPED;
        }
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        scan?.reportReadFailure(error);
        log(`Error processing ${path} with action ${action}`, scan?.failureLogLevel ?? LOG_LEVEL_NOTICE);
        log(error, LOG_LEVEL_VERBOSE);
        return FilePairProcessResults.FAILED;
    }
}
