/**
 * Own each attempt's dependency waits, handler invocation, and terminal settlement.
 * Ordered predecessors need only settle; related prerequisites must succeed before processing starts.
 */
import type { FileEventItem, FilePath } from "@lib/common/types";
import {
    AFTER_FILE_EVENT_ACKNOWLEDGED,
    createReconcileEvent,
    type FileEventRequest,
} from "@lib/common/models/fileaccess.definition";
import type { FileProcessingService } from "@lib/services/base/FileProcessingService";
import { withLock } from "octagonal-wheels/concurrency/lock";
import { withSemaphore, type SemaphoreObject } from "octagonal-wheels/concurrency/semaphore";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import {
    canRetryFileEvent,
    assertFileEventAdmission,
    assertSuccessfulFileEvents,
    type FileEventAttempt,
    type OperationResult,
    type PendingFileEvent,
} from "./operations";
import {
    completeFileEventAttempt,
    pendingFileOperations,
    type SnapshotCompletion,
    type StorageEventNotifications,
    type StorageEventState,
} from "./state";

/** Host callbacks which connect attempt ownership to batching, snapshots, and file processing. */
export interface StorageEventAttemptEffects extends StorageEventNotifications {
    /** Capture attempts for dependencies at an optional failure cutoff. */
    capture(operations: readonly PendingFileEvent[], retryBefore?: number): Map<PendingFileEvent, FileEventAttempt>;
    /** Release batch gates before initialisation or predecessor processing can admit a successor. */
    release(operations: readonly PendingFileEvent[]): void;
    /** Wait for captured attempts and return their terminal outcomes. */
    wait(attempts: Map<PendingFileEvent, FileEventAttempt>): Promise<OperationResult[]>;
    /** Initialise dependency links and report whether this operation still owns processing. */
    initialise(operation: PendingFileEvent): Promise<boolean>;
    /** Persist current intent before handler execution. */
    takeSnapshot(): Promise<void>;
    /** Persist the completion acknowledgement for this exact snapshot entry and attempt. */
    completeSnapshot(completion: SnapshotCompletion): Promise<void>;
    /** Obtain the host semaphore which limits concurrent file handling. */
    semaphore(): SemaphoreObject;
    /** Submit an event to the host file-processing queue. */
    requestProcessQueue(event: FileEventItem): Promise<void>;
    /** Cancel any batch wait owned by the event after its attempt fails. */
    cancelWaiting(event: FileEventItem): void;
    /** Settle an operation attempt as failed. */
    fail(operation: PendingFileEvent, error: unknown, attempt: FileEventAttempt): void;
}

/**
 * Capture the ordering boundary and initialise the operation's batch and related dependencies.
 * @param state - The manager state containing retained operations before any barrier.
 * @param operation - The durable operation whose attempt is being prepared.
 * @param attempt - The attempt which will own the captured predecessor and prerequisite attempts.
 * @param effects - Host callbacks for capture, release, and batch initialisation.
 * @returns The batch-gate promise indicating whether this operation may proceed.
 * @remarks Ordered predecessors are captured before initialisation and released before it runs, preventing the
 * ordered predecessor from coalescing into this operation and creating a dependency cycle. Initialisation establishes related prerequisites;
 * those are captured afterwards using the attempt's retry cutoff or the operation's admission boundary.
 * This function prepares captures but does not wait for either dependency set to settle.
 */
function prepareAttempt(
    state: StorageEventState,
    operation: PendingFileEvent,
    attempt: FileEventAttempt,
    effects: StorageEventAttemptEffects
): Promise<boolean> {
    attempt.orderedPredecessors ??=
        operation.barrierBefore === undefined
            ? new Map()
            : effects.capture(pendingFileOperations(state, operation.barrierBefore));
    // Release before initialisation so a batch cannot coalesce into its own successor.
    effects.release([...attempt.orderedPredecessors.keys()]);
    const gate = operation.initialised ? Promise.resolve(true) : effects.initialise(operation);
    attempt.prerequisites ??= effects.capture(
        [...operation.prerequisites],
        canRetryFileEvent(operation.event) ? (attempt.retryBefore ?? operation.failureBoundary) : -1
    );
    return gate;
}

/**
 * Wait for captured dependencies and invoke the host processor when the batch gate permits it.
 * @param state - The manager state used to associate a transient reconciliation event with its durable operation.
 * @param operation - The durable operation being attempted.
 * @param completion - The current attempt and its eventual snapshot acknowledgement.
 * @param canProceed - Whether initialisation granted this operation the batch gate.
 * @param effects - Host callbacks for dependency waits, semaphore access, and processing.
 * @returns A promise which settles after dependency handling and the host processing request complete.
 * @remarks Ordered predecessors require settlement only; related prerequisites require success. A cancelled gate
 * instead waits for its coalesced successor to succeed. Processing errors and dependency failures propagate to the
 * attempt owner; this function does not persist completion.
 */
async function executeAttempt(
    state: StorageEventState,
    operation: PendingFileEvent,
    completion: SnapshotCompletion,
    canProceed: boolean,
    effects: StorageEventAttemptEffects
): Promise<void> {
    const { attempt } = completion;
    if (!canProceed) {
        if (!attempt.successor)
            throw new Error(`Storage operation cancelled without a successor: ${operation.event.args.file.path}`);
        assertSuccessfulFileEvents([await attempt.successor.completion.promise]);
        return;
    }
    // Ordering waits for settlement; related dependencies additionally require success.
    await effects.wait(attempt.orderedPredecessors!);
    assertSuccessfulFileEvents(await effects.wait(attempt.prerequisites!));
    await withSemaphore(effects.semaphore(), async () => {
        assertFileEventAdmission(attempt);
        let event: FileEventRequest = attempt.reconcile ? createReconcileEvent(operation.event) : operation.event;
        if (event.type === "RENAME") {
            // Keep the handler's cleanup on this attempt, never on the serialised intent.
            event = {
                ...event,
                [AFTER_FILE_EVENT_ACKNOWLEDGED]: (cleanup) => {
                    completion.cleanup = cleanup;
                },
            };
        }
        state.operations.set(event, operation);
        await effects.requestProcessQueue(event);
    });
}

