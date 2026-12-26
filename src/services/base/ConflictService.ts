import { EVENT_CONFLICT_DETECTED, EVENT_CONFLICT_RESOLVED } from "@lib/events/coreEvents";
import type { FilePathWithPrefix, MISSING_OR_ERROR, AUTO_MERGED } from "@lib/common/types";
import { handlers } from "@lib/services/lib/HandlerUtils";
import type { IConflictService } from "@lib/services/base/IService";
import { ServiceBase } from "@lib/services/base/ServiceBase";
import type { ServiceContext } from "@lib/services/base/ServiceBase";
import { reactiveSource } from "octagonal-wheels/dataobject/reactive";

/**
 * The ConflictService provides methods for handling file conflicts.
 */
export abstract class ConflictService<T extends ServiceContext = ServiceContext>
    extends ServiceBase<T>
    implements IConflictService
{
    /** Unknown until the first conflict or a completed scan. Counts files, not revisions or queued checks. */
    readonly unresolvedConflictCount = reactiveSource<number | undefined>(undefined);
    private readonly unresolvedPaths = new Set<FilePathWithPrefix>();
    private scanUpdates?: Map<FilePathWithPrefix, boolean>;

    /**
     * Update the count and notify listeners only when a path changes state.
     * @param path - The file whose conflict revisions were checked.
     * @param conflicted - Whether unresolved revisions remain. Omit the report if the check failed or was skipped.
     */
    readonly reportConflictStatus: IConflictService["reportConflictStatus"] = (path, conflicted) => {
        this.scanUpdates?.set(path, conflicted);
        if (this.unresolvedPaths.has(path) === conflicted) return;
        if (conflicted) this.unresolvedPaths.add(path);
        else this.unresolvedPaths.delete(path);
        this.unresolvedConflictCount.value = this.unresolvedPaths.size;
        this.context.events.emitEvent(conflicted ? EVENT_CONFLICT_DETECTED : EVENT_CONFLICT_RESOLVED, path);
    };

    /**
     * Reconcile the startup scan with newer reports received during enumeration.
     * @param paths - Conflicted file paths yielded by the existing database scan.
     * @param signal - Cancels the scan when the feature shuts down.
     * @returns The paths for the startup notice, or undefined if cancelled, superseded or reset.
     * @throws If enumeration fails, preserving reports received during the scan.
     */
    readonly scanConflictStatus: IConflictService["scanConflictStatus"] = async (paths, signal) => {
        const updates = new Map<FilePathWithPrefix, boolean>();
        this.scanUpdates = updates;
        const result = new Set<FilePathWithPrefix>();
        try {
            for await (const path of paths) {
                if (signal.aborted || this.scanUpdates !== updates) return;
                result.add(path);
            }
            if (signal.aborted || this.scanUpdates !== updates) return;
        } finally {
            if (this.scanUpdates === updates) this.scanUpdates = undefined;
        }
        for (const [path, conflicted] of updates) {
            if (conflicted) result.add(path);
            else result.delete(path);
        }
        for (const path of this.unresolvedPaths) {
            if (!result.has(path)) this.reportConflictStatus(path, false);
        }
        for (const path of result) this.reportConflictStatus(path, true);
        if (this.unresolvedConflictCount.value === undefined) this.unresolvedConflictCount.value = 0;
        return result;
    };

    /** A replacement database has no known conflicts yet. Reopening the same database preserves them. */
    resetConflictStatus(): void {
        this.scanUpdates = undefined;
        this.unresolvedPaths.clear();
        this.unresolvedConflictCount.value = undefined;
    }

    /**
     * Get an optional conflict check method for a given file (virtual) path.
     */
    readonly getOptionalConflictCheckMethod = handlers<IConflictService>().firstResult(
        "getOptionalConflictCheckMethod"
    );
    /**
     * Queue a check for conflicts if the file is currently open in the editor.
     * @param path The file (virtual) path to check for conflicts.
     */
    abstract queueCheckForIfOpen(path: FilePathWithPrefix): Promise<void>;

    /**
     * Queue a check for conflicts for a given file (virtual) path.
     * @param path The file (virtual) path to check for conflicts.
     */
    abstract queueCheckFor(path: FilePathWithPrefix): Promise<void>;

    /**
     * Ensure all queued file conflict checks are processed.
     */
    abstract ensureAllProcessed(): Promise<boolean>;

    /**
     * Resolve a conflict by user interaction (e.g., showing a modal dialog).
     * @param filename The file (virtual) path with conflict.
     * @param conflictCheckResult The result of the conflict check.
     * @returns A promise that resolves to true if the conflict was resolved, false if not, or undefined if no action was taken.
     */
    readonly resolveByUserInteraction = handlers<IConflictService>().firstResult("resolveByUserInteraction");

    /**
     * Resolve a conflict by deleting a specific revision.
     * @param path The file (virtual) path with conflict.
     * @param deleteRevision The revision to delete.
     * @param title The title of the conflict (for user display).
     */
    abstract resolveByDeletingRevision(
        path: FilePathWithPrefix,
        deleteRevision: string,
        title: string
    ): Promise<typeof MISSING_OR_ERROR | typeof AUTO_MERGED>;

    /**
     * Resolve a conflict as several possible strategies.
     * It may involve user interaction (means raising resolveByUserInteraction).
     * @param filename The file (virtual) path to resolve.
     */
    abstract resolve(filename: FilePathWithPrefix): Promise<void>;

    /**
     *  Resolve a conflict by choosing the newest version.
     * @param filename The file (virtual) path to resolve.
     */
    abstract resolveByNewest(filename: FilePathWithPrefix): Promise<boolean>;

    abstract resolveAllConflictedFilesByNewerOnes(): Promise<void>;
    conflictProcessQueueCount = reactiveSource(0);
}
