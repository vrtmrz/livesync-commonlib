import type { DocumentID } from "@lib/common/types.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { isFileMetadata, readMetadataChunkIds, type MetadataRevisionFields } from "@lib/common/utils.doc.ts";
import { isDeletedEntry } from "@lib/common/utils.doc.ts";
import { gcMetadataRefKey, readGCMetadataRows } from "@lib/replication/GC/retainedRefs.ts";

type MetadataScan = { chunks: Set<DocumentID>; resolved: Set<string>; conflictIds: string[] };
type MetadataRow = Awaited<ReturnType<typeof readGCMetadataRows>>[number];

/** Protect every readable live leaf of one Metadata document. */
async function scanGCMetadataRow(
    database: Pick<PouchDB.Database, "get">,
    { id, doc }: MetadataRow,
    result: MetadataScan
): Promise<void> {
    if (!doc) {
        throw new GCStateError("A Metadata document body is missing from the Coordinated GC scan.");
    }
    const conflicts = doc._conflicts ?? [];
    if (!isFileMetadata(doc) && conflicts.length === 0) return;

    const leaves = [doc];
    for (const rev of conflicts) {
        leaves.push(await database.get<MetadataRevisionFields>(id, { rev }));
    }
    if (conflicts.length && leaves.some(isFileMetadata)) {
        result.conflictIds.push(id);
    }
    for (const leaf of leaves) {
        if (!isFileMetadata(leaf) || isDeletedEntry(leaf)) continue;
        const children = readMetadataChunkIds(leaf);
        if (!children) {
            throw new GCStateError("A live Metadata leaf has invalid children during Coordinated GC.");
        }
        result.resolved.add(gcMetadataRefKey({ id, rev: leaf._rev }));
        for (const child of children) {
            result.chunks.add(child);
        }
    }
}

/** Scan the Metadata ranges once, retaining each leaf and the Chunks it references. */
export async function scanLiveGCMetadata(database: PouchDB.Database): Promise<MetadataScan> {
    const result: MetadataScan = { chunks: new Set(), resolved: new Set(), conflictIds: [] };
    for (const row of await readGCMetadataRows(database)) {
        await scanGCMetadataRow(database, row, result);
    }
    return result;
}
