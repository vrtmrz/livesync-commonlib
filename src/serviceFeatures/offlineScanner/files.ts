import { isReflectionCompleted } from "@lib/interfaces/FileHandler";
import { isDeletedEntry } from "@lib/common/utils.doc";
import {
    LOG_LEVEL_DEBUG,
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    isMetaEntry,
    type MetaEntry,
    type UXFileInfoStub,
    type ObsidianLiveSyncSettings,
    type FilePathWithPrefix,
    type FilePath,
    type FilePathWithPrefixLC,
    type LOG_LEVEL,
} from "@lib/common/types";
import { getPathNormalizationVersion } from "@lib/common/pathNormalization";
import { hasSameParentFilenameCaseConflict } from "@lib/conflicts/filenameCaseConflict";
import { BASE_IS_NEW, EVEN, TARGET_IS_NEW } from "@lib/common/models/shared.const.symbols";
import { shouldBeIgnored, stripAllPrefixes } from "@lib/string_and_binary/path";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { IServiceHub } from "@lib/services/base/IService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import type { VaultScanOptions } from "@lib/services/base/VaultScanResult";
import { ScanInterruptedError, type ReportScanReadFailure, type ScanFileOperations } from "./database";
import { inspectMetadataDocumentIdentity } from "./metadata";
import { getPathFromEntry, convertCase } from "./paths";
import { FilePairProcessResults, MetadataDocumentIdentityStatuses, type FilePairProcessResult } from "./types";

function shouldCheckFilenameCaseBeforeFreshness(
    filePath: UXFileInfoStub["path"],
    documentPath: FilePathWithPrefix,
    document: MetaEntry,
    services: Pick<IServiceHub, "setting">
): boolean {
    if (filePath === documentPath || isDeletedEntry(document)) {
        return false;
    }
    const settings = services.setting.currentSettings();
    return (
        !!settings &&
        !settings.handleFilenameCaseSensitive &&
        hasSameParentFilenameCaseConflict(filePath, documentPath, getPathNormalizationVersion(settings))
    );
}

/**
 * Reconciliation policy and the operations supplied for an admitted scan file.
 */
type FileReconciliationContext = {
    options: VaultScanOptions | undefined;
    scan?: Omit<ScanFileOperations, "isOwnerCurrent">;
};

/**
 * Run one reflection and route any rejection to the applicable failure handlers.
 * @remarks Offer the read failure to the database owner before awaiting the caller's reflection-failure hook.
 * @throws A rejection from the caller's reflection-failure hook propagates as a separate failure.
 */
async function reflectScannedEntry(
    host: NecessaryServices<never, "fileHandler">,
    log: LogFunction,
    entry: MetaEntry,
    file: UXFileInfoStub | FilePath | null,
    force: boolean,
    options?: VaultScanOptions,
    reportReadFailure?: ReportScanReadFailure
): Promise<FilePairProcessResult> {
    const target = entry._rev ? { documentId: entry._id, revision: entry._rev } : undefined;
    try {
        const result = await host.serviceModules.fileHandler.reflectDatabaseEntry(
            entry,
            file,
            force,
            options?.reflectionOperation ?? (target ? { target, source: "scan" } : undefined)
        );
        return isReflectionCompleted(result) ? FilePairProcessResults.COMPLETED : FilePairProcessResults.SKIPPED;
    } catch (error) {
        if (reportReadFailure) {
            reportReadFailure(error);
            log(error, LOG_LEVEL_VERBOSE);
        }
        // The owner notification is awaited after the reflection operation fails.
        // Its rejection must remain a persistence failure, not another read failure.
        if (target && options?.onReflectionFailed) {
            await options.onReflectionFailed(target, error);
        }
        return FilePairProcessResults.FAILED;
    }
}

/**
 * Synchronise a single file between database and storage based on freshness comparison.
 * @param host Services container
 * @param log Logging function
 * @param file Storage file information
 * @param doc Database entry
 */