/**
 * Run one attempt or join an attempt already in progress.
 * @param state - The manager state owning the operation, current attempt, and snapshot entry.
 * @param operation - The durable operation whose handler is being run.
 * @param attempt - The specific attempt to start or observe.
 * @param effects - Host callbacks for snapshots, dependencies, processing, failure, and status.
 * @returns A promise which resolves after the attempt's completion-snapshot step and success settlement, or after
 * a joined attempt settles successfully; rejects with the attempt failure otherwise.
 * @remarks An ordered entry awaiting commit is observed through its current attempt. Dispatch starts that attempt
 * after commit. For legacy entries, the new attempt starts before the initial intent snapshot. On failure, its batch wait
 * is cancelled, the attempt is failed, and the error is rethrown. Status is refreshed in either case.
 */
export async function processStorageEventAttempt(
    state: StorageEventState,
    operation: PendingFileEvent,
    attempt: FileEventAttempt,
    effects: StorageEventAttemptEffects
): Promise<void> {
    const entry = state.pendingSnapshot.get(operation.event)!;
    if (attempt.started || attempt.result || (state.ordered && !entry.savedBuffer)) {
        assertSuccessfulFileEvents([await attempt.completion.promise]);
        return;
    }
    attempt.started = true;
    try {
        const gate = prepareAttempt(state, operation, attempt, effects);
        if (!state.ordered) await effects.takeSnapshot();
        assertFileEventAdmission(attempt);
        const canProceed = await gate;
        assertFileEventAdmission(attempt);
        const completion: SnapshotCompletion = { entry, attempt };
        await executeAttempt(state, operation, completion, canProceed, effects);
        assertFileEventAdmission(attempt);
        await effects.completeSnapshot(completion);
        completeFileEventAttempt(state, operation, attempt);
    } catch (error) {
        effects.cancelWaiting(operation.event);
        effects.fail(operation, error, attempt);
        throw error;
    } finally {
        effects.updateStatus();
    }
}

/** Live host service lookups used by the final file-event handler. */
export interface StorageEventHandlerEffects {
    /** Resolve the current file-processing service when the event is handled. */
    processing(): FileProcessingService;
    /** Resolve the operation associated with the original or transient reconciliation event. */
    operation(event: FileEventItem): PendingFileEvent | undefined;
    /** Refresh host status after handler completion. */
    updateStatus(): void;
}

/**
 * Return the shared flush signal for an optional handler, creating it on first use.
 * @param operation - The durable operation associated with the handler, when one is available.
 * @returns The operation's flush-signal promise, or undefined when no operation is associated.
 * @remarks The promise is stored on the operation and reused by later callers. If flush was already requested,
 * the newly created or existing signal is resolved before it is returned.
 */
function flushSignal(operation?: PendingFileEvent): Promise<void> | undefined {
    if (!operation) return undefined;
    operation.flushSignal ??= promiseWithResolvers<void>();
    if (operation.flushRequested) operation.flushSignal.resolve();
    return operation.flushSignal.promise;
}

/**
 * Invoke the configured optional-event route for an internal file event.
 * @param event - The file event whose path is passed to the optional provider.
 * @param effects - Live service lookup and durable-operation lookup supplied by the host.
 * @returns A promise which resolves when the selected provider route resolves.
 * @remarks The result-aware handler receives a flush signal and its veto rejects the operation. When it is absent
 * or reports no handlers, the legacy notification handler is awaited instead; retry policy remains provider-owned.
 */
async function processOptionalEvent(event: FileEventItem, effects: StorageEventHandlerEffects): Promise<void> {
    const path = event.args.file.path as FilePath;
    const handler = effects.processing().processOptionalFileEventWithResult;
    if (handler && handler.hasHandlers !== false) {
        const outcome = await handler(path, { whenFlushRequested: flushSignal(effects.operation(event)) });
        if (outcome.kind === "veto") throw new Error(`Optional storage operation declined: ${path} (${outcome.value})`);
    } else {
        // Legacy providers report notification handling rather than persistence.
        await effects.processing().processOptionalFileEvent(path);
    }
}

/**
 * Serialise one file-event handler by path and select ordinary or optional-provider processing.
 * @param event - The file event passed to the host handler.
 * @param effects - Live host processing, operation, and status lookups.
 * @returns A promise which resolves after the keyed lock is released and status is updated on success.
 * @remarks A cancelled event, optional-provider veto, or false ordinary-handler result rejects. The keyed lock is
 * released by withLock on either outcome; this function does not own snapshot persistence or attempt settlement.
 */
export async function handleStorageFileEvent(event: FileEventItem, effects: StorageEventHandlerEffects): Promise<void> {
    const file = event.args.file;
    await withLock(`handleFile:${file.path}`, async () => {
        if (event.cancelled) throw new Error(`Storage operation has no confirmed result: ${file.path}`);
        if (event.type === "INTERNAL" || file.isInternal) await processOptionalEvent(event, effects);
        else if (!(await effects.processing().processFileEvent(event)))
            throw new Error(`Storage operation failed: ${file.path}`);
    });
    effects.updateStatus();
}
