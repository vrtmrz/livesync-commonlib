/**
 * Adapter interface for status update operations
 */
export interface IStorageEventStatusAdapter {
    /**
     * Update the status display
     */
    updateStatus(status: {
        batched: number;
        processing: number;
        totalQueued: number;
        /** Distinct paths awaiting file processing, including both sides of a rename. */
        pendingFiles: number;
    }): void;
}
