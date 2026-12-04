// utilities for (CouchDB) documents
// There may be a few redundant or duplicated functions during the migration,
// but for the most part, the code in this file should be correct as things stand.

import { EntryTypes } from "./models/db.const.ts";
import type { DatabaseEntry, LoadedEntry, MetaEntry } from "./models/db.type";

/** Return the inline text or fragments of a legacy note, including its valid empty body. */
export function readLegacyInlineData(entry: { type?: unknown; data?: unknown }): string | string[] | undefined {
    if (entry.type !== undefined && entry.type !== EntryTypes.NOTE_LEGACY) {
        return undefined;
    }
    const data = entry.data;
    if (typeof data === "string" || (Array.isArray(data) && data.every((part) => typeof part === "string"))) {
        return data;
    }
}

/** Check the CouchDB tombstone marker on a raw revision. */
export function isTombstoneRevision(revision: Pick<DatabaseEntry, "_deleted">): boolean {
    return !!revision._deleted;
}

/** Check whether CouchDB marked the revision as a tombstone or LiveSync marked the file as deleted. */
export function isDeletedEntry(entry: Pick<LoadedEntry, "_deleted" | "deleted">): boolean {
    return isTombstoneRevision(entry) || entry.deleted || false;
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
