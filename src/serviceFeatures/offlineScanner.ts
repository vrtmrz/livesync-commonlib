import { LOG_LEVEL_INFO, LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "@lib/common/types";
import { isRemediationModeActive } from "@lib/common/utils";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import { createInstanceLogFunction, type LogFunction } from "@lib/services/lib/logUtils";
import { UnresolvedErrorManager } from "@lib/services/base/UnresolvedErrorManager";
import { isVaultScanCompleted, type VaultScanOptions, type VaultScanResult } from "@lib/services/base/VaultScanResult";
import { collectDeletedFilesWithRunner } from "./offlineScanner/metadata";
import type { ScanAttemptContext } from "./offlineScanner/database";
import {
    runOfflineScanWithAnswer,
    synchroniseFilePairs,
    type CarriedOfflineDeletionAnswer,
} from "./offlineScanner/scan";
import { FullScanModes, OfflineDeletionDecisions, type FullScanOptions } from "./offlineScanner/types";

export { isVaultScanCompleted, VaultScanResults } from "@lib/services/base/VaultScanResult";
export type { VaultScanResult } from "@lib/services/base/VaultScanResult";
export {
    FilePairProcessResults,
    MetadataDocumentNamespaces,
    MetadataDocumentIdentityStatuses,
    OfflineScanUnresolvedReasons,
    MetadataDocumentRepairResults,
    FullScanModes,
    ExtraOnRemote,
    ExtraOnLocal,
    OfflineDeletionDecisions,
} from "./offlineScanner/types";
export type {
    OfflineDeletionDecision,
    FilePairProcessResult,
    MetadataDocumentNamespace,
    OfflineScanUnresolvedDiagnostic,
    MetadataDocumentIdentityInspection,
    MetadataDocumentIdentityIssue,
    MetadataDocumentRepairRequest,
    MetadataDocumentRepairResult,
    FullScanOptions,
    FullScanMode,
} from "./offlineScanner/types";
export {
    getMetadataDocumentNamespace,
    inspectMetadataDocumentIdentity,
    inspectMetadataDocumentIdentities,
    repairMetadataDocumentIdentity,
    collectDeletedFiles,
} from "./offlineScanner/metadata";
export { getPathFromEntry, convertCase } from "./offlineScanner/paths";
export { clearOfflineScannerLastSeen } from "./offlineScanner/fileStatus";
export {
    syncFileBetweenDBandStorage,
    collectFilesOnStorage,
    collectDatabaseFiles,
    updateToDatabase,
    updateToStorage,
    syncStorageAndDatabase,
} from "./offlineScanner/files";
export {
    getFilePairState,
    resolveFilePairAction,
    processFilePair,
    isOfflineLocalDeletion,
    getOfflineDeletionLimit,
} from "./offlineScanner/scan.filePair";
export { synchroniseAllFilesBetweenDBandStorage } from "./offlineScanner/scan";

/** The number of paths listed when confirming offline deletions. */
const OFFLINE_DELETION_PREVIEW_COUNT = 10;

/**
 * Create the confirmation used when a scan asks about offline local deletions.
 * @param host - Borrowed confirmation and translation capabilities.
 * @returns A question whose default, dismissal, and unrecognised answers keep the files for a later scan. It
 * resolves to `undefined` when the host's confirmation is unattended, because nobody decided then.
 * @remarks A scan asks when it finds more candidates than its limit, and, within the limit, when a person chose to
 * decide later about files which are still missing. The message gives whichever reason applies. An unattended
 * host, such as a headless one, answers with the default action without asking, so the default must never delete.
 * It is still asked, so that the question reaches its log.
 */
export function createOfflineDeletionConfirmation(
    host: NecessaryServices<"API", never>
): NonNullable<FullScanOptions["confirmOfflineDeletions"]> {
    return async (paths, limit) => {
        const translate = host.services.context.translate;
        const confirm = host.services.API.confirm;
        const DELETE = translate("offlineScanner.optionDeleteEverywhere");
        const RESTORE = translate("offlineScanner.optionRestore");
        const LATER = translate("offlineScanner.optionLater");
        const listed = paths.slice(0, OFFLINE_DELETION_PREVIEW_COUNT).map((path) => `- \`${path}\``);
        if (paths.length > listed.length) {
            // An empty line ends the list, so that this line is not read as part of its last item.
            listed.push(
                "",
                translate("offlineScanner.msgMoreOfflineDeletions", { count: `${paths.length - listed.length}` })
            );
        }
        // Within the limit, a scan asks only because an earlier question about some of these files is not settled.
        const messageKey =
            paths.length <= limit
                ? "offlineScanner.msgConfirmDeferredOfflineDeletions"
                : "offlineScanner.msgConfirmOfflineDeletions";
        const message = translate(messageKey, {
            count: `${paths.length}`,
            limit: `${limit}`,
            paths: listed.join("\n"),
        });
        // A host can give the keyboard focus to the first button. A stray key press must not record the
        // deletions, so the button which decides later comes first and the one which deletes comes last.
        const answer = await confirm.askSelectStringDialogue(message, [LATER, RESTORE, DELETE], {
            title: translate("offlineScanner.titleConfirmOfflineDeletions"),
            defaultAction: LATER,
        });
        if (confirm.unattended) {
            // The host answered by itself, so the answer is nobody's decision.
            return undefined;
        }
        if (answer === DELETE) {
            return OfflineDeletionDecisions.DELETE;
        }
        if (answer === RESTORE) {
            return OfflineDeletionDecisions.RESTORE;
        }
        return OfflineDeletionDecisions.LATER;
    };
}

/**
 * Check configuration, suspension, and remediation policy before a full scan.
 * @param host - Borrowed settings and store capabilities.
 * @param errorManager - Owner of the existing scan notices.
 * @param log - Logger retained by the scan call contract.
 * @param showingNotice - Whether blocked-policy notices should be visible.
 * @param ignoreSuspending - Allow an explicitly requested scan while watching is suspended.
 * @returns Whether the current policy permits scanning; no file work is started.
 */
export function canProceedScan(
    host: NecessaryServices<"keyValueDB" | "setting", never>,
    errorManager: UnresolvedErrorManager,
    log: LogFunction,
    showingNotice: boolean = false,
    ignoreSuspending: boolean = false
): boolean {
    // const isInitialized = (await host.services.keyValueDB.kvDB.get("initialized")) || false;

    const settings = host.services.setting.currentSettings();

    // Check if LiveSync is configured
    const ERR_NOT_CONFIGURED =
        "LiveSync is not configured yet. Synchronising between the storage and the local database is now prevented.";
    if (!settings.isConfigured) {
        errorManager.showError(ERR_NOT_CONFIGURED, showingNotice ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO);
        return false;
    }
    errorManager.clearError(ERR_NOT_CONFIGURED);

    // Check if file watching is suspended
    const ERR_SUSPENDING =
        "Now suspending file watching. Synchronising between the storage and the local database is now prevented.";
    if (!ignoreSuspending && settings.suspendFileWatching) {
        errorManager.showError(ERR_SUSPENDING, showingNotice ? LOG_LEVEL_NOTICE : LOG_LEVEL_INFO);
        return false;
    }
    errorManager.clearError(ERR_SUSPENDING);

    // Check if in remediation mode
    const MSG_IN_REMEDIATION = `Started in remediation Mode! (Max mtime for reflect events is set). Synchronising between the storage and the local database is now prevented.`;
    if (isRemediationModeActive(settings)) {
        errorManager.showError(MSG_IN_REMEDIATION, LOG_LEVEL_NOTICE);
        return false;
    }
    errorManager.clearError(MSG_IN_REMEDIATION);
    return true;
}

/**
 * Convert legacy notice flags or an options object into the shared scan contract.
 * @param showingNoticeOrOptions - Current options or the legacy notice flag.
 * @param ignoreSuspending - Legacy suspension override.
 * @returns Options with the ordinary newer-wins mode supplied as the default.
 */
export function normaliseFullScanOptions(
    showingNoticeOrOptions: Partial<FullScanOptions> | boolean | undefined,
    ignoreSuspending: boolean = false
): FullScanOptions {
    if (typeof showingNoticeOrOptions === "object") {
        return {
            mode: FullScanModes.NEWER_WINS,
            ...showingNoticeOrOptions,
        };
    }
    return {
        mode: FullScanModes.NEWER_WINS,
        showingNotice: showingNoticeOrOptions ?? false,
        ignoreSuspending,
    };
}

/**
 * Perform a full scan and synchronisation between database and storage.
 * @param host Services container
 * @param log Logging function
 * @param errorManager Error manager
 * @param options - Scan policy, including suspension, freshness, and partial failure handling.
 * @returns The aggregate scan outcome, including accepted individual file failures.
 * @remarks Policy blockers remain visible through the unresolved error manager. After admission, the scan
 * waits for database readiness and can repeat collection once after recovery of the same selection, and once
 * more while the answer which a person gave this scan call about offline deletions waits to be applied.
 */
export async function performFullScan(
    host: NecessaryServices<"setting" | "vault" | "path" | "database" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    errorManager: UnresolvedErrorManager,
    options?: Partial<FullScanOptions>
): Promise<VaultScanResult>;
/** Run the same full scan using the legacy notice and suspension flags. */
export async function performFullScan(
    host: NecessaryServices<"setting" | "vault" | "path" | "database" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    errorManager: UnresolvedErrorManager,
    showingNotice?: boolean,
    ignoreSuspending?: boolean
): Promise<VaultScanResult>;
export async function performFullScan(
    host: NecessaryServices<"setting" | "vault" | "path" | "database" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    errorManager: UnresolvedErrorManager,
    showingNoticeOrOptions: Partial<FullScanOptions> | boolean = false,
    ignoreSuspending: boolean = false
): Promise<VaultScanResult> {
    const options = normaliseFullScanOptions(showingNoticeOrOptions, ignoreSuspending);
    const showingNotice = options.showingNotice ?? false;
    const shouldIgnoreSuspending = options.ignoreSuspending ?? false;

    if (!canProceedScan(host, errorManager, log, showingNotice, shouldIgnoreSuspending)) {
        return false;
    }
    return await runOfflineScanWithAnswer(host, log, (attempt, carried) =>
        scanFullVault(host, log, options, attempt, carried)
    );
}

/**
 * Restore persisted events, expire old deletion history, and reconcile one attempt's files.
 * @remarks The caller holds the scan lock. Recheck readiness before each database stage and before writing
 * the initialisation marker or reporting completion. An interrupted attempt never reaches later stages.
 */
async function scanFullVault(
    host: NecessaryServices<"setting" | "vault" | "path" | "database" | "keyValueDB", "storageAccess" | "fileHandler">,
    log: LogFunction,
    options: FullScanOptions,
    attempt: ScanAttemptContext,
    carried: CarriedOfflineDeletionAnswer
): Promise<VaultScanResult> {
    const { runOnDatabase } = attempt;
    const showingNotice = options.showingNotice ?? false;
    log("Opening the key-value database", LOG_LEVEL_VERBOSE);
    const { kvDB } = attempt.fileStatus;
    const isInitialized = (await kvDB.get("initialized")) || false;

    if (showingNotice) {
        log("Initialising", LOG_LEVEL_NOTICE, "syncAll");
    }
    if (isInitialized) {
        log("Restoring storage state", LOG_LEVEL_VERBOSE);
        await runOnDatabase(() => host.serviceModules.storageAccess.restoreState());
    }

    log("Initialising and checking database files");
    log("Checking deleted files");
    await runOnDatabase(() => collectDeletedFilesWithRunner(host, log, runOnDatabase));
    const outcome = await synchroniseFilePairs(host, log, options, attempt, carried);

    if (!isInitialized) {
        await runOnDatabase(() => kvDB.set("initialized", true));
    }
    return await runOnDatabase(() => {
        outcome.report();
        log("Initialised, now tracking files.", LOG_LEVEL_VERBOSE);
        if (showingNotice && isVaultScanCompleted(outcome.result)) {
            log("Initialisation complete.", LOG_LEVEL_NOTICE, "syncAll");
        }
        return outcome.result;
    });
}

/**
 * Associate the initialiser file feature with the app lifecycle events.
 * This function binds initialisation handlers to the appropriate lifecycle events.
 * @param host Services container with required dependencies
 */
export function useOfflineScanner(
    host: NecessaryServices<
        "API" | "appLifecycle" | "setting" | "vault" | "path" | "database" | "keyValueDB",
        "storageAccess" | "fileHandler"
    >
) {
    const log = createInstanceLogFunction("SF:OfflineScanner", host.services.API);
    const errorManager = new UnresolvedErrorManager(host.services.appLifecycle, host.services.context.events);
    const confirmOfflineDeletions = createOfflineDeletionConfirmation(host);

    // Handler for vault scanning
    const handleScanVault = async (
        showingNotice?: boolean,
        ignoreSuspending: boolean = false,
        continueOnFileFailure: boolean = false,
        scanOptions?: VaultScanOptions
    ): Promise<VaultScanResult> => {
        return await performFullScan(host, log, errorManager, {
            showingNotice,
            ignoreSuspending,
            continueOnFileFailure,
            strictContentCheck: scanOptions?.strictContentCheck,
            onReflectionFailed: scanOptions?.onReflectionFailed,
            reflectionOperation: scanOptions?.reflectionOperation,
            confirmOfflineDeletions,
        });
    };
    // Bind handlers to lifecycle events
    host.services.vault.scanVault.addHandler(handleScanVault);
}
