import { unique } from "octagonal-wheels/collection";
import { forEachInScope } from "octagonal-wheels/concurrency/scoped.iteration";
import { withScope } from "octagonal-wheels/resource/scope";
import {
    LOG_LEVEL_INFO,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_VERBOSE,
    type FilePathWithPrefix,
    type FilePathWithPrefixLC,
    type MetaEntry,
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
import { readDeferredOfflineDeletions, writeDeferredOfflineDeletions } from "./deferredDeletions";
import {
    loadFileStatus,
    flushFileStatus,
    forgetFileMTime,
    getFileMTimeFromMap,
    hasFileMTime,
    rememberFileMTime,
    saveFileStatus,
    type FileStatusContext,
} from "./fileStatus";
import { collectFilesOnStorage, collectDatabaseFiles } from "./files";
import {
    planDeletionRecovery,
    processDeletionRecoveryPair,
    type DeletionRecoveryContext,
    type DeletionRecoveryProgress,
} from "./scan.deletionRecovery";
import {
    collectOfflineLocalDeletions,
    countLiveFilePairs,
    getFilePairState,
    getOfflineDeletionLimit,
    processFilePairWithContext,
    type OfflineDeletionHandling,
} from "./scan.filePair";
import { convertCase, getPathFromEntry } from "./paths";
import {
    FilePairProcessResults,
    FullScanModes,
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
 * its separate three-file admission limit. Each attempt reuses one collection,
 * which it takes again after asking about offline deletions.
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
    return await runOfflineScanWithAnswer(host, log, async (attempt, carried) => {
        const outcome = await synchroniseFilePairs(host, log, options, attempt, carried);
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
 * Ask the host about offline deletions.
 * @param confirm - The host's confirmation, which can take any time to settle.
 * @returns The decision of a person, or `undefined` when nobody decided: the host did not ask a person, the
 * confirmation failed, or the answer was unrecognised. The files are then kept for a later scan, as they are for
 * `later`, but nothing is remembered.
 */
async function askOfflineDeletions(
    confirm: NonNullable<FullScanOptions["confirmOfflineDeletions"]>,
    paths: FilePathWithPrefix[],
    limit: number,
    log: LogFunction
): Promise<OfflineDeletionDecision | undefined> {
    try {
        const answer = await confirm(paths, limit);
        return Object.values(OfflineDeletionDecisions).includes(answer) ? answer : undefined;
    } catch (error) {
        log("Offline deletions could not be confirmed; they are kept for a later scan.", LOG_LEVEL_VERBOSE);
        log(error, LOG_LEVEL_VERBOSE);
        return undefined;
    }
}

/**
 * Read the candidates about which a person chose to decide later.
 * @param attempt - The scan's key-value store and its database admission.
 * @returns Their comparison keys, or `undefined` when the list cannot be read. The scan then cannot tell whether a
 * person was asked about a candidate, so it decides nothing.
 * @throws A scan interruption.
 */
async function loadDeferredDeletions(
    { fileStatus, runOnDatabase }: Pick<ScanAttemptContext, "fileStatus" | "runOnDatabase">,
    log: LogFunction
): Promise<ReadonlySet<string> | undefined> {
    try {
        return await runOnDatabase(() => readDeferredOfflineDeletions(fileStatus));
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        log("The offline deletions which were left for later could not be read.", LOG_LEVEL_INFO);
        log(error, LOG_LEVEL_VERBOSE);
        return undefined;
    }
}

/**
 * Store the candidates about which a person chose to decide later, when they differ from the stored ones.
 * @param attempt - The scan's key-value store and its database admission.
 * @param stored - The keys which this scan read before it decided.
 * @param keys - The keys to keep. An empty set clears the list.
 * @returns Whether the store holds every one of these keys now: they were written, they were stored already, or a
 * write which failed would only have removed entries.
 * @remarks A list which cannot be written does not change what this scan does with its candidates. The store then
 * still holds the list as this scan read it. An entry which should have been removed stays listed, which only
 * means that a later scan asks about it once more. An entry which should have been added is missing, so the caller
 * keeps the answer in force.
 * @throws A scan interruption.
 */
async function storeDeferredDeletions(
    { fileStatus, runOnDatabase }: Pick<ScanAttemptContext, "fileStatus" | "runOnDatabase">,
    stored: ReadonlySet<string>,
    keys: ReadonlySet<string>,
    log: LogFunction
): Promise<boolean> {
    if (stored.size === keys.size && [...keys].every((key) => stored.has(key))) {
        return true;
    }
    try {
        if (!(await runOnDatabase(() => writeDeferredOfflineDeletions(fileStatus, keys)))) {
            throw new Error("The key-value store changed before the list was written.");
        }
        return true;
    } catch (error) {
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        log("The offline deletions which were left for later could not be recorded.", LOG_LEVEL_INFO);
        log(error, LOG_LEVEL_VERBOSE);
        // The store still holds what this scan read. That is enough when every key which has to stay listed is there.
        return [...keys].every((key) => stored.has(key));
    }
}

/**
 * Form the comparison key under which an entry is paired with storage and its last-seen record is kept.
 */
function getEntryKey(host: NecessaryServices<"setting" | "path", never>, doc: MetaEntry): FilePathWithPrefixLC {
    return convertCase(host.services.setting.currentSettings(), getPathFromEntry(host, doc));
}

/**
 * Keep offline local deletions, with their last-seen records, for a later scan.
 * @param candidates - Pairs which pair processing treats as offline local deletions.
 * @returns The handling which makes pair processing skip each candidate.
 */
function keepOfflineDeletionsForLater(
    host: NecessaryServices<"path", never>,
    candidates: readonly FilePair[],
    log: LogFunction
): Map<FilePair, OfflineDeletionHandling> {
    for (const pair of candidates) {
        log(`Offline deletion kept for a later scan: ${getPathFromEntry(host, pair.doc!)}`, LOG_LEVEL_VERBOSE);
    }
    return new Map(candidates.map((pair) => [pair, OfflineDeletionDecisions.LATER]));
}

/**
 * Word the notice for candidates which a scan keeps because nobody decided to delete or restore them.
 * @param count - The number of candidates which the scan counted against the limit.
 * @returns A notice which names the reason for the question: more candidates than the limit, or, within the
 * limit, candidates about which a person had chosen to decide later.
 */
function describeKeptOfflineDeletions(count: number, limit: number): string {
    if (count > limit) {
        return `${count} files missing from storage exceed the limit of ${limit} offline deletions; they are kept for a later scan.`;
    }
    return `${count} files are missing from storage, among them files about which an earlier question has not been settled; they are kept for a later scan.`;
}

/**
 * Word the log entry for an answer which a scan applies.
 * @param count - The number of candidates which the question named.
 * @returns A phrase which names the reason for the question, as {@link describeKeptOfflineDeletions} does.
 */
function describeAnsweredOfflineDeletions(count: number, limit: number): string {
    return count > limit
        ? `Offline deletions above the limit of ${limit}`
        : "Offline deletions which were left for later";
}

/**
 * Forget the last-seen records of candidates which the host asked to restore, and persist that first.
 * @param candidates - Candidates to which the host's answer applies.
 * @returns Whether the store now holds the map without the records. Otherwise the records are back in place.
 * @remarks A restoration can fail, be skipped, or be interrupted. Without its record, the entry is an ordinary
 * database-only pair, which a retry, a standalone pair, and a later scan restore. A retained record would let a
 * later scan with fewer candidates record the deletion without asking.
 * @throws A scan interruption, after the records have been put back.
 */
async function forgetRestoredCandidates(
    host: NecessaryServices<"setting" | "path", never>,
    candidates: readonly FilePair[],
    { fileStatus, runOnDatabase }: Pick<ScanAttemptContext, "fileStatus" | "runOnDatabase">,
    log: LogFunction
): Promise<boolean> {
    const settings = host.services.setting.currentSettings();
    const forgotten = new Map<string, number>();
    for (const pair of candidates) {
        const key = convertCase(settings, getPathFromEntry(host, pair.doc!));
        const mtime = getFileMTimeFromMap(fileStatus, key);
        if (mtime !== undefined) {
            forgotten.set(key, mtime);
            forgetFileMTime(fileStatus, key);
        }
    }
    try {
        if (!(await runOnDatabase(() => flushFileStatus(fileStatus)))) {
            throw new Error("The last-seen store changed before the records were written.");
        }
        return true;
    } catch (error) {
        for (const [key, mtime] of forgotten) {
            rememberFileMTime(fileStatus, key, mtime);
        }
        if (error instanceof ScanInterruptedError) {
            throw error;
        }
        log(error, LOG_LEVEL_VERBOSE);
        return false;
    }
}

/**
 * The host's answer about offline local deletions, and what it was asked.
 */
type OfflineDeletionAnswer = {
    /** The decision of a person, or `undefined` when nobody decided. */
    readonly decision: OfflineDeletionDecision | undefined;
    readonly limit: number;
    /** The revision of each candidate which the question named, by comparison key. */
    readonly askedRevisions: ReadonlyMap<string, string | undefined>;
    /** The comparison keys of the candidates which were left for later, as the scan read them before it asked. */
    readonly deferred: ReadonlySet<string>;
};

/**
 * Form the comparison keys of the entries of these pairs.
 */
function getEntryKeys(host: NecessaryServices<"setting" | "path", never>, pairs: readonly FilePair[]): Set<string> {
    return new Set(pairs.map((pair) => getEntryKey(host, pair.doc!)));
}

/**
 * Keep the candidates left for later which these pairs do not settle.
 * @param pairs - The pairs which the scan processes.
 * @param deferred - The comparison keys of candidates about which a person chose to decide later.
 * @returns The keys which stay listed.
 * @remarks A key is settled once its file is in storage again, once the database records its deletion, or once it
 * has no last-seen record, whether or not these pairs hold its entry. Only a record makes an entry an offline
 * deletion, and a record is written only when a file is in storage or has just been written there, so such an entry
 * is restored and never recorded as a deletion. An identity repair which cannot write its removal of a record stops,
 * and undoes the removal in memory as well. An entry which is merely not a candidate at present, for example because
 * it carries a conflict or because the scan does not select its path, stays listed while it keeps its record: it can
 * become a candidate again, possibly at another revision, and nobody has decided about that.
 */
function selectUnsettledDeferrals(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: readonly FilePair[],
    deferred: ReadonlySet<string>,
    fileStatus: FileStatusContext
): Set<string> {
    const unsettled = new Set(deferred);
    if (unsettled.size === 0) {
        return unsettled;
    }
    const settings = host.services.setting.currentSettings();
    for (const pair of pairs) {
        if (pair.file) {
            unsettled.delete(convertCase(settings, pair.file.path));
        } else if (pair.doc && getFilePairState(pair) === "db-only-deleted") {
            unsettled.delete(getEntryKey(host, pair.doc));
        }
    }
    for (const key of [...unsettled]) {
        // Without a last-seen record the entry is restored, and can never be recorded as a deletion.
        if (!hasFileMTime(fileStatus, key)) {
            unsettled.delete(key);
        }
    }
    return unsettled;
}

/**
 * What a scan does with its pairs once an answer has been applied to them.
 */
type AppliedOfflineDeletionAnswer = {
    /** The handling of each pair which pair processing still treats as an offline local deletion. */
    readonly offlineDeletions: Map<FilePair, OfflineDeletionHandling>;
    /**
     * Whether the store holds what has to outlive this scan: every entry which a person's answer leaves listed,
     * and for a restoration the map without the records. Nothing has to outlive an answer which nobody gave.
     */
    readonly recorded: boolean;
};

/**
 * Apply the host's answer to pairs which were collected after it.
 * @param pairs - Pairs collected once the confirmation had settled.
 * @param answer - The decision, the candidates which the question named, and the candidates left for later.
 * @param attempt - The scan's last-seen state and the database admission for the writes which precede pair
 * processing: the map before a restoration, and the list of candidates left for later.
 * @returns The handling of each pair which pair processing still treats as an offline local deletion, and whether
 * the store holds what has to outlive this scan.
 * @remarks The decision applies only to a candidate which the question named at its present revision. Any other
 * candidate changed or appeared while the host was being asked, and is kept for a later scan. A pair which is no
 * longer a candidate, such as one whose file returned to storage, receives no handling, so pair processing treats
 * it as an ordinary pair. A restoration forgets the records instead of returning a handling, so its candidates
 * reach pair processing as ordinary database-only pairs.
 *
 * The list of candidates left for later follows the answer. A person's `later` adds every candidate of these
 * pairs. A deletion or a restoration removes the candidates to which it was applied. Either also removes the listed
 * entries which are settled, as {@link selectUnsettledDeferrals} decides, and keeps the others. An answer which
 * nobody gave, and a restoration which could not be recorded, leave the list as it is. When the records of a
 * restoration or the list could not be written, the result says so, and the caller keeps the answer in force for
 * the next scan.
 * @throws A scan interruption while a restoration or the list is being recorded.
 */
async function applyOfflineDeletionAnswer(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: readonly FilePair[],
    { decision, limit, askedRevisions, deferred }: OfflineDeletionAnswer,
    attempt: Pick<ScanAttemptContext, "fileStatus" | "runOnDatabase">,
    options: FullScanOptions,
    log: LogFunction
): Promise<AppliedOfflineDeletionAnswer> {
    const candidates = collectOfflineLocalDeletions(host, pairs, attempt.fileStatus, options);
    const isAsked = (pair: FilePair) => {
        const revision = pair.doc!._rev;
        // An entry which carries no revision cannot be shown to be the one which the question named.
        return revision !== undefined && askedRevisions.get(getEntryKey(host, pair.doc!)) === revision;
    };
    const confirmed = candidates.filter(isAsked);
    const unasked = candidates.filter((pair) => !isAsked(pair));
    // A storage file under a key which the question named has returned, whatever became of its entry.
    const settings = host.services.setting.currentSettings();
    const returned = pairs.filter((pair) => pair.file && askedRevisions.has(convertCase(settings, pair.file.path)));
    for (const pair of returned) {
        log(`No longer an offline deletion; the file is in storage again: ${pair.file!.path}`, LOG_LEVEL_VERBOSE);
    }
    if (returned.length > 0) {
        log(
            `${returned.length} files returned to storage while their deletion was being confirmed; they are compared as ordinary pairs.`,
            LOG_LEVEL_INFO
        );
    }
    if (unasked.length > 0) {
        log(
            `${unasked.length} offline deletions changed or appeared since the question was asked; they are kept for a later scan.`,
            LOG_LEVEL_INFO
        );
    }

    // A person who answers was asked about every entry which the question named. Whatever the answer does not
    // settle stays listed, including an entry which changed, or stopped being a candidate, while the person
    // was answering.
    const named = new Set([...deferred, ...askedRevisions.keys()]);
    if (decision === undefined || decision === OfflineDeletionDecisions.LATER) {
        // The notice gives the number which the question named. A scan which applies the answer later can find
        // that every file has returned, and then it keeps nothing and raises no notice.
        if (candidates.length > 0) {
            log(describeKeptOfflineDeletions(askedRevisions.size, limit), LOG_LEVEL_NOTICE);
        } else {
            log("No file is an offline deletion at present, so this scan keeps none.", LOG_LEVEL_INFO);
        }
        let recorded = true;
        if (decision === OfflineDeletionDecisions.LATER) {
            // Only a person's decision is remembered. It covers every file which is missing now, beside the listed
            // entries which these pairs do not settle.
            const listed = selectUnsettledDeferrals(host, pairs, named, attempt.fileStatus);
            for (const key of getEntryKeys(host, candidates)) {
                listed.add(key);
            }
            recorded = await storeDeferredDeletions(attempt, deferred, listed, log);
        }
        return { offlineDeletions: keepOfflineDeletionsForLater(host, candidates, log), recorded };
    }
    if (
        decision === OfflineDeletionDecisions.RESTORE &&
        confirmed.length > 0 &&
        !(await forgetRestoredCandidates(host, confirmed, attempt, log))
    ) {
        log(
            `The answer to restore ${confirmed.length} files missing from storage could not be recorded; they are kept for a later scan.`,
            LOG_LEVEL_NOTICE
        );
        return { offlineDeletions: keepOfflineDeletionsForLater(host, candidates, log), recorded: false };
    }
    log(
        `${describeAnsweredOfflineDeletions(askedRevisions.size, limit)}: ${decision} ${confirmed.length} files`,
        LOG_LEVEL_INFO
    );
    // The answer settles the candidates which it named. The other listed entries stay until they are settled.
    const stillDeferred = selectUnsettledDeferrals(host, pairs, named, attempt.fileStatus);
    for (const key of getEntryKeys(host, confirmed)) {
        stillDeferred.delete(key);
    }
    // The list can gain entries here: the ones which the question named and the answer did not reach.
    const recorded = await storeDeferredDeletions(attempt, deferred, stillDeferred, log);
    const handling = keepOfflineDeletionsForLater(host, unasked, log);
    if (decision === OfflineDeletionDecisions.DELETE) {
        for (const pair of confirmed) {
            handling.set(pair, OfflineDeletionDecisions.DELETE);
        }
    }
    // Without their records the candidates of a restoration are ordinary database-only pairs, which the action
    // matrix restores.
    return { offlineDeletions: handling, recorded };
}

/**
 * A person's answer about offline local deletions, kept for one key-value store.
 * @remarks When recovery replaces the database connection, the scan discards its attempt and collects afresh, and
 * another scan call can run before the attempt is repeated. The person has already answered, so the answer is kept
 * for the store: an attempt for which it is in force applies it, instead of counting the candidates or asking
 * again. A host which answers by itself has decided nothing, so nothing is kept and the next attempt asks again.
 */
type OfflineDeletionAnswerInForce = {
    /** The answer, and what the question named. */
    readonly answer: Omit<OfflineDeletionAnswer, "deferred">;
    /** The number of the scan call which had been requested last when the person answered. */
    readonly lastRequested: number;
    /**
     * Whether an attempt has applied the answer to its pairs, and the store holds what has to outlive that scan.
     * An answer which could not be recorded counts as not applied, so the next scan applies it again.
     */
    applied: boolean;
};

/**
 * What one scan call keeps about the question of offline local deletions.
 */
export type CarriedOfflineDeletionAnswer = {
    /** The number of this scan call. Scan calls are numbered in the order in which they are requested. */
    readonly requested: number;
    /** The answer which a person gave this scan call. */
    given?: OfflineDeletionAnswerInForce;
};

/** The number of the scan call which was requested last. */
let lastRequestedScanCall = 0;

/**
 * The answer which a person gave last for each last-seen state. The state belongs to one key-value store, as the
 * scan lock does, so one attempt at a time reads or replaces its entry.
 */
const lastAnswers = new WeakMap<object, OfflineDeletionAnswerInForce>();

/**
 * Find the answer which is in force for an attempt of a scan call.
 * @returns The answer, or `undefined` when the scan has to count its candidates.
 * @remarks An answer covers every scan call which had been requested when the person gave it: the repeated
 * attempts of the call which asked, and the calls which were waiting behind it. A scan call which is requested
 * afterwards counts and asks afresh. Until an attempt has applied and recorded the answer, however, it covers any
 * scan call, so that no scan decides by number about files which a person has answered about. An answer which no
 * attempt of its own call could apply, or which could not be recorded, is therefore applied by the next scan.
 */
function getOfflineDeletionAnswerInForce(
    state: object,
    carried: CarriedOfflineDeletionAnswer
): OfflineDeletionAnswerInForce | undefined {
    const last = lastAnswers.get(state);
    return last && (!last.applied || carried.requested <= last.lastRequested) ? last : undefined;
}

/**
 * Run a scan which can ask a person about offline local deletions.
 * @param scan - One attempt, which receives what this scan call keeps about the question.
 * @returns The result of the scan.
 * @remarks `runOfflineScan` repeats an attempt once after a connection replacement. A replacement before the
 * question and another while the dialogue is open use that up after the person has answered. The scan may then
 * repeat its attempt once more, for the same database selection, so that the answer is applied without asking again.
 */
export async function runOfflineScanWithAnswer(
    host: NecessaryServices<"database" | "keyValueDB", never>,
    log: LogFunction,
    scan: (attempt: ScanAttemptContext, carried: CarriedOfflineDeletionAnswer) => Promise<VaultScanResult>
): Promise<VaultScanResult> {
    const carried: CarriedOfflineDeletionAnswer = { requested: ++lastRequestedScanCall };
    // A person has answered this scan call, and no attempt has applied and recorded the answer yet.
    const isAnswerWaiting = () => carried.given !== undefined && !carried.given.applied;
    return await runOfflineScan(host, log, (attempt) => scan(attempt, carried), isAnswerWaiting);
}

/**
 * The pairs which a scan processes, and the handling of their offline local deletions.
 */
type OfflineDeletionPlan = {
    /** The counted pairs, or the pairs collected again once the host had been asked. */
    readonly pairs: FilePair[];
    /** The handling of each pair which pair processing still treats as an offline local deletion. */
    readonly offlineDeletions: Map<FilePair, OfflineDeletionHandling>;
};

/**
 * Count offline local deletions before any pair is processed and decide how to handle them.
 * @param pairs - Every pair which the scan collected.
 * @param collectAgain - Collect the pairs afresh from storage and the database.
 * @param attempt - The scan's last-seen state and the database admission for the writes which precede pair
 * processing.
 * @returns The pairs which the scan processes, and the handling of their offline local deletions.
 * @remarks Up to the limit, the deletions are recorded without asking, unless a person chose to decide later about
 * one of them: the scan then asks whatever their number. Above the limit, the host decides too, and a host which
 * supplies no confirmation keeps every candidate. Candidates kept for later retain their last-seen records, so the
 * next scan decides again. Only a person's `later` is remembered; it is kept in the key-value store until an answer
 * is applied to the candidate, its file is in storage again, the database records its deletion, or its entry has no
 * last-seen record any more. A scan in another mode than newer-wins has no such candidates, and neither reads nor
 * changes what is remembered.
 *
 * The host can take any time to answer, and storage and the database can change meanwhile. Once the confirmation
 * has been called, whether it answers or fails, the counted pairs are therefore discarded and the pairs are
 * collected again. The limit and the question belong to the first collection; the second one is not counted again.
 *
 * While a person's answer is in force for the attempt, the scan applies it to its pairs and neither counts nor asks.
 * A scan which cannot read the list of candidates left for later keeps every candidate, asks nothing, and writes
 * nothing.
 * @throws A failure of the repeated collection, which ends the scan before any answer is applied, or a scan
 * interruption while a restoration or the list of candidates left for later is being read or recorded.
 */
async function decideOfflineDeletions(
    host: NecessaryServices<"setting" | "path", never>,
    pairs: FilePair[],
    collectAgain: () => Promise<FilePair[]>,
    attempt: Pick<ScanAttemptContext, "fileStatus" | "runOnDatabase">,
    options: FullScanOptions,
    log: LogFunction,
    carried: CarriedOfflineDeletionAnswer
): Promise<OfflineDeletionPlan> {
    if (options.mode !== FullScanModes.NEWER_WINS) {
        // No other mode treats a missing file as an offline deletion. Such a scan has nothing to decide, and it
        // cannot tell whether the candidates which were left for later are still missing.
        return { pairs, offlineDeletions: new Map() };
    }
    const deferred = await loadDeferredDeletions(attempt, log);
    if (deferred === undefined) {
        // Without the list this scan cannot tell whether a person was asked about a candidate, and it could not
        // write the list without losing entries. It keeps every candidate, asks nothing, and writes nothing. It
        // does not apply an answer in force either, so an answer which is not recorded yet waits for the next scan.
        const candidates = collectOfflineLocalDeletions(host, pairs, attempt.fileStatus, options);
        if (candidates.length > 0) {
            log(
                `${candidates.length} files missing from storage are kept for a later scan, because the list of files which were left for later could not be read.`,
                LOG_LEVEL_NOTICE
            );
        }
        return { pairs, offlineDeletions: keepOfflineDeletionsForLater(host, candidates, log) };
    }
    const state = attempt.fileStatus.state;
    const inForce = getOfflineDeletionAnswerInForce(state, carried);
    if (inForce) {
        // A person has answered already: an earlier attempt of this scan call, a scan call behind which this one
        // was waiting, or a scan call which could not apply its answer. These pairs were collected after that
        // answer, under the same scan lock, so it applies to them as it stands and nobody is asked again.
        // The repetition of the call which asked follows the answer at once. Any other scan applies it without a
        // question which a person could see, possibly much later, so that scan says so in a notice, unless no file
        // is missing and the answer leaves it nothing to do.
        const missing = collectOfflineLocalDeletions(host, pairs, attempt.fileStatus, options).length;
        log(
            `A person's answer about offline deletions is in force; it is applied without asking again: ${inForce.answer.decision}.`,
            carried.given === inForce || missing === 0 ? LOG_LEVEL_INFO : LOG_LEVEL_NOTICE
        );
        const answer = { ...inForce.answer, deferred };
        // Each application decides anew. A repetition can find an entry which the answer does not reach, because
        // its revision changed since the earlier attempt. If the list cannot take that entry up, or the attempt is
        // interrupted while it writes the list, the answer has to stay in force, although the earlier attempt had
        // recorded all that it knew.
        inForce.applied = false;
        const applied = await applyOfflineDeletionAnswer(host, pairs, answer, attempt, options, log);
        inForce.applied = applied.recorded;
        return { pairs, offlineDeletions: applied.offlineDeletions };
    }
    const counted = collectOfflineLocalDeletions(host, pairs, attempt.fileStatus, options);
    const limit = getOfflineDeletionLimit(countLiveFilePairs(pairs));
    if (counted.length <= limit && !counted.some((pair) => deferred.has(getEntryKey(host, pair.doc!)))) {
        // Nothing which the list names is a candidate now. An entry stays listed until it is settled.
        await storeDeferredDeletions(
            attempt,
            deferred,
            selectUnsettledDeferrals(host, pairs, deferred, attempt.fileStatus),
            log
        );
        return { pairs, offlineDeletions: new Map(counted.map((pair) => [pair, OfflineDeletionDecisions.DELETE])) };
    }
    const confirm = options.confirmOfflineDeletions;
    if (!confirm) {
        log(describeKeptOfflineDeletions(counted.length, limit), LOG_LEVEL_NOTICE);
        return { pairs, offlineDeletions: keepOfflineDeletionsForLater(host, counted, log) };
    }
    const askedRevisions = new Map(counted.map((pair) => [getEntryKey(host, pair.doc!), pair.doc!._rev]));
    const paths = counted.map((pair) => getPathFromEntry(host, pair.doc!));
    const decision = await askOfflineDeletions(confirm, paths, limit, log);
    const answer = { decision, limit, askedRevisions };
    // Only a person's answer is kept. It is in force from now on, whatever becomes of this attempt.
    const given: OfflineDeletionAnswerInForce | undefined =
        decision === undefined ? undefined : { answer, lastRequested: lastRequestedScanCall, applied: false };
    if (given) {
        lastAnswers.set(state, given);
        carried.given = given;
    }
    // Nothing which was collected before the question is processed.
    const current = await collectAgain();
    const applied = await applyOfflineDeletionAnswer(host, current, { ...answer, deferred }, attempt, options, log);
    if (given) {
        // An answer which could not be recorded stays in force for any scan, so the next one applies it again
        // instead of deciding by number.
        given.applied = applied.recorded;
    }
    return { pairs: current, offlineDeletions: applied.offlineDeletions };
}

/**
 * Finish interrupted cleanup before reconciling the remaining collected pairs.
 * @param options - File reconciliation policy and handling of partial failures.
 * @returns The aggregate result and a deferred report, which the caller emits after confirming readiness.
 * @remarks The attempt's last-seen state is shared with its scan lock. Both phases finish before the final write.
 * A confirmed restoration of offline deletions also writes the map before either phase starts, and a change to
 * the candidates which a person left for later is written then too. Offline deletions are decided before deletion
 * recovery is planned, because asking the host replaces the collected pairs and both phases identify their work
 * by pair.
 * @throws A scan interruption if the selection or physical connection can no longer admit work.
 */
export async function synchroniseFilePairs(
    host: NecessaryServices<"setting" | "vault" | "path" | "database", "storageAccess" | "fileHandler">,
    log: LogFunction,
    options: FullScanOptions,
    { fileStatus, runOnDatabase, runFile }: ScanAttemptContext,
    carried: CarriedOfflineDeletionAnswer
): Promise<{ result: VaultScanResult; report: () => void }> {
    const settings = host.services.setting.currentSettings();
    const showingNotice = options.showingNotice ?? false;
    await runOnDatabase(() => loadFileStatus(fileStatus));
    const collect = () => collectScanPairs(host, settings, log, showingNotice, runOnDatabase);
    const { pairs, offlineDeletions } = await decideOfflineDeletions(
        host,
        await collect(),
        collect,
        { fileStatus, runOnDatabase },
        options,
        log,
        carried
    );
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
    const iteration: ScanIterationContext = {
        runFile,
        progress,
        log,
        processPair(pair, scan) {
            const cleanupOnly = cleanup.has(pair);
            if (cleanupOnly || recoveries.has(pair)) {
                return processDeletionRecoveryPair(recovery, pair, cleanupOnly, scan);
            }
            // A deletion which appears after the decision is never recorded without confirmation.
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
