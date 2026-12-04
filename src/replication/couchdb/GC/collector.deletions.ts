import { EntryTypes } from "../../../common/types.ts";
import { isRecord } from "../../../common/utils.type.ts";
import {
    matchesRevisionIdentity,
    parseRevisionIdentifier,
    readRevisionAncestry,
} from "../../../pouchdb/revisionIdentity.ts";
import type { GcCollectionPlan } from "../../GC/collection.types.ts";
import type { GcDeletion } from "../../GC/generation.types.ts";
import {
    chunkRows,
    closeSourceConflicts,
    currentChunk,
    readRow,
    type ObservedSourceChunk,
} from "./collector.chunks.ts";
import type { GcCollectorIO } from "./collector.types.ts";
import { gcSourceBodyDigest, type GcDeletionIntent, type GcDeletionIntentEntry } from "./collectorRun.ts";

/** Keep the run pending when an observation cannot settle its deletion. */
export function requireDeleteOutcome(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The outcome of the CouchDB garbage collection deletion is uncertain.");
    }
}

function acceptedDeletions(sources: readonly GcDeletionIntentEntry[], rows: readonly unknown[]) {
    requireDeleteOutcome(Array.isArray(rows) && rows.length === sources.length);
    const expected = new Map(sources.map((source) => [source.id, source]));
    const deletions: { deletion: GcDeletion; source: GcDeletionIntentEntry }[] = [];
    const conflicts: GcDeletionIntentEntry[] = [];
    for (const row of rows) {
        requireDeleteOutcome(isRecord(row) && typeof row.id === "string");
        const source = expected.get(row.id);
        requireDeleteOutcome(source);
        expected.delete(row.id);
        if (row.error === "conflict" && row.ok !== true && row.rev === undefined) {
            conflicts.push(source);
            continue;
        }
        const { rev } = row;
        requireDeleteOutcome(
            row.ok === true &&
                row.error === undefined &&
                typeof rev === "string" &&
                parseRevisionIdentifier(rev)?.generation === parseRevisionIdentifier(source.rev)!.generation + 1
        );
        deletions.push({ deletion: { id: row.id, rev }, source });
    }
    return { deletions, conflicts };
}

function currentRevision(rows: ReadonlyMap<string, unknown>, id: string): string | undefined {
    const row = rows.get(id);
    if (isRecord(row) && row.id === id && row.error === undefined && isRecord(row.value)) {
        const { rev } = row.value;
        if (typeof rev === "string" && parseRevisionIdentifier(rev)) {
            return rev;
        }
    }
}

function deletedWinner(rows: ReadonlyMap<string, unknown>, id: string): string | undefined {
    const rev = currentRevision(rows, id);
    const row = rev && readRow(rows, { id, rev });
    if (row && isRecord(row.value) && row.value.deleted === true && row.doc == null) {
        return rev;
    }
}

async function readMarkedDeletion(
    io: GcCollectorIO,
    source: GcDeletionIntentEntry,
    rev: string
): Promise<GcDeletion | undefined> {
    const parsed = parseRevisionIdentifier(rev);
    const parent = parseRevisionIdentifier(source.rev);
    if (!parsed || !parent || parsed.generation !== parent.generation + 1) {
        return undefined;
    }
    const deletion = { id: source.id, rev };
    io.checkActive?.();
    const body = await io.readTombstone(source.id, rev);
    if (
        matchesRevisionIdentity(body, deletion) &&
        body._deleted === true &&
        body.type === EntryTypes.CHUNK &&
        body.data === source.marker &&
        readRevisionAncestry(body._revisions, parsed)?.[1] === parent.hash
    ) {
        return deletion;
    }
}

