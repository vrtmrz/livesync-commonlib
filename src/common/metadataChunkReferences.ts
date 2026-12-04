import type { EntryDoc } from "./types.ts";
import { ChunkTypes, EntryTypes } from "./models/db.const.ts";
import { readLegacyInlineData } from "./utils.doc.ts";
import { isMetadataChunkId } from "./typeUtils.chunk.ts";

export interface MetadataChunkReferences {
    chunkIds: string[];
    complete: boolean;
}

const NON_REFERENCING_TYPES = new Set<string>([
    ...ChunkTypes,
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

/** Only a bare CouchDB tombstone proves that no application references remain. */
function isBareTombstone(fields: Record<string, unknown>): boolean {
    return fields._deleted === true && Object.keys(fields).every((key) => TOMBSTONE_FIELDS.has(key));
}

function hasKnownNonReferencingType(type: unknown): boolean {
    return typeof type === "string" && NON_REFERENCING_TYPES.has(type);
}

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

    return {
        chunkIds: [],
        complete:
            isBareTombstone(fields) ||
            readLegacyInlineData(fields) !== undefined ||
            hasKnownNonReferencingType(fields.type) ||
            (isAdditionalNoReferenceDocument?.(fields) ?? false),
    };
}
