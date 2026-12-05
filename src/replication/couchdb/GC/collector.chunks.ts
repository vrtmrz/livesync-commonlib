import { isReadableChunkForId } from "../../../common/typeUtils.chunk.ts";
import { isRecord } from "../../../common/utils.type.ts";
import { matchesRevisionIdentity } from "../../../pouchdb/revisionIdentity.ts";
import type { GcCollectionPlan, GcSourceChunk } from "../../GC/collection.types.ts";
import type { GcDeletion } from "../../GC/generation.types.ts";
import { readLosingChunkRevisions, type ChunkRevisionIdentity } from "./chunkConflicts.ts";
import type { GcCollectorIO, GcDeletionIntentEntry } from "./collector.types.ts";

export type ObservedSourceChunk = GcSourceChunk & { losing: readonly ChunkRevisionIdentity[] };

/** Read the reported winner of the requested Chunk from a successful CouchDB row. */
export function readWinningChunkRow(rows: ReadonlyMap<string, unknown>, id: string) {
    const row = rows.get(id);
    if (!isRecord(row) || row.id !== id || row.error !== undefined || !isRecord(row.value)) {
        return;
    }
    const { rev, deleted } = row.value;
    if (typeof rev === "string") {
        return { rev, deleted, doc: row.doc };
    }
}

/** Read the current state of every requested Chunk and preserve errors and missing evidence. */
export async function chunkRows(
    io: GcCollectorIO,
    chunks: readonly Pick<GcDeletion, "id">[]
): Promise<ReadonlyMap<string, unknown>> {
    if (chunks.length === 0) {
        return new Map();
    }
    io.checkActive?.();
    const rows = await io.readChunkRows(chunks.map(({ id }) => id));
    io.checkActive?.();
    if (rows.length !== chunks.length) {
        throw new Error("The CouchDB garbage collection Chunk read was incomplete.");
    }
    const keyed = new Map<string, unknown>();
    for (const row of rows) {
        if (!isRecord(row) || typeof row.key !== "string" || keyed.has(row.key)) {
            throw new Error("The CouchDB garbage collection Chunk rows could not be verified.");
        }
        keyed.set(row.key, row);
    }
    if (chunks.some(({ id }) => !keyed.has(id))) {
        throw new Error("The CouchDB garbage collection Chunk IDs could not be verified.");
    }
    return keyed;
}

/** Read the observed live winner and the identities of its losing live leaves. */
export function currentChunk(rows: ReadonlyMap<string, unknown>, source: GcDeletion): ObservedSourceChunk | undefined {
    const row = readWinningChunkRow(rows, source.id);
    if (!row || row.rev !== source.rev || (row.deleted !== undefined && row.deleted !== false)) {
        return undefined;
    }
    const { doc } = row;
    if (!matchesRevisionIdentity(doc, source) || !isReadableChunkForId(doc, source.id)) {
        return undefined;
    }
    const losing = readLosingChunkRevisions(source.id, source.rev, doc._conflicts);
    if (losing) {
        return { ...source, data: doc.data, losing };
    }
}

/** Retain and read back eligible source bytes while the collection still owns the preparing lock. */
export async function selectSources(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    candidates: readonly GcDeletion[]
): Promise<ObservedSourceChunk[]> {
    const rows = await chunkRows(io, candidates);
    const sources: GcSourceChunk[] = [];
    for (const source of candidates) {
        const chunk = currentChunk(rows, source);
        if (chunk && (await io.verifyChunk(source.id, chunk.data))) {
            sources.push({ ...source, data: chunk.data });
        }
    }
    if (sources.length === 0) {
        return [];
    }
    io.checkActive?.();
    const retained = await io.retainChunks(plan, sources);
    const recoverable = sources.filter(({ id, data }) => retained.get(id) === data);
    const current = await chunkRows(io, recoverable);
    return recoverable.flatMap((source) => {
        const chunk = currentChunk(current, source);
        return chunk?.data === source.data ? [chunk] : [];
    });
}

/** Close observed losers after the deleting transition and return the source IDs still eligible to delete. */
export async function closeSourceConflicts(
    io: GcCollectorIO,
    sources: readonly { chunk: ObservedSourceChunk; entry: GcDeletionIntentEntry }[],
    controlRevision: string
): Promise<ReadonlySet<string>> {
    const ready = new Set(sources.map(({ entry }) => entry.id));
    const conflicted = sources.filter(({ chunk }) => chunk.losing.length > 0);
    if (conflicted.length === 0) {
        return ready;
    }

    const before = await chunkRows(
        io,
        conflicted.map(({ entry }) => entry)
    );
    const pending: ObservedSourceChunk[] = [];
    for (const { entry, chunk: source } of conflicted) {
        const chunk = currentChunk(before, entry);
        const authorisedLosers = entry.losing;
        if (
            chunk?.data !== source.data ||
            (authorisedLosers !== undefined && chunk.losing.some(({ rev }) => !authorisedLosers.includes(rev)))
        ) {
            ready.delete(entry.id);
        } else if (chunk.losing.length > 0) {
            pending.push(chunk);
        }
    }
    if (pending.length === 0) {
        return ready;
    }

    io.checkActive?.();
    await io.closeLosingChunks(
        pending.flatMap(({ losing }) => losing),
        controlRevision
    );
    const after = await chunkRows(io, pending);
    for (const source of pending) {
        const chunk = currentChunk(after, source);
        if (chunk?.data !== source.data || chunk.losing.length !== 0) {
            ready.delete(source.id);
        }
    }
    return ready;
}
