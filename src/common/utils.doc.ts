import { EntryTypes } from "./models/db.const.ts";
import { CHeader } from "./models/fileaccess.const.ts";
// utilities for (CouchDB) documents
// There may be a few redundant or duplicated functions during the migration,
// but for the most part, the code in this file should be correct as things stand.

import type { DatabaseEntry, DocumentID, LoadedEntry, MetaEntry } from "./models/db.type";

/** Check the CouchDB tombstone marker on a raw revision. */
export function isTombstoneRevision(revision: Pick<DatabaseEntry, "_deleted">): boolean {
    return !!revision._deleted;
}

/** Check whether CouchDB marked the revision as a tombstone or LiveSync marked the file as deleted. */
export function isDeletedEntry(entry: Pick<LoadedEntry, "_deleted" | "deleted">): boolean {
    return isTombstoneRevision(entry) || entry.deleted || false;
}

/** Identify a successful per-document result from a PouchDB bulk write. */
export function isSuccessfulBulkDocResult(result: unknown): result is PouchDB.Core.Response {
    return typeof result === "object" && result !== null && "ok" in result && result.ok === true;
}

/**
 * Recognise an object carrying a numeric HTTP status.
 * @param error - The value returned by an adapter or request.
 * @returns Whether it has a numeric status field.
 */
export function hasNumericStatus(error: unknown): error is { status: number } {
    return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number";
}

/**
 * Recognise a missing document by the adapter's numeric 404 status.
 * @param ex - The value returned by a database request.
 * @returns Whether the adapter reported a missing document.
 */
export function isErrorOfMissingDoc(ex: unknown): boolean {
    return hasNumericStatus(ex) && ex.status === 404;
}

export function isErrorOf(ex: unknown, statusCode: number): boolean {
    if (!ex || typeof ex !== "object") {
        throw new Error(`Expected an object error, but got ${typeof ex}`);
    }
    return hasNumericStatus(ex) && ex.status == statusCode;
}

/**
 * Checks if the error is effectively a 404 error from CouchDB or PouchDB.
 * @param ex some error object, expected to be from CouchDB or PouchDB.
 * @returns true if the error is a 404 not found error, false otherwise.
 * @throws if the input is not an object.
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

/** Document fields used to identify Metadata and safely read its Chunk references. */
export interface MetadataRevisionFields {
    type?: string;
    children?: string[];
    _deleted?: boolean;
    deleted?: boolean;
}

/** Identify stored file Metadata, even when its body is incomplete. */
export function isFileMetadata(document: MetadataRevisionFields): boolean {
    return (
        document.type === EntryTypes.NOTE_PLAIN ||
        document.type === EntryTypes.NOTE_BINARY ||
        document.type === EntryTypes.NOTE_LEGACY ||
        document.type === EntryTypes.INTERNAL_FILE
    );
}

/** Accept the nonempty document IDs returned by the storage boundary. */
export function isDocumentId(id: unknown): id is DocumentID {
    return typeof id === "string" && id.length > 0;
}

/** Validate a stored Chunk reference before using its branded ID. */
export function isChunkDocumentId(id: unknown): id is DocumentID {
    return typeof id === "string" && id.startsWith(CHeader);
}

/** Read the Chunk references of a live Metadata revision, or reject an invalid body. */
export function readMetadataChunkIds(document: MetadataRevisionFields): DocumentID[] | undefined {
    if (isDeletedEntry(document) || !isFileMetadata(document)) {
        return undefined;
    }
    const { children } = document;
    if (children === undefined && document.type === EntryTypes.NOTE_LEGACY) {
        return [];
    }
    if (!Array.isArray(children) || !children.every(isChunkDocumentId)) {
        return undefined;
    }
    return children;
}
