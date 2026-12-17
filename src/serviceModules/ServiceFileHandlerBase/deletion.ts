import { isReflectionCompleted, type StorageDeletionResult } from "@lib/interfaces/FileHandler";
import type { FileReflectionProvenanceRecord } from "@lib/interfaces/FileReflectionProvenance";
import { ContentReadError } from "@lib/common/LSError.ts";
import { AFTER_FILE_EVENT_ACKNOWLEDGED, type FileEventRequest } from "@lib/common/models/fileaccess.definition";
import { withFileEventPaths, queueConflictCheckFor } from "./locking";
import { infoToStub, isFileAtExactPath } from "./storage";
import {
    deleteProvenance,
    getProvenance,
    readProvenanceSnapshot,
    sameProvenance,
} from "./provenance";
import { canRecordStorageDeletion, isCurrentFileSelected, isCurrentPathSelected } from "./selection";
import { storeFileToDBFromRevision } from "./saving";
import { applyDatabaseEntryToStorage, IncompleteFileReflectionError } from "./reflection";

import { LOG_LEVEL_INFO, LOG_LEVEL_VERBOSE } from "octagonal-wheels/common/logger";

import type {
    FileEventItem,
    FilePath,
    FilePathWithPrefix,
    UXFileInfoStub,
    UXInternalFileInfoStub,
} from "@lib/common/types";

import { getDatabasePathFromUXFileInfo, getStoragePathFromUXFileInfo } from "@lib/common/typeUtils";
import { hasReportedConflicts, isDeletedEntry } from "@lib/common/utils.doc";

import type { FileHandlerContext } from "./context";

type StorageDeletionPlan = {
    action: "absent" | "deleted" | "delete-current" | "branch" | "recorded" | "unproven";
    conflicted: boolean;
};

/** Internal distinction between an unproven deletion and one preserved for conflict review. */
type RecordedStorageDeletionResult = StorageDeletionResult | "preserved-conflict";

/**
 * Save a recreated source when its deletion may be the last notification we receive.
 *
 * @param ctx - The services and state used under the source document lock.
 * @param path - The original storage path to check again.
 * @param event - The pending operation, including the destination of a move out of selection.
 * @returns True if no save is needed or the current file was saved. False keeps the event pending for retry.
 */
export async function reconcileRecreatedFile(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    event?: FileEventItem
): Promise<boolean> {
    // A rename out of selection becomes a source-only DELETE. If that deletion
    // is refused, neither check may turn the move into a save of the source.
    if (event?.args.renameTarget !== undefined) {
        return true;
    }
    const current = await ctx.host.storage().getStub(path);
    // A case-insensitive lookup can return a different spelling. Only save an
    // exact replacement that still meets the current path and size limits.
    if (!isFileAtExactPath(current, path) || !(await isCurrentFileSelected(ctx, current))) return true;
    return await storeFileToDBFromRevision(ctx, current, false, false, undefined, true);
}

/** A DELETE lookup can resolve a different document on case-insensitive storage.
 * A RENAME event describes its destination, so recheck the source path separately.
 */
async function recheckDeletionSource(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    event?: FileEventItem
): Promise<boolean> {
    if (event?.type === "DELETE") return await canRecordStorageDeletion(ctx, event);
    return (await ctx.host.storage().getStub(path)) === null;
}

/**
 * Choose a parent for this device's deletion. A newer winner may be an edit that
 * never reached storage. Check for a completed deletion before reading the parent
 * because compaction can remove the parent between an interrupted write and replay.
 *
 * @param ctx - The services and state used under the source document lock.
 * @param path - The source path in storage.
 * @param recordedRevision - The revision last reflected in storage, if known.
 * @returns The action supported by the revision tree and whether the read reported conflicts.
 */
export async function planStorageDeletion(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    recordedRevision?: string
): Promise<StorageDeletionPlan> {
    const db = ctx.host.db();
    const current = await db.readRevisionInfo(path);
    if (!current) {
        return { action: "absent", conflicted: false };
    }
    const conflicted = hasReportedConflicts(current);
    const deleted = !conflicted && isDeletedEntry(current);
    if (!recordedRevision) {
        return { action: deleted ? "deleted" : "unproven", conflicted };
    }
    if (!conflicted && !deleted && current._rev === recordedRevision) {
        return { action: "delete-current", conflicted };
    }
    if (await db.hasDeletionFromRevision(current, recordedRevision)) {
        return { action: "recorded", conflicted };
    }
    if (deleted) {
        return { action: "deleted", conflicted };
    }
    const parent = await db.readEntryMeta(path, recordedRevision);
    return { action: parent && !isDeletedEntry(parent) ? "branch" : "unproven", conflicted };
}

