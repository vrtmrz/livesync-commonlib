import { digestEntries } from "../../GC/protocolDigest.ts";
import { parseRevisionIdentifier } from "../../../pouchdb/revisionIdentity.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isRecord } from "./deviceSummaryValidation.ts";
import type { GcCollectionPlan, GcSourceChunk } from "../../GC/collection.types.ts";
import type { GcCollectorIO, GcDeletionIntentEntry } from "./collector.types.ts";
import type { GcDeletion } from "./generation.ts";

export type { GcDeletionIntentEntry } from "./collector.types.ts";

const INTENT_PROTOCOL = "livesync-gc-intent-v1";
const SETTLED_PROTOCOL = "livesync-gc-settled-v1";
const MAX_RUN_DOCUMENT_BYTES = 1_000_000;
const MARKER = /^[0-9a-f]{32}$/;

export type GcDeletionIntent = {
    preparingRevision: string;
    digest: string;
    entries: readonly GcDeletionIntentEntry[];
};

export type GcRunDocuments = Pick<GcCollectorIO, "readDocument" | "writeDocument" | "checkActive">;

function requireEvidence(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection run evidence could not be verified.");
    }
}

function runDocumentId(protocol: string, plan: Pick<GcCollectionPlan, "remoteId" | "runId">): string {
    return `_local/${protocol}-${digestEntries([protocol, plan.remoteId, plan.runId], [])}`;
}

export function gcRunEvidenceIds(remoteId: string, runId: string): readonly string[] {
    return [INTENT_PROTOCOL, SETTLED_PROTOCOL].map((protocol) => runDocumentId(protocol, { remoteId, runId }));
}

export function gcSourceBodyDigest(data: string): string {
    return digestEntries([INTENT_PROTOCOL, "source-body", data], []);
}

function digestIntent(plan: GcCollectionPlan, preparingRevision: string, entries: readonly GcDeletionIntentEntry[]) {
    return digestEntries(
        [INTENT_PROTOCOL, plan.remoteId, plan.runId, plan.controlRevision, preparingRevision],
        entries.map(({ id, rev, marker, bodyDigest }) => [id, rev, marker, bodyDigest])
    );
}

function childRevision(parent: string, child: unknown): child is string {
    const generation = parseRevisionIdentifier(parent)?.generation;
    return generation !== undefined && parseRevisionIdentifier(child)?.generation === generation + 1;
}