async function confirmedMarkedDeletion(
    io: GcCollectorIO,
    rows: ReadonlyMap<string, unknown>,
    source: GcDeletionIntentEntry
): Promise<GcDeletion | undefined> {
    const winner = deletedWinner(rows, source.id);
    if (!winner) {
        return undefined;
    }
    const marked = await readMarkedDeletion(io, source, winner);
    if (marked) {
        return marked;
    }

    // A redundant branch can win once every leaf is deleted. Only an exact child can carry this intent.
    io.checkActive?.();
    const revisions = await io.readDeletedLeafRevisions(source.id, winner);
    const generation = parseRevisionIdentifier(source.rev)!.generation + 1;
    const possible = revisions.filter(
        (rev) => rev !== winner && parseRevisionIdentifier(rev)?.generation === generation
    );
    for (const rev of possible) {
        const deletion = await readMarkedDeletion(io, source, rev);
        if (deletion) {
            return deletion;
        }
    }
}

/** Issue conditional deletions and record only confirmed tombstones for IDs with no live leaf. */
export async function deleteAndVerify(
    io: GcCollectorIO,
    sources: readonly GcDeletionIntentEntry[],
    revision: string
): Promise<GcDeletion[]> {
    if (sources.length === 0) {
        return [];
    }
    io.checkActive?.();
    const { deletions, conflicts } = acceptedDeletions(sources, await io.deleteChunks(sources, revision));
    const current = await chunkRows(io, sources);
    const verified: GcDeletion[] = [];
    for (const { deletion, source } of deletions) {
        const winner = deletedWinner(current, deletion.id);
        requireDeleteOutcome(winner);
        if (winner !== deletion.rev) {
            requireDeleteOutcome(await readMarkedDeletion(io, source, deletion.rev));
        }
        verified.push(deletion);
    }
    for (const source of conflicts) {
        const marked = await confirmedMarkedDeletion(io, current, source);
        if (marked) {
            verified.push(marked);
            continue;
        }
        // A same-source conflict alone cannot settle an earlier outstanding conditional write.
        const rev = currentRevision(current, source.id);
        requireDeleteOutcome(rev && rev !== source.rev);
        const chunk = currentChunk(current, { id: source.id, rev });
        requireDeleteOutcome(chunk && (await io.verifyChunk(source.id, chunk.data)));
    }
    return verified;
}

/** Verify the independently retained source bytes before retrying a write or publishing its result. */
export async function verifiedRecoveryCopies(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    sources: readonly GcDeletionIntentEntry[]
): Promise<ReadonlyMap<string, string>> {
    if (sources.length === 0) {
        return new Map();
    }
    io.checkActive?.();
    const copies = await io.readRetainedChunks(plan, sources);
    for (const { id, bodyDigest } of sources) {
        const data = copies.get(id);
        requireDeleteOutcome(
            data !== undefined && gcSourceBodyDigest(data) === bodyDigest && (await io.verifyChunk(id, data))
        );
    }
    return copies;
}

/** Settle interrupted writes using their markers, recovery copies, and the current revision trees. */
export async function reconcileDeletions(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    revision: string
): Promise<GcDeletion[]> {
    const copies = await verifiedRecoveryCopies(io, plan, intent.entries);
    const rows = await chunkRows(io, intent.entries);
    const deletions: GcDeletion[] = [];
    const undecided: GcDeletionIntentEntry[] = [];
    const sources: ObservedSourceChunk[] = [];
    for (const source of intent.entries) {
        const deletion = await confirmedMarkedDeletion(io, rows, source);
        if (deletion) {
            deletions.push(deletion);
        } else {
            const chunk = currentChunk(rows, { id: source.id, rev: source.rev });
            requireDeleteOutcome(chunk && chunk.data === copies.get(source.id));
            undecided.push(source);
            sources.push(chunk);
        }
    }
    if (undecided.length === 0) {
        return deletions;
    }

    // An earlier request on an unchanged source could still arrive. Keep the lock if it is now protected.
    io.checkActive?.();
    const eligible = await io.recheckCandidates(plan);
    requireDeleteOutcome(undecided.every(({ id }) => eligible.has(id)));
    const ready = await closeSourceConflicts(io, sources, revision);
    requireDeleteOutcome(ready.size === undecided.length);
    return deletions.concat(await deleteAndVerify(io, undecided, revision));
}