/** Apply one storage deletion under the caller's document locks, including both sides of a move. */
async function recordStorageDeletion(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    origin: "event" | "scan" | "direct",
    event?: FileEventItem
): Promise<RecordedStorageDeletionResult> {
    if (!(await isCurrentPathSelected(ctx, path))) return "skipped";
    const recorded = await readProvenanceSnapshot(ctx, path, true);
    const plan = await planStorageDeletion(ctx, path, recorded?.revision);
    if (origin !== "direct" && !(await recheckDeletionSource(ctx, path, event))) {
        if (origin === "event" && !(await reconcileRecreatedFile(ctx, path, event))) return "failed";
        return "skipped";
    }
    if (plan.action === "absent") return origin === "event" ? "deleted" : "failed";
    if (plan.action === "deleted") return origin === "direct" ? "failed" : "deleted";
    if (!sameProvenance(recorded, await readProvenanceSnapshot(ctx, path, true))) return "failed";
    if (plan.action === "unproven" || !recorded) {
        ctx.host.log(`Preserved ${path} because the recorded revision could not be verified`, LOG_LEVEL_INFO);
        if (plan.conflicted) await queueConflictCheckFor(ctx, path);
        return plan.conflicted ? "preserved-conflict" : "skipped";
    }
    return await commitStorageDeletion(ctx, path, recorded, plan, event);
}

/** Write only against the recorded parent. A replay may already have its deletion. */
async function commitStorageDeletion(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    recorded: FileReflectionProvenanceRecord,
    plan: StorageDeletionPlan,
    event?: FileEventRequest
): Promise<StorageDeletionResult> {
    const db = ctx.host.db();
    switch (plan.action) {
        case "delete-current":
            if (!(await db.deleteIfCurrent(path, recorded.revision))) return "failed";
            break;
        case "branch":
            if (!(await db.storeDeletionWithBaseRevision(path, recorded.revision))) return "failed";
            break;
        case "recorded":
            break;
        default:
            return "failed";
    }
    // While the move can replay, the recorded parent distinguishes our deletion
    // beside an unseen edit from a collision with an unrelated destination.
    const afterAcknowledgement = event?.[AFTER_FILE_EVENT_ACKNOWLEDGED];
    if (afterAcknowledgement && (plan.action === "branch" || plan.action === "recorded")) {
        afterAcknowledgement(() => clearDeletionProvenance(ctx, path, recorded, "after-acknowledgement"));
    } else {
        await clearDeletionProvenance(ctx, path, recorded, "under-lock");
    }
    if (plan.conflicted || plan.action === "branch") await queueConflictCheckFor(ctx, path);
    return "deleted";
}

/** A later save or a recreated file owns its record, even if the original move has just completed. */
async function clearDeletionProvenance(
    ctx: FileHandlerContext,
    path: FilePathWithPrefix,
    recorded: FileReflectionProvenanceRecord,
    timing: "under-lock" | "after-acknowledgement"
): Promise<void> {
    const clearIfUnchanged = async () => {
        if (!sameProvenance(recorded, await readProvenanceSnapshot(ctx, path, true))) return;
        if (timing === "after-acknowledgement" && (await ctx.host.storage().getStub(path)) !== null) return;
        await deleteProvenance(ctx, path);
    };
    try {
        if (timing === "under-lock") await clearIfUnchanged();
        else await withFileEventPaths(ctx, [path], clearIfUnchanged);
    } catch (error) {
        ctx.host.log(error, LOG_LEVEL_VERBOSE);
    }
}

/** Keep a policy skip distinct from a failed scan and from a completed deletion. */
export async function deleteFileFromDBIfStorageMissing(
    ctx: FileHandlerContext,
    path: FilePath
): Promise<StorageDeletionResult> {
    return await withFileEventPaths(ctx, [path], async () => {
        const result = await recordStorageDeletion(ctx, path, "scan");
        return result === "preserved-conflict" ? "skipped" : result;
    });
}