function readIntent(value: unknown, plan: GcCollectionPlan, id: string): GcDeletionIntent {
    requireEvidence(
        isRecord(value) &&
            hasOnlyKeys(value, ["_id", "_rev", "version", "preparingRevision", "entries", "digest"]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            childRevision(plan.controlRevision, value.preparingRevision) &&
            Array.isArray(value.entries) &&
            value.entries.length <= plan.candidates.length
    );
    const available = new Map(plan.candidates.map(({ id, rev }) => [id, rev]));
    const markers = new Set<string>();
    const entries = (value.entries as unknown[]).map((entry) => {
        requireEvidence(isRecord(entry) && hasOnlyKeys(entry, ["id", "rev", "marker", "bodyDigest"]));
        const { id, rev, marker, bodyDigest } = entry;
        requireEvidence(
            typeof id === "string" &&
                typeof rev === "string" &&
                available.get(id) === rev &&
                typeof marker === "string" &&
                MARKER.test(marker) &&
                !markers.has(marker) &&
                isDigest(bodyDigest)
        );
        available.delete(id);
        markers.add(marker);
        return { id, rev, marker, bodyDigest };
    });
    const { preparingRevision, digest } = value;
    requireEvidence(typeof digest === "string" && digest === digestIntent(plan, preparingRevision, entries));
    return { preparingRevision, entries, digest };
}

export async function readGcDeletionIntent(
    io: Pick<GcRunDocuments, "readDocument">,
    plan: GcCollectionPlan
): Promise<GcDeletionIntent> {
    const id = runDocumentId(INTENT_PROTOCOL, plan);
    return readIntent(await io.readDocument(id), plan, id);
}

/** Create immutable authenticated records, tolerating a lost write response only after exact readback. */
export async function stageGcRunDocument<T>(
    io: GcRunDocuments,
    doc: { _id: string; [field: string]: unknown },
    verify: (value: unknown) => T
): Promise<T> {
    io.checkActive?.();
    const existing = await io.readDocument(doc._id);
    if (existing !== undefined) {
        return verify(existing);
    }
    io.checkActive?.();
    try {
        await io.writeDocument(doc);
    } catch (error) {
        const actual = await io.readDocument(doc._id);
        if (actual === undefined) {
            throw error;
        }
        return verify(actual);
    }
    return verify(await io.readDocument(doc._id));
}

export async function stageGcDeletionIntent(
    io: GcRunDocuments,
    plan: GcCollectionPlan,
    preparingRevision: string,
    sources: readonly GcSourceChunk[]
): Promise<GcDeletionIntent> {
    const entries = sources.map(({ id, rev, data }) => ({
        id,
        rev,
        marker: crypto.randomUUID().replaceAll("-", ""),
        bodyDigest: gcSourceBodyDigest(data),
    }));
    const digest = digestIntent(plan, preparingRevision, entries);
    const _id = runDocumentId(INTENT_PROTOCOL, plan);
    const doc = { _id, version: 1, preparingRevision, entries, digest };
    requireEvidence(new TextEncoder().encode(JSON.stringify(doc)).byteLength <= MAX_RUN_DOCUMENT_BYTES);
    return stageGcRunDocument(io, doc, (value) => {
        const verified = readIntent(value, plan, _id);
        requireEvidence(verified.digest === digest);
        return verified;
    });
}

function digestDeletionEntries(intent: GcDeletionIntent, deletions: readonly GcDeletion[]): string {
    return digestEntries(
        [SETTLED_PROTOCOL, intent.digest],
        deletions.map(({ id, rev }) => [id, rev])
    );
}

function readSettled(value: unknown, id: string, intent: GcDeletionIntent): readonly GcDeletion[] {
    requireEvidence(
        isRecord(value) &&
            hasOnlyKeys(value, ["_id", "_rev", "version", "intentDigest", "deletions", "digest"]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            value.intentDigest === intent.digest &&
            Array.isArray(value.deletions) &&
            value.deletions.length <= intent.entries.length
    );
    const expected = new Map(intent.entries.map(({ id, rev }) => [id, rev]));
    const deletions = (value.deletions as unknown[]).map((item) => {
        requireEvidence(isRecord(item) && hasOnlyKeys(item, ["id", "rev"]) && typeof item.id === "string");
        const { id, rev } = item;
        const parent = expected.get(id);
        requireEvidence(parent && childRevision(parent, rev));
        expected.delete(id);
        return { id, rev };
    });
    requireEvidence(value.digest === digestDeletionEntries(intent, deletions));
    return deletions;
}

export async function readGcSettledDeletions(
    io: Pick<GcRunDocuments, "readDocument">,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent
): Promise<readonly GcDeletion[] | undefined> {
    const id = runDocumentId(SETTLED_PROTOCOL, plan);
    const doc = await io.readDocument(id);
    return doc === undefined ? undefined : readSettled(doc, id, intent);
}

export async function stageGcSettledDeletions(
    io: GcRunDocuments,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    deletions: readonly GcDeletion[]
): Promise<readonly GcDeletion[]> {
    const _id = runDocumentId(SETTLED_PROTOCOL, plan);
    const digest = digestDeletionEntries(intent, deletions);
    const doc = { _id, version: 1, intentDigest: intent.digest, deletions, digest };
    return stageGcRunDocument(io, doc, (value) => {
        const verified = readSettled(value, _id, intent);
        requireEvidence(digestDeletionEntries(intent, verified) === digest);
        return verified;
    });
}