export async function syncFileBetweenDBandStorage(
    host: NecessaryServices<"setting" | "vault" | "path", "storageAccess" | "fileHandler">,
    log: LogFunction,
    file: UXFileInfoStub,
    doc: MetaEntry,
    scanOptions?: VaultScanOptions
): Promise<FilePairProcessResult> {
    return await syncFileWithContext(host, log, file, doc, { options: scanOptions });
}

/**
 * Choose the reconciliation direction for an admitted file using freshness and filename spelling.
 * @remarks Equal-time files can require multiple document operations. Their follow-up operations recheck readiness.
 */
async function syncFileWithContext(
    host: NecessaryServices<"setting" | "vault" | "path", "storageAccess" | "fileHandler">,
    log: LogFunction,
    file: UXFileInfoStub,
    doc: MetaEntry,
    context: FileReconciliationContext
): Promise<FilePairProcessResult> {
    const { options, scan } = context;
    const docPath = getPathFromEntry(host, doc);
    if (!doc) {
        throw new Error(`Missing doc:${docPath}`);
    }

    const compareFilename = shouldCheckFilenameCaseBeforeFreshness(file.path, docPath, doc, host.services);
    // A different local spelling has to be checked before age can choose a direction.
    const compareResult = compareFilename ? TARGET_IS_NEW : host.services.path.compareFileFreshness(file, doc);
    switch (compareResult) {
        case BASE_IS_NEW:
            if (!host.services.vault.isFileSizeTooLarge(file.stat.size)) {
                log("STORAGE -> DB :" + file.path);
                return (await host.serviceModules.fileHandler.storeFileToDB(file))
                    ? FilePairProcessResults.COMPLETED
                    : FilePairProcessResults.FAILED;
            } else {
                log(
                    `STORAGE -> DB : ${file.path} has been skipped due to file size exceeding the limit`,
                    LOG_LEVEL_NOTICE
                );
                return FilePairProcessResults.SKIPPED;
            }
        case TARGET_IS_NEW:
            if (
                !host.services.vault.isFileSizeTooLarge(doc.size) &&
                (!compareFilename || !host.services.vault.isFileSizeTooLarge(file.stat.size))
            ) {
                log("STORAGE <- DB :" + docPath);
                const observed = compareFilename ? file : stripAllPrefixes(docPath);
                const reflection = await reflectScannedEntry(
                    host,
                    log,
                    doc,
                    observed,
                    false,
                    options,
                    scan?.reportReadFailure
                );
                if (reflection === FilePairProcessResults.COMPLETED) {
                    host.services.context.events.emitEvent("event-file-changed", {
                        file: file.path,
                        automated: true,
                    });
                } else if (reflection === FilePairProcessResults.FAILED) {
                    log(`STORAGE <- DB : Could not read ${file.path}`, scan?.failureLogLevel ?? LOG_LEVEL_NOTICE);
                }
                return reflection;
            } else {
                log(
                    `STORAGE <- DB : ${file.path} has been skipped due to file size exceeding the limit`,
                    LOG_LEVEL_NOTICE
                );
                return FilePairProcessResults.SKIPPED;
            }
        case EVEN:
            if (
                host.services.vault.isFileSizeTooLarge(file.stat.size) ||
                host.services.vault.isFileSizeTooLarge(doc.size)
            ) {
                log(
                    `STORAGE ? DB : ${file.path} has been skipped due to file size exceeding the limit`,
                    LOG_LEVEL_NOTICE
                );
                return FilePairProcessResults.SKIPPED;
            }
            return await reconcileEqualTimeFiles(host, log, file, doc, context);
        default:
            log("STORAGE ?? DB :" + file.path + " Something got weird");
            return FilePairProcessResults.FAILED;
    }
}

/**
 * Check unchanged Metadata, then try recording provenance or comparing and saving content.
 * @remarks Each document operation releases its own lock. During a scan, verify readiness before the next operation.
 * A verified Metadata read can also qualify the scanner to report another local read failure.
 * @throws A scan interruption or a local database read failure from the earlier inspection steps.
 */
