import type PouchDB from "pouchdb-core";
import { isRecord } from "@lib/common/utils.type.ts";
import type { DatabaseEntry, DocumentID, EntryDoc } from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";

type RemoteChunks = Pick<PouchDB.Database<EntryDoc>, "bulkDocs">;
type TombstoneDatabase = Pick<PouchDB.Database<DatabaseEntry>, "bulkDocs">;
type ChunkTombstone = DatabaseEntry & { _rev: string; _deleted: true };
export type ChunkRevisionIdentity = { id: string; rev: string };

/** Read exact nonwinner live leaves without fetching their bodies. */
export function readLosingChunkRevisions(
    id: string,
    winnerRev: unknown,
    conflicts: unknown,
    excludedRev?: string
): ChunkRevisionIdentity[] | undefined {
    if (typeof winnerRev !== "string" || !parseRevisionIdentifier(winnerRev)) {
        return undefined;
    }
    if (conflicts === undefined) {
        return [];
    }
    if (!Array.isArray(conflicts)) {
        return undefined;
    }

    const revisions = new Set<string>();
    for (const rev of conflicts) {
        if (
            typeof rev !== "string" ||
            !parseRevisionIdentifier(rev) ||
            rev === winnerRev ||
            rev === excludedRev ||
            revisions.has(rev)
        ) {
            return undefined;
        }
        revisions.add(rev);
    }
    return [...revisions].map((rev) => ({ id, rev }));
}

/** Close only the exact live leaves observed by the caller; the caller verifies the winner afterwards. */
export async function closeLosingChunkRevisions(
    remote: RemoteChunks,
    losing: readonly ChunkRevisionIdentity[],
    checkActive?: () => void
): Promise<void> {
    if (losing.length === 0) {
        return;
    }
    for (const { id, rev } of losing) {
        if (!id || !parseRevisionIdentifier(rev)) {
            throw new Error("Could not verify the losing Chunk revisions.");
        }
    }

    const tombstones: ChunkTombstone[] = losing.map(({ id, rev }) => ({
        _id: id as DocumentID,
        _rev: rev,
        _deleted: true,
    }));
    checkActive?.();
    const responses = await (remote as unknown as TombstoneDatabase).bulkDocs(tombstones, { new_edits: true });
    checkActive?.();
    if (!Array.isArray(responses) || responses.length !== losing.length) {
        throw new Error("The losing Chunk revision outcomes could not be verified.");
    }

    for (const [index, response] of responses.entries()) {
        const expected = losing[index];
        if (!expected || !isRecord(response) || response.id !== expected.id) {
            throw new Error("The losing Chunk revision outcomes could not be matched to their requests.");
        }
        if (response.error === "conflict" || response.status === 409) {
            // A concurrent repair may have closed this exact leaf. The caller re-observes the winner.
            continue;
        }
        const expectedGeneration = parseRevisionIdentifier(expected.rev)!.generation + 1;
        if (
            response.ok !== true ||
            typeof response.rev !== "string" ||
            parseRevisionIdentifier(response.rev)?.generation !== expectedGeneration
        ) {
            const reason = typeof response.reason === "string" ? `: ${response.reason}` : "";
            const error = typeof response.error === "string" ? response.error : "unknown error";
            throw new Error(`Could not close losing Chunk revision ${expected.id}@${expected.rev} (${error})${reason}`);
        }
    }
}
