import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE, type ObsidianLiveSyncSettings } from "@lib/common/types";
import { TARGET_IS_NEW } from "@lib/common/models/shared.const.symbols";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import type { ScanFileOperations } from "./database";
import { forgetFileMTime, hasFileMTime, rememberFileMTime, type FileStatusContext } from "./fileStatus";
import { convertCase, getPathFromEntry } from "./paths";
import {
    FilePairProcessResults,
    FullScanModes,
    type FilePair,
    type FilePairProcessResult,
    type FullScanOptions,
} from "./types";

/**
 * Select recovery work from existing pairs without reading file bodies.
 * @returns Present-file attempts, cleanup-only attempts, and enumeration failures.
 * @remarks Only an ordinary opt-in scan participates. Absent candidates cause
 * one keys-only query; surviving provenance or last-seen state rediscovers cleanup.
 */
export async function planDeletionRecovery(
    host: NecessaryServices<"setting" | "path", "fileHandler">,
    pairs: FilePair[],
    fileStatus: FileStatusContext,
    options: FullScanOptions,
    log: LogFunction
) {
    const handler = host.serviceModules.fileHandler;
    const settings = host.services.setting.currentSettings();
    // Explicit Fetch/Inspector policies and hosts without recovery support retain their existing behaviour.
    const enabled =
        options.mode === FullScanModes.NEWER_WINS &&
        !options.extraOnLocal &&
        !options.extraOnRemote &&
        handler.supportsDeletionRecovery?.() === true;
    const recoveries = new Set<FilePair>();
    const cleanup = new Set<FilePair>();
    let maintenanceFailures = 0;
    if (!enabled) return { enabled, recoveries, cleanup, maintenanceFailures };
    const absent: FilePair[] = [];
    for (const pair of pairs) {
        const { file, doc } = pair;
        // Tombstones and conflicts have no retained, unambiguous deletion to recover.
        if (!doc?.deleted || doc._deleted || doc._conflicts?.length) continue;
        if (!file) {
            absent.push(pair);
        } else if (host.services.path.compareFileFreshness(file, doc) === TARGET_IS_NEW) {
            recoveries.add(pair);
        }
    }
    // Only absent candidates need key discovery; existing evidence can identify interrupted cleanup without body reads.
    if (absent.length) {
        try {
            const keys = new Set((await handler.listDeletionRecoveryPaths!()).map((p) => convertCase(settings, p)));
            for (const pair of absent) {
                const key = convertCase(settings, getPathFromEntry(host, pair.doc!));
                // Either surviving record is enough to rediscover cleanup after partial persistence.
                if (keys.has(key) || hasFileMTime(fileStatus, key)) cleanup.add(pair);
            }
        } catch (error) {
            maintenanceFailures++;
            log("Deletion recovery could not enumerate provenance; bookkeeping remains incomplete.", LOG_LEVEL_NOTICE);
            log(error, LOG_LEVEL_VERBOSE);
        }
    }
    return { enabled, recoveries, cleanup, maintenanceFailures };
}

/** Counts reported after both the cleanup and reconciliation phases. */
export interface DeletionRecoveryProgress {
    applied: number;
    deferred: number;
    pending: number;
}

/** The collaborators and state used by one scan's deletion recovery work. */
export interface DeletionRecoveryContext {
    readonly host: NecessaryServices<"setting" | "path", "fileHandler">;
    readonly settings: ObsidianLiveSyncSettings;
    readonly ignoreSuspending?: boolean;
    readonly fileStatus: FileStatusContext;
    readonly progress: DeletionRecoveryProgress;
    readonly log: LogFunction;
}

/**
 * Recover a pair selected by the deletion planner and record its resulting file state.
 * @remarks The planner only selects pairs with Metadata and a host recovery handler.
 * Physical absence clears last-seen state even while provenance cleanup remains pending.
 */
export async function processDeletionRecoveryPair(
    context: DeletionRecoveryContext,
    pair: FilePair,
    cleanupOnly: boolean,
    { reportReadFailure }: Pick<ScanFileOperations, "reportReadFailure">
): Promise<FilePairProcessResult> {
    const { host, settings, ignoreSuspending, fileStatus, progress, log } = context;
    // The plan can outlive a settings change, so check suspension when each attempt starts.
    if (!ignoreSuspending && host.services.setting.currentSettings().suspendFileWatching) {
        return FilePairProcessResults.SKIPPED;
    }

    const { file, doc } = pair;
    const key = convertCase(settings, getPathFromEntry(host, doc!));
    // Keep the observed file retryable if recovery rejects before returning a result.
    if (file) {
        rememberFileMTime(fileStatus, key, file.stat.mtime);
    }
    const result = await host.serviceModules.fileHandler.recoverDatabaseDeletion!(doc!, cleanupOnly);
    if (result.file === "absent") {
        forgetFileMTime(fileStatus, key);
    } else if (file) {
        rememberFileMTime(fileStatus, key, file.stat.mtime);
    }
    if (result.file === "absent" && !cleanupOnly) {
        progress.applied++;
    }
    if (result.status === "deferred") {
        progress.deferred++;
    }
    if (result.provenance === "pending") {
        progress.pending++;
    }
    if (result.warning || result.status !== "applied") {
        const detail = result.warning ? `${result.reason}; ${result.warning}` : result.reason;
        log(`Deletion recovery ${result.status}: ${doc!.path} (${detail})`, LOG_LEVEL_VERBOSE);
        if (result.error) {
            reportReadFailure(result.error);
            log(result.error, LOG_LEVEL_VERBOSE);
        }
    }
    if (result.status === "failed") {
        return FilePairProcessResults.FAILED;
    }
    return result.status === "deferred" ? FilePairProcessResults.SKIPPED : FilePairProcessResults.COMPLETED;
}