async function reconcileEqualTimeFiles(
    host: NecessaryServices<never, "fileHandler">,
    log: LogFunction,
    file: UXFileInfoStub,
    doc: MetaEntry,
    { options, scan }: FileReconciliationContext
): Promise<FilePairProcessResult> {
    const handler = host.serviceModules.fileHandler;
    const reportLocalReadError: [] | [true] = scan ? [true] : [];
    if (
        options?.strictContentCheck === false &&
        (await handler.canSkipUnchangedFile?.(file, doc, ...reportLocalReadError))
    ) {
        scan?.recordVerifiedMetadata?.();
        log(`STORAGE ? DB : ${file.path} skipped using unchanged storage and revision metadata`, LOG_LEVEL_DEBUG);
        return FilePairProcessResults.SKIPPED;
    }

    // Check the connection again after the previous operation has released its file lock.
    if (doc._rev) {
        const record = () => handler.tryRecordUntrackedFileRevision(file, doc._rev!, ...reportLocalReadError);
        if (await (scan ? scan.runOnDatabase(record) : record())) {
            log("STORAGE == DB :" + file.path, LOG_LEVEL_DEBUG);
            return FilePairProcessResults.COMPLETED;
        }
    }
    log("STORAGE ? DB :" + file.path + " Checking content", LOG_LEVEL_DEBUG);
    try {
        const store = () => handler.storeFileToDB(file, false, false, { revalidateStorage: true });
        return (await (scan ? scan.runOnDatabase(store) : store()))
            ? FilePairProcessResults.COMPLETED
            : FilePairProcessResults.FAILED;
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        scan?.reportReadFailure(error);
        log(`STORAGE ? DB : Could not reconcile ${file.path}`, scan?.failureLogLevel ?? LOG_LEVEL_NOTICE);
        log(error, LOG_LEVEL_VERBOSE);
        return FilePairProcessResults.FAILED;
    }
}

function createComparisonPathLookup(settings: ObsidianLiveSyncSettings, paths: readonly FilePathWithPrefix[]) {
    return Object.fromEntries(paths.map((path) => [convertCase(settings, path), path])) as Record<
        FilePathWithPrefixLC,
        FilePathWithPrefix
    >;
}

/**
 * Collect selected storage stubs for later policy and content checks.
 * @param host - Borrowed Vault-selection and storage-listing capabilities.
 * @param settings - Comparison-key normalisation settings.
 * @param log - Collection diagnostics.
 * @returns Path and comparison-key lookups of selected storage observations.
 * @remarks Content acquisition remains with the later file-handler operations.
 */
export async function collectFilesOnStorage(
    host: NecessaryServices<"vault", "storageAccess">,
    settings: ObsidianLiveSyncSettings,
    log: LogFunction
) {
    log("Collecting local files on the storage", LOG_LEVEL_VERBOSE);
    const filesStorageSrc = await host.serviceModules.storageAccess.getFiles();

    const _filesStorage: UXFileInfoStub[] = [];

    for (const f of filesStorageSrc) {
        if (shouldBeIgnored(f.path)) continue;
        if (await host.services.vault.isTargetFile(f.path)) {
            _filesStorage.push(f);
        }
    }

    const storageFileNameMap = Object.fromEntries(_filesStorage.map((e) => [e.path, e]));

    const storageFileNames = Object.keys(storageFileNameMap) as FilePathWithPrefix[];

    const storageFileNameCI2CS = createComparisonPathLookup(settings, storageFileNames);
    return { storageFileNameMap, storageFileNames, storageFileNameCI2CS };
}

/**
 * Collect selected Metadata while quarantining unresolved document identities.
 * @param host - Borrowed database, Vault-selection, and path capabilities.
 * @param settings - Comparison-key normalisation settings.
 * @param log - Collection diagnostics.
 * @param showingNotice - Whether progress is reported as a visible notice.
 * @returns Metadata lookups and comparison keys which ordinary scans must quarantine.
 * @remarks Conflicts are retained for later policy checks. This collection does
 * not repair identities, write revisions, or fetch file bodies.
 */
