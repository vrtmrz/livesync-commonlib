import { IDPrefixes, type DocumentID, type EntryDoc } from "@lib/common/types.ts";
import type { RawChunkCandidates, ProcessingEntry } from "./journalRecords.ts";

type ChunkReadRow = { id?: string; error?: string };
type WriteResult = PouchDB.Core.Error | PouchDB.Core.Response;

export function partitionJournalDocuments(entries: readonly ProcessingEntry[]) {
    const chunks: ProcessingEntry[] = [];
    const docs: ProcessingEntry[] = [];
    for (const entry of entries) {
        (entry._id.startsWith(IDPrefixes.Chunk) ? chunks : docs).push(entry);
    }
    return { chunks, docs };
}

export type ComputeChunkID = (piece: string) => Promise<DocumentID>;

/**
 * Prefer the raw V1 text only when it alone matches the stored ID (#1439).
 * Different Chunk keys are permitted without Path Obfuscation. If neither or both
 * match, or ID calculation fails, preserve the legacy reading and report uncertainty.
 */
async function resolveCompactData(
    id: DocumentID,
    decoded: string,
    rawCandidate: string,
    computeChunkID?: ComputeChunkID
): Promise<{ data: string; inconclusive: boolean }> {
    if (computeChunkID) {
        try {
            const [rawID, decodedID] = await Promise.all([computeChunkID(rawCandidate), computeChunkID(decoded)]);
            const rawMatches = rawID === id;
            const decodedMatches = decodedID === id;
            if (rawMatches !== decodedMatches) {
                return { data: rawMatches ? rawCandidate : decoded, inconclusive: false };
            }
        } catch {
            // A failed calculation leaves both readings possible.
        }
    }
    return { data: decoded, inconclusive: true };
}

/** Resolve only absent Chunks, leaving transferred records and local copies untouched. */
export async function prepareChunksToSave(
    chunks: readonly ProcessingEntry[],
    rows: readonly ChunkReadRow[],
    rawCandidates?: RawChunkCandidates,
    computeChunkID?: ComputeChunkID
) {
    if (rows.some((row) => "error" in row && row.error !== "not_found")) {
        throw new Error("Could not inspect existing Chunks");
    }
    const existingIDs = new Set(rows.map((row) => row.id).filter((id): id is string => id !== undefined));
    const saveChunks: PouchDB.Core.PutDocument<EntryDoc>[] = [];
    let inconclusiveCount = 0;
    for (const entry of chunks) {
        if (existingIDs.has(entry._id)) continue;
        const chunk: PouchDB.Core.PutDocument<EntryDoc> = { ...entry, _rev: undefined };
        const rawCandidate = rawCandidates?.get(entry);
        if (rawCandidate !== undefined && chunk.type === "leaf") {
            const result = await resolveCompactData(chunk._id, chunk.data, rawCandidate, computeChunkID);
            chunk.data = result.data;
            if (result.inconclusive) inconclusiveCount++;
        }
        saveChunks.push(chunk);
    }
    return { saveChunks, inconclusiveCount };
}

export function hasJournalWriteErrors(results: readonly WriteResult[]): boolean {
    return results.some((row) => "error" in row);
}

/** Report persisted Chunks even when another row failed, but require every requested Chunk for completion. */
export function assessChunkWrites<T extends PouchDB.Core.PutDocument<EntryDoc>>(
    chunks: readonly T[],
    results: readonly WriteResult[]
) {
    const persistedIDs = new Set(results.filter((row) => !("error" in row)).map((row) => row.id));
    return {
        persisted: chunks.filter((entry) => persistedIDs.has(entry._id)),
        failed: hasJournalWriteErrors(results) || chunks.some((entry) => !persistedIDs.has(entry._id)),
    };
}

export function journalMetadataRevisions(docs: readonly ProcessingEntry[]): PouchDB.Core.RevisionDiffOptions {
    return docs.reduce(
        (revisions, entry) => ({ ...revisions, [entry._id]: [...(revisions[entry._id] ?? []), entry._rev] }),
        {} as PouchDB.Core.RevisionDiffOptions
    );
}

/** Retain complete transferred Metadata, including revision ancestry, for each missing revision. */
export function selectMetadataToSave(docs: readonly ProcessingEntry[], diff: PouchDB.Core.RevisionDiffResponse) {
    return docs.filter(
        (entry) =>
            entry._id in diff &&
            "missing" in diff[entry._id] &&
            (diff[entry._id].missing?.indexOf(entry._rev) ?? 0) !== -1
    );
}
