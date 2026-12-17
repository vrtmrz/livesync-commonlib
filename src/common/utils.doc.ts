// utilities for (CouchDB) documents
// There may be a few redundant or duplicated functions during the migration,
// but for the most part, the code in this file should be correct as things stand.

import type { DatabaseEntry, LoadedEntry, MetaEntry, NewEntry, PlainEntry } from "./models/db.type";

/**
 * Check for conflicts reported by this read. Callers that need to rule out
 * conflicts must request them with `conflicts: true`.
 */
export function hasReportedConflicts(entry: Pick<DatabaseEntry, "_conflicts">): boolean {
    return (entry._conflicts?.length ?? 0) > 0;
}

/** Check the CouchDB tombstone marker on a raw revision. */
export function isTombstoneRevision(revision: Pick<DatabaseEntry, "_deleted">): boolean {
    return !!revision._deleted;
}

/** Check a raw revision before Metadata combines the LiveSync and CouchDB deletion markers. */
export function isLogicalDeletion(revision: Pick<LoadedEntry, "_deleted" | "deleted">): boolean {
    return !!revision.deleted && !isTombstoneRevision(revision);
}

/** Check whether CouchDB marked the revision as a tombstone or LiveSync marked the file as deleted. */
export function isDeletedEntry(entry: Pick<LoadedEntry, "_deleted" | "deleted">): boolean {
    return isTombstoneRevision(entry) || entry.deleted || false;
}

/**
 * Build a new logical deletion at the time of the user's delete operation.
 * Keep the source's file identity and Chunk references. The caller chooses the
 * parent revision and whether its storage policy also requires a PouchDB tombstone.
 */
export function createDeletedEntry(entry: NewEntry | PlainEntry) {
    const copy = { ...entry, deleted: true as const, mtime: Date.now() };
    delete copy._deleted;
    return copy;
}

/** Preserve the explicit distinction between a bodyless deletion and a retained zero-byte file. */
export function deletionContentMarker(entry: Pick<LoadedEntry, "deleted" | "_deleted" | "hasRetainedContent">) {
    return isDeletedEntry(entry) && entry.hasRetainedContent === false ? { hasRetainedContent: false as const } : {};
}

export function isErrorOf(ex: unknown, statusCode: number): boolean {
    if (!ex || typeof ex !== "object") {
        throw new Error(`Expected an object error, but got ${typeof ex}`);
    }
    // now ex is an object, only check if it has a numeric "status" property equal to statusCode (not strictly check).
    if ("status" in ex && typeof ex.status === "number" && ex.status == statusCode) {
        return true;
    }
    return false;
}

/**
 * Checks if the error is effectively a 404 error from CouchDB or PouchDB.
 * @param ex some error object, expected to be from CouchDB or PouchDB.
 * @returns true if the error is a 404 not found error, false otherwise.
 * @throws if the input is not an object or does not have a numeric "status" property.
 */
export function isNotFoundError(ex: unknown): boolean {
    return isErrorOf(ex, 404);
}

export function isConflictError(ex: unknown): boolean {
    return isErrorOf(ex, 409);
}
export function isUnauthorizedError(ex: unknown): boolean {
    return isErrorOf(ex, 401);
}

function isEntryWithPath(entry: unknown): entry is MetaEntry {
    if (!entry || typeof entry !== "object") return false;
    return "path" in entry && typeof entry.path === "string";
}

export function tryGetFilePath(entry: unknown): string | undefined {
    if (isEntryWithPath(entry)) {
        return entry.path;
    }
    return undefined;
}