export async function collectDatabaseFiles(
    host: NecessaryServices<"database" | "vault" | "path", never>,
    settings: ObsidianLiveSyncSettings,
    log: LogFunction,
    showingNotice: boolean
) {
    log("Collecting local files on the DB", LOG_LEVEL_VERBOSE);
    const _DBEntries: MetaEntry[] = [];
    const unresolvedFileNamesLC = new Set<FilePathWithPrefixLC>();
    const resolvableFileNamesLC = new Set<FilePathWithPrefixLC>();
    let count = 0;
    // Fetch all documents from the database (including conflicts to prevent overwriting).
    for await (const doc of host.services.database.localDatabase.findAllNormalDocs({ conflicts: true }) || []) {
        count++;
        if (count % 25 === 0)
            log(
                `Collecting local files on the DB: ${count}`,
                showingNotice ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO,
                "syncAll"
            );
        if (!isMetaEntry(doc)) {
            const documentId = (doc as unknown as { _id?: string })._id ?? "unknown";
            log(`Invalid Metadata entry: ${documentId}`, LOG_LEVEL_INFO);
            continue;
        }
        const identity = await inspectMetadataDocumentIdentity(host, doc);
        if (identity.status === MetadataDocumentIdentityStatuses.EXCLUDED) {
            continue;
        }
        if (identity.status === MetadataDocumentIdentityStatuses.UNRESOLVED) {
            const { diagnostic } = identity;
            const unresolvedKey = convertCase(settings, stripAllPrefixes(diagnostic.declaredPath));
            unresolvedFileNamesLC.add(unresolvedKey);
            log(
                `Metadata identity is unresolved and will be left unchanged: ${diagnostic.declaredPath} (${diagnostic.reason})`,
                LOG_LEVEL_INFO
            );
            continue;
        }
        const path = identity.declaredPath;

        if (
            host.services.vault.isValidPath(path) &&
            !shouldBeIgnored(path) &&
            (await host.services.vault.isTargetFile(path))
        ) {
            _DBEntries.push(doc);
            resolvableFileNamesLC.add(convertCase(settings, stripAllPrefixes(path)));
        }
    }

    const databaseFileNameMap = Object.fromEntries(_DBEntries.map((e) => [getPathFromEntry(host, e), e])) as Record<
        FilePathWithPrefix,
        MetaEntry
    >;
    const databaseFileNames = Object.keys(databaseFileNameMap) as FilePathWithPrefix[];
    const databaseFileNameCI2CS = createComparisonPathLookup(settings, databaseFileNames);

    // A stale enumerated document must not suppress the established path-based
    // resolution flow. Quarantine the storage path only when no consistent,
    // selected Metadata entry can represent that logical path.
    const quarantinedFileNamesLC = new Set(
        [...unresolvedFileNamesLC].filter((path) => !resolvableFileNamesLC.has(path))
    );
    return {
        databaseFileNameMap,
        databaseFileNames,
        databaseFileNameCI2CS,
        quarantinedFileNamesLC,
    };
}

export async function updateToDatabase(
    host: NecessaryServices<"vault", "fileHandler">,
    log: LogFunction,
    logLevel: LOG_LEVEL,
    file: UXFileInfoStub
): Promise<FilePairProcessResult> {
    if (!host.services.vault.isFileSizeTooLarge(file.stat.size)) {
        const path = file.path;
        if (!(await host.serviceModules.fileHandler.storeFileToDB(file))) {
            return FilePairProcessResults.FAILED;
        }
        host.services.context.events.emitEvent("event-file-changed", { file: path, automated: true });
        return FilePairProcessResults.COMPLETED;
    } else {
        log(`UPDATE DATABASE: ${file.path} has been skipped due to file size exceeding the limit`, logLevel);
        return FilePairProcessResults.SKIPPED;
    }
}

