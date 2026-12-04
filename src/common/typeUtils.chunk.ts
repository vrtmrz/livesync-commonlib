import { EntryTypes } from "./models/db.const.ts";
import type { EntryDoc, EntryLeaf } from "./types.ts";
import { CHeader } from "./models/fileaccess.const.ts";

export function isChunk(str: string): boolean {
    return str.startsWith(CHeader);
}

export function isMetadataChunkId(value: unknown): value is string {
    return typeof value === "string" && value.length > CHeader.length && isChunk(value);
}

/** A readable live Chunk must carry string data for the requested ID. */
export function isReadableChunkForId<T extends EntryDoc>(
    doc: T | false | null | undefined,
    id: string
): doc is T & EntryLeaf {
    return (
        !!doc &&
        doc._id === id &&
        doc.type === EntryTypes.CHUNK &&
        typeof doc.data === "string" &&
        (doc._deleted === undefined || doc._deleted === false) &&
        (doc.isCorrupted === undefined || doc.isCorrupted === false)
    );
}
