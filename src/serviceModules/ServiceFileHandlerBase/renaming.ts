import { withFileEventPaths } from "./locking";
import { haveMatchingRevisionPaths } from "@lib/conflicts/filenameCaseConflict";
import { isDeletedEntry } from "@lib/common/utils.doc";
import { requiresFileEventReconciliation, type FileEventRequest } from "@lib/common/models/fileaccess.definition";
import { getPathNormalizationVersion } from "@lib/common/pathNormalization";
import { storeFileToDBFromRevision } from "./saving";
import { readProvenanceSnapshot } from "./provenance";
import { deleteFileFromDBIfPresent, planStorageDeletion } from "./deletion";

import { LOG_LEVEL_NOTICE, LOG_LEVEL_VERBOSE } from "octagonal-wheels/common/logger";

import type { FilePath, FilePathWithPrefix, UXFileInfo, UXFileInfoStub } from "@lib/common/types";

import { getStoragePathFromUXFileInfo } from "@lib/common/typeUtils";

import type { FileHandlerContext } from "./context";

/**
 * Record a rename under both source and destination document locks.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The destination file observation, optionally already containing its body.
 * @param oldPath - The rename source path whose branch must be preserved or deleted safely.
 * @returns True after target/source handling or conservative source preservation; false on target collision or refused work.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
export async function renameFileInDB(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | UXFileInfo,
    oldPath: FilePath | FilePathWithPrefix
): Promise<boolean> {
    const newPath = getStoragePathFromUXFileInfo(info);
    return await withFileEventPaths(ctx, [oldPath as FilePathWithPrefix, newPath], (sameDocument) =>
        renameFileInDBCore(ctx, info, oldPath, sameDocument)
    );
}

/**
 * Save a rename target before applying its guarded source deletion.
 *
 * @param ctx - The captured services, per-instance state, and dynamic host seams.
 * @param info - The destination file observation, optionally already containing its body.
 * @param oldPath - The rename source path whose branch must be preserved or deleted safely.
 * @param sameDocument - Whether both paths share the document lock held by the caller.
 * @param event - The manager request, when present, identifies recovery and owns acknowledgement of the move.
 * @returns True after target/source handling or conservative source preservation; false on target collision or refused work.
 * @remarks Core operations require source and destination document locks as applicable. Unknown conflict ancestry is preserved for review rather than guessed.
 */
export async function renameFileInDBCore(
    ctx: FileHandlerContext,
    info: UXFileInfoStub | UXFileInfo,
    oldPath: FilePath | FilePathWithPrefix,
    sameDocument: boolean,
    event?: FileEventRequest
): Promise<boolean> {
    const retryIfStorageChanges = requiresFileEventReconciliation(event);
    const newPath = getStoragePathFromUXFileInfo(info);
    const db = ctx.host.db();
    const newEntry = await db.readEntryMeta(newPath, undefined, true);
    const liveTarget = newEntry && !isDeletedEntry(newEntry);
    if (sameDocument) {
        // Metadata lookups project the requested spelling. Only the recorded revision can confirm a rename.
        if (liveTarget && newEntry._rev) {
            const stored = await db.readRevisionPath(newEntry._id, newEntry._rev);
            if (haveMatchingRevisionPaths(newPath, stored, getPathNormalizationVersion(ctx.setting.currentSettings()))) {
                return await storeFileToDBFromRevision(ctx, info, false, false, undefined, retryIfStorageChanges);
            }
        }
        ctx.host.log(`Updating the stored path for case-only rename: ${oldPath} -> ${newPath}`, LOG_LEVEL_VERBOSE);
        return await storeFileToDBFromRevision(
            ctx,
            info,
            true,
            false,
            oldPath as FilePathWithPrefix,
            retryIfStorageChanges
        );
    }

    if (liveTarget) {
        if (retryIfStorageChanges) {
            const recorded = await readProvenanceSnapshot(ctx, oldPath, true);
            const plan = await planStorageDeletion(ctx, oldPath, recorded?.revision);
            if (plan.action === "recorded") {
                if (!(await storeFileToDBFromRevision(ctx, info, false, false, undefined, true))) return false;
                return await deleteFileFromDBIfPresent(ctx, oldPath, event);
            }
        }
        ctx.host.log(
            `Refusing to overwrite the existing database entry while renaming ${oldPath} to ${newPath}`,
            LOG_LEVEL_NOTICE
        );
        return false;
    }
    if (!(await storeFileToDBFromRevision(ctx, info, true, false, undefined, retryIfStorageChanges))) {
        ctx.host.log(`Failed to store rename target; preserving source in the database: ${oldPath}`, LOG_LEVEL_NOTICE);
        return false;
    }
    return await deleteFileFromDBIfPresent(ctx, oldPath, event);
}
