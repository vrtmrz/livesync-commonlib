import { LOG_LEVEL_INFO, LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "@lib/common/types";
import { compareMTime, isDeletedEntry } from "@lib/common/utils";
import { BASE_IS_NEW, EVEN } from "@lib/common/models/shared.const.symbols";
import { stripAllPrefixes } from "@lib/string_and_binary/path";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { ScanInterruptedError, type ScanFileOperations } from "./database";
import {
    captureFileStatus,
    noteForgottenDuringScan,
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
    type FilePair,
    type FilePairAction,
    type FilePairProcessResult,
    type FilePairState,
    type FullScanOptions,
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
 * Process a single file pair based on the determined action from the file pair state and scan options.
 * @remarks The pair holds what the caller observed earlier. A path which ordinary file handling empties while the
 * pair is processed, for example because reflecting the current revision deletes the file, is not recorded again.
 */
export async function processFilePair(
    host: NecessaryServices<"setting" | "vault" | "path" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    pair: FilePair,
    options: FullScanOptions
): Promise<FilePairProcessResult> {
    const fileStatus = captureFileStatus(host.services.keyValueDB);
    const endNote = noteForgottenDuringScan(fileStatus);
    try {
        return await processFilePairWithContext(host, pair, { options, fileStatus, log });
    } finally {
        endNote();
    }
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
    if (options.mode === FullScanModes.NEWER_WINS && state === "db-only" && doc) {
        const lastSeenMTime = getFileMTimeFromMap(fileStatus, fileMapKey);
        if (lastSeenMTime !== undefined) {
            const recency = compareMTime(lastSeenMTime, doc.mtime);
            if (recency === BASE_IS_NEW || recency === EVEN) {
                action = "delete-db";
                log(`NEWER_WINS: Treating missing local file as deletion (${path})`, LOG_LEVEL_VERBOSE);
            }
        }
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