export async function updateToStorage(
    host: NecessaryServices<"vault" | "path", "fileHandler">,
    log: LogFunction,
    logLevel: LOG_LEVEL,
    w: MetaEntry,
    scanOptions?: VaultScanOptions
): Promise<FilePairProcessResult> {
    return await updateToStorageWithContext(host, log, logLevel, w, { options: scanOptions });
}

/**
 * Reflect an admitted database-only entry into storage using the scan's failure handling.
 * @returns The reflection outcome. A failed reflection leaves the path eligible for a later scan.
 */
export async function updateToStorageWithContext(
    host: NecessaryServices<"vault" | "path", "fileHandler">,
    log: LogFunction,
    logLevel: LOG_LEVEL,
    w: MetaEntry,
    { options, scan }: FileReconciliationContext
): Promise<FilePairProcessResult> {
    // Exists in database but not in storage.
    const path = getPathFromEntry(host, w);
    if (w && !(w.deleted || w._deleted)) {
        if (!host.services.vault.isFileSizeTooLarge(w.size)) {
            // Prevent applying the conflicted state to the storage.
            if ((w._conflicts?.length ?? 0) > 0) {
                log(`UPDATE STORAGE: ${path} has conflicts. skipped (x)`, LOG_LEVEL_INFO);
                return FilePairProcessResults.SKIPPED;
            }
            const reflected = await reflectScannedEntry(host, log, w, null, true, options, scan?.reportReadFailure);
            // Keep a failed reflection retryable. Treating it as success would let
            // the caller persist the database mtime as a locally observed file and
            // a later newer-wins scan could misclassify the missing file as deleted.
            if (reflected !== FilePairProcessResults.COMPLETED) {
                return reflected;
            }
            host.services.context.events.emitEvent("event-file-changed", {
                file: path,
                automated: true,
            });
            log(`Check or pull from db:${path} OK`);
            return FilePairProcessResults.COMPLETED;
        } else {
            log(`UPDATE STORAGE: ${path} has been skipped due to file size exceeding the limit`, logLevel);
            return FilePairProcessResults.SKIPPED;
        }
    } else if (w) {
        log(`Deletion history skipped: ${path}`, LOG_LEVEL_VERBOSE);
        return FilePairProcessResults.SKIPPED;
    } else {
        log(`entry not found: ${path}`);
        return FilePairProcessResults.FAILED;
    }
}

export async function syncStorageAndDatabase(
    host: NecessaryServices<"setting" | "vault" | "path", "storageAccess" | "fileHandler">,
    log: LogFunction,
    file: UXFileInfoStub,
    logLevel: LOG_LEVEL,
    doc: MetaEntry,
    scanOptions?: VaultScanOptions
): Promise<FilePairProcessResult> {
    return await syncStorageAndDatabaseWithContext(host, log, file, logLevel, doc, { options: scanOptions });
}

/**
 * Check eligibility and reconcile an admitted storage file and its database entry.
 * @remarks The context supplies the scan's readiness and per-file failure handling when called from a full scan.
 */
export async function syncStorageAndDatabaseWithContext(
    host: NecessaryServices<"setting" | "vault" | "path", "storageAccess" | "fileHandler">,
    log: LogFunction,
    file: UXFileInfoStub,
    logLevel: LOG_LEVEL,
    doc: MetaEntry,
    context: FileReconciliationContext
): Promise<FilePairProcessResult> {
    // Prevent applying the conflicted state to the storage.
    if ((doc._conflicts?.length ?? 0) > 0) {
        log(`SYNC DATABASE AND STORAGE: ${file.path} has conflicts. skipped`, LOG_LEVEL_INFO);
        return FilePairProcessResults.SKIPPED;
    }
    if (!host.services.vault.isFileSizeTooLarge(file.stat.size) && !host.services.vault.isFileSizeTooLarge(doc.size)) {
        return await syncFileWithContext(host, log, file, doc, context);
    } else {
        log(
            `SYNC DATABASE AND STORAGE: ${getPathFromEntry(host, doc)} has been skipped due to file size exceeding the limit`,
            logLevel
        );
        return FilePairProcessResults.SKIPPED;
    }
}
