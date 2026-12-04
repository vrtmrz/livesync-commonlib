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
import { gcSourceBodyDigest, type GcDeletionIntentEntry } from "./collectorRun.ts";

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

/** Even an older in-flight write from this run cannot delete a live leaf outside its authorised revisions. */
async function hasUnaffectedLiveChunk(
    io: GcCollectorIO,
    rows: ReadonlyMap<string, unknown>,
    source: GcDeletionIntentEntry
): Promise<boolean> {
    const rev = currentRevision(rows, source.id);
    if (source.losing === undefined || !rev || rev === source.rev || source.losing.includes(rev)) {
        return false;
    }
    const chunk = currentChunk(rows, { id: source.id, rev });
    return chunk !== undefined && (await io.verifyChunk(source.id, chunk.data));
}

/** Issue conditional deletions and record only confirmed tombstones for IDs with no live leaf. */
async function deleteAndVerify(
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
        if (!winner && (await hasUnaffectedLiveChunk(io, current, source))) {
            continue;
        }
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
        requireDeleteOutcome(await hasUnaffectedLiveChunk(io, current, source));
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

type GCDeletionPageContext = {
    revision: string;
    /** An earlier request on this page may still have taken effect. */
    outstanding: boolean;
    recheck?: () => Promise<ReadonlySet<string>>;
};

/** Apply or reconcile one authorised page, keeping an uncertain outstanding write under the lock. */
export async function settleGCDeletionPage(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    entries: readonly GcDeletionIntentEntry[],
    { revision, outstanding, recheck }: GCDeletionPageContext
): Promise<GcDeletion[]> {
    const copies = await verifiedRecoveryCopies(io, plan, entries);
    const rows = await chunkRows(io, entries);
    const deletions: GcDeletion[] = [];
    const sources: { chunk: ObservedSourceChunk; entry: GcDeletionIntentEntry }[] = [];
    for (const entry of entries) {
        const chunk = currentChunk(rows, entry);
        if (chunk && chunk.data === copies.get(entry.id)) {
            sources.push({ chunk, entry });
            continue;
        }
        if (!outstanding) {
            // This request has not been sent, so a changed source can be left to a later run.
            continue;
        }
        const deletion = await confirmedMarkedDeletion(io, rows, entry);
        if (deletion) {
            deletions.push(deletion);
            continue;
        }
        requireDeleteOutcome(await hasUnaffectedLiveChunk(io, rows, entry));
    }
    if (sources.length === 0) {
        return deletions;
    }

    const eligible = await recheck?.();
    const writable = eligible ? sources.filter(({ entry }) => eligible.has(entry.id)) : sources;
    if (outstanding) {
        // A previous request could still arrive against an unchanged revision.
        requireDeleteOutcome(writable.length === sources.length);
    }
    const ready = await closeSourceConflicts(io, writable, revision);
    if (outstanding) {
        requireDeleteOutcome(ready.size === writable.length);
    }
    const pending = writable.flatMap(({ entry }) => (ready.has(entry.id) ? [entry] : []));
    return deletions.concat(await deleteAndVerify(io, pending, revision));
}