/**
 * Record a storage deletion under the corresponding document lock.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The supplied file observation or path.
 * @returns True after deletion or conservative conflict preservation; false for absent/deleted records or a refused write.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
export async function deleteFileFromDB(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | UXInternalFileInfoStub | FilePath
): Promise<boolean> {
    if (typeof info !== "string" && info.isInternal) return false;
    const path = getStoragePathFromUXFileInfo(info);
    return await withFileEventPaths(ctx, [path], async () => {
        const result = await recordStorageDeletion(ctx, path, "direct");
        return result === "deleted" || result === "preserved-conflict";
    });
}

/** An event may finish after a policy skip. Failed inspection or persistence must remain retryable. */
export async function deleteFileFromDBIfPresent(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | UXInternalFileInfoStub | FilePath | FilePathWithPrefix,
    event?: FileEventItem
): Promise<boolean> {
    // Only the internal-file handler can delete a live document in its own namespace.
    const source = event?.type === "DELETE" ? event.args.file : info;
    if (typeof source !== "string" && source.isInternal) {
        const entry = await ctx.host.db().readEntryMeta(getDatabasePathFromUXFileInfo(source), undefined, true);
        return !entry || isDeletedEntry(entry);
    }
    return (await recordStorageDeletion(ctx, getStoragePathFromUXFileInfo(info), "event", event)) !== "failed";
}

/**
 * Delete a selected revision under its document lock.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The supplied file observation or path.
 * @param rev - The exact selected database revision.
 * @returns The database deletion result; matching provenance is cleared only after success.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
export async function deleteRevisionFromDB(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | FilePath | FilePathWithPrefix,
    rev: string
): Promise<boolean | undefined> {
    return await withFileEventPaths(ctx, [getStoragePathFromUXFileInfo(info)], () =>
        deleteRevisionFromDBCore(ctx, info, rev)
    );
}

/**
 * Delete one selected revision and clear only its matching provenance.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The supplied file observation or path.
 * @param rev - The exact selected database revision.
 * @returns The database deletion result; matching device-local provenance clearing is attempted best-effort only after deletion succeeds.
 * @remarks The caller holds the document lock. A true database result does not certify persistence of the optional provenance clear.
 */
async function deleteRevisionFromDBCore(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | FilePath | FilePathWithPrefix,
    rev: string
): Promise<boolean | undefined> {
    const path = getStoragePathFromUXFileInfo(info);
    const provenance = await getProvenance(ctx, path);
    const deleted = await ctx.host.db().delete(info, rev);
    if (deleted && provenance?.revision === rev) {
        await deleteProvenance(ctx, path);
    }
    return deleted;
}

/**
 * Run the legacy delete-and-reflect resolution under one document lock.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The supplied file observation or path.
 * @param rev - The exact selected database revision.
 * @returns False on refusal; the existing undefined result on successful legacy completion.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
export async function resolveConflictedByDeletingRevision(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | FilePath,
    rev: string
): Promise<boolean | undefined> {
    let operationReturned = false;
    try {
        return await withFileEventPaths(ctx, [getStoragePathFromUXFileInfo(info)], async () => {
            const result = await resolveConflictedByDeletingRevisionCore(ctx, info, rev);
            operationReturned = true;
            return result;
        });
    } catch (error) {
        if (
            !operationReturned &&
            (error instanceof ContentReadError || error instanceof IncompleteFileReflectionError)
        ) {
            return false;
        }
        throw error;
    }
}

/**
 * Retain captured metadata while applying the legacy resolution sequence.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The supplied file observation or path.
 * @param rev - The exact selected database revision.
 * @returns False on refusal; undefined after successful legacy completion.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
async function resolveConflictedByDeletingRevisionCore(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | FilePath,
    rev: string
): Promise<boolean | undefined> {
    const path = getStoragePathFromUXFileInfo(info);
    const file = await infoToStub(ctx, info);
    const docEntry = await ctx.host.db().fetchEntryMeta(file ?? info, rev, true);
    if (!docEntry) {
        ctx.host.log(`Failed to read the conflicted revision ${rev} of ${path}`, LOG_LEVEL_VERBOSE);
        return false;
    }
    if (!(await deleteRevisionFromDBCore(ctx, info, rev))) {
        ctx.host.log(`Failed to delete the conflicted revision ${rev} of ${path}`, LOG_LEVEL_VERBOSE);
        return false;
    }
    // This legacy operation deliberately applies the branch which it has
    // just removed. The public exact-revision operation accepts only live
    // branches, so it cannot be used after the deletion. Preserve the old
    // ordering by applying the metadata captured before deletion, then
    // discard any provenance for the now non-live revision.
    if (!isReflectionCompleted(await applyDatabaseEntryToStorage(ctx, docEntry, file, true))) {
        ctx.host.log(`Failed to apply the resolved revision ${rev} of ${path} to the storage`, LOG_LEVEL_VERBOSE);
        return false;
    }
    await deleteProvenance(ctx, path);
}
