import { tryConvertBase64ToArrayBuffer } from "@lib/string_and_binary/convert.ts";
import type { DatabaseEntry, EntryBase, FilePathWithPrefix } from "@lib/common/types.ts";

/** PouchDB supplies document identity. Untyped historical records may have only some file fields. */
export type InlineNoteCandidate = Pick<DatabaseEntry, "_id" | "_deleted"> &
    Partial<Pick<EntryBase, "ctime" | "mtime" | "deleted">> & {
        _rev: string;
        type?: string;
        path?: FilePathWithPrefix;
        children?: unknown;
        data?: unknown;
    };

/** The initial file format stored one Base64 body inline and could derive the path from the ID. */
export type LegacyInlineNote = InlineNoteCandidate & Pick<EntryBase, "ctime" | "mtime"> & { type?: "notes" };

/** Distinguish inline file records from current Chunk-based files and untyped system documents. */
export function isLegacyInlineNote(doc: InlineNoteCandidate): doc is LegacyInlineNote {
    return (
        (doc.type === undefined || doc.type === "notes") &&
        !doc._id.startsWith("_") &&
        !("children" in doc) &&
        typeof doc.ctime === "number" &&
        typeof doc.mtime === "number" &&
        (doc.path === undefined || typeof doc.path === "string") &&
        (doc.deleted === undefined || typeof doc.deleted === "boolean") &&
        ("data" in doc || doc.deleted === true || doc._deleted === true)
    );
}

/** Read the initial writer's single Base64 string only during user-requested conversion. */
export function readLegacyInlineContent(doc: LegacyInlineNote): Blob | undefined {
    if (!("data" in doc) && (doc.deleted || doc._deleted)) return undefined;
    if (doc.data === "") return new Blob([], { type: "application/octet-stream" });
    const bytes = typeof doc.data === "string" && tryConvertBase64ToArrayBuffer(doc.data);
    if (!bytes || bytes.byteLength === 0) throw new Error("Invalid inline Base64 file content");
    return new Blob([bytes], { type: "application/octet-stream" });
}
