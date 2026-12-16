import { tryConvertBase64ToArrayBuffer } from "../../string_and_binary/convert.ts";
import type { DocumentID, FilePathWithPrefix } from "../../common/types.ts";

export type LegacyInlineNote = {
    _id: DocumentID;
    _rev: string;
    path?: FilePathWithPrefix;
    type?: "notes";
    ctime: number;
    mtime: number;
    deleted?: boolean;
    _deleted?: boolean;
    data?: unknown;
};

/** Identify a historical file record, including files whose path was stored only in the ID. */
export function isLegacyInlineNote(doc: unknown): doc is LegacyInlineNote {
    if (!doc || typeof doc !== "object" || ("type" in doc && doc.type !== "notes" && doc.type !== undefined))
        return false;
    if ("path" in doc && typeof doc.path !== "string") return false;
    if ("deleted" in doc && typeof doc.deleted !== "boolean") return false;
    if ("_deleted" in doc && typeof doc._deleted !== "boolean") return false;
    return (
        "_id" in doc &&
        typeof doc._id === "string" &&
        !doc._id.startsWith("_") &&
        "_rev" in doc &&
        typeof doc._rev === "string" &&
        !("children" in doc) &&
        "ctime" in doc &&
        typeof doc.ctime === "number" &&
        "mtime" in doc &&
        typeof doc.mtime === "number" &&
        ("data" in doc || ("deleted" in doc && doc.deleted === true) || ("_deleted" in doc && doc._deleted === true))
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
