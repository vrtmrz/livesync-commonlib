// `$` prefix is no longer meaningful, will be removed in the future.
export interface Rebuilder {
    $performRebuildDB(
        method: "localOnly" | "remoteOnly" | "rebuildBothByThisDevice" | "localOnlyWithChunks"
    ): Promise<void>;
    $rebuildRemote(): Promise<void>;
    $rebuildEverything(): Promise<void>;
    $fetchLocal(makeLocalChunkBeforeSync?: boolean, preventMakeLocalFilesBeforeSync?: boolean): Promise<void>;
    $fetchLocalDBFast(autoResume: boolean): Promise<void>;

    /**
     * Writes the Rebuild flag, suspends the current runtime, optionally prepares
     * persisted state, and requests a restart, in that order.
     *
     * The preparation callback runs only after the flag exists. If it fails,
     * the flag is removed, the current runtime is resumed, and the error is
     * rethrown. A false result means that the flag could not be written and no
     * restart was requested.
     */
    scheduleRebuild(prepareBeforeRestart?: () => Promise<void>): Promise<boolean>;
    /** See {@link scheduleRebuild}; this variant writes the Fetch flag. */
    scheduleFetch(prepareBeforeRestart?: () => Promise<void>): Promise<boolean>;
    /**
     * Complete the final reflection scan and checks owned by a fetch, then establish application readiness.
     *
     * @returns `true` when every required completion phase succeeded; otherwise, `false`.
     */
    finishRebuild(): Promise<boolean>;
    /**
     * Discard a stale initial-fetch checkpoint. Fetch checkpoints belong to the
     * recorded Fetch target, so accepting another database invalidates them.
     */
    clearFastFetchCheckpoint(): Promise<void>;
}
