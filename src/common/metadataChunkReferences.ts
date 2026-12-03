import { EntryTypes, IDPrefixes, type EntryDoc } from "./types.ts";
import { isChunk } from "./typeUtils.ts";

export interface MetadataChunkReferences {
    chunkIds: string[];
    complete: boolean;
}

export function isMetadataChunkId(value: unknown): value is string {
    return typeof value === "string" && value.length > IDPrefixes.Chunk.length && isChunk(value);
}

const NON_CHUNK_RECORD_TYPES = new Set<unknown>([
    EntryTypes.CHUNK,
    EntryTypes.CHUNK_PACK,
    EntryTypes.VERSION_INFO,
    EntryTypes.SYNC_INFO,
    EntryTypes.SYNC_PARAMETERS,
    EntryTypes.MILESTONE_INFO,
    EntryTypes.NODE_INFO,
]);
const TOMBSTONE_FIELDS = new Set([
    "_id",
    "_rev",
    "_deleted",
    "_revisions",
    "_revs_info",
    "_conflicts",
    "_deleted_conflicts",
]);

/** Reads known chunk references and reports whether the document's reference shape is complete. */
export function readMetadataChunkReferences(
    document: EntryDoc,
    isAdditionalNoReferenceDocument?: (fields: Record<string, unknown>) => boolean
): MetadataChunkReferences {
    const fields = document as unknown as Record<string, unknown>;
    if ("children" in fields) {
        const chunkIds = Array.isArray(fields.children) ? fields.children.filter(isMetadataChunkId) : [];
        return { chunkIds, complete: Array.isArray(fields.children) && fields.children.length === chunkIds.length };
    }

    const tombstone = document._deleted === true && Object.keys(document).every((key) => TOMBSTONE_FIELDS.has(key));
    const inlineLegacy =
        (fields.type === undefined || fields.type === EntryTypes.NOTE_LEGACY) &&
        (typeof fields.data === "string" ||
            (Array.isArray(fields.data) && fields.data.every((part) => typeof part === "string")));
    return {
        chunkIds: [],
        complete:
            tombstone ||
            inlineLegacy ||
            NON_CHUNK_RECORD_TYPES.has(fields.type) ||
            (isAdditionalNoReferenceDocument?.(fields) ?? false),
    };
}
