import { digestEntries } from "../../GC/protocolDigest.ts";
import { GC_COLLECTION_BATCH_SIZE, GC_RUN_DOCUMENT_BYTES } from "../../GC/collectionLimits.ts";
import type { ObservedSourceChunk } from "./collector.chunks.ts";
import { parseRevisionIdentifier } from "../../../pouchdb/revisionIdentity.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isRecord } from "./deviceSummaryValidation.ts";
import type { GcCollectionPlan } from "../../GC/collection.types.ts";
import type { GcCollectorIO, GcDeletionIntentEntry } from "./collector.types.ts";
import type { GcDeletion } from "./generation.ts";

export type { GcDeletionIntentEntry } from "./collector.types.ts";

const INTENT_PROTOCOL = "livesync-gc-intent-v1";
const SETTLED_PROTOCOL = "livesync-gc-settled-v1";
const MARKER = /^[0-9a-f]{32}$/;
// A Vault-encrypted document base64-encodes its ciphertext. Reserve space for
// the encryption envelope and the document revision within the wire limit.
const GC_INTENT_JSON_BYTES = Math.floor((GC_RUN_DOCUMENT_BYTES * 3) / 4) - 4_096;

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
        entries.map(({ id, rev, marker, bodyDigest, losing }) =>
            losing === undefined ? [id, rev, marker, bodyDigest] : [id, rev, marker, bodyDigest, losing]
        )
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
            (value.version === 1 || value.version === 2) &&
            childRevision(plan.controlRevision, value.preparingRevision) &&
            Array.isArray(value.entries) &&
            value.entries.length <= plan.candidates.length
    );
    const available = new Map(plan.candidates.map(({ id, rev }) => [id, rev]));
    const markers = new Set<string>();
    const version = value.version;
    const entries = (value.entries as unknown[]).map((entry) => {
        requireEvidence(isRecord(entry) && hasOnlyKeys(entry, ["id", "rev", "marker", "bodyDigest", "losing"]));
        const { id, rev, marker, bodyDigest, losing } = entry;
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
        if (version === 1) {
            requireEvidence(losing === undefined);
            return { id, rev, marker, bodyDigest };
        }
        const permitted = readAuthorisedLosing(losing, rev);
        return { id, rev, marker, bodyDigest, losing: permitted };
    });
    const { preparingRevision, digest } = value;
    requireEvidence(typeof digest === "string" && digest === digestIntent(plan, preparingRevision, entries));
    return { preparingRevision, entries, digest };
}

function readAuthorisedLosing(value: unknown, source: string): string[] {
    requireEvidence(Array.isArray(value));
    const revisions: string[] = [];
    for (const revision of value as unknown[]) {
        requireEvidence(typeof revision === "string" && revision !== source && parseRevisionIdentifier(revision));
        revisions.push(revision);
    }
    requireEvidence(new Set(revisions).size === revisions.length);
    return revisions;
}

/** Authorise the source revision and the exact redundant live leaves observed before deletion. */
export function createGCDeletionEntry({ id, rev, data, losing }: ObservedSourceChunk): GcDeletionIntentEntry {
    return {
        id,
        rev,
        marker: crypto.randomUUID().replaceAll("-", ""),
        bodyDigest: gcSourceBodyDigest(data),
        losing: losing.map((chunk) => chunk.rev),
    };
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
    candidates: readonly GcDeletionIntentEntry[]
): Promise<GcDeletionIntent> {
    const _id = runDocumentId(INTENT_PROTOCOL, plan);
    const entries: GcDeletionIntentEntry[] = [];
    const document = { _id, version: 2, preparingRevision, entries, digest: "0".repeat(64) };
    const encoder = new TextEncoder();
    let bytes = encoder.encode(JSON.stringify(document)).byteLength;
    requireEvidence(bytes <= GC_INTENT_JSON_BYTES);
    for (const entry of candidates) {
        const size = encoder.encode(JSON.stringify(entry)).byteLength + (entries.length > 0 ? 1 : 0);
        if (bytes + size <= GC_INTENT_JSON_BYTES) {
            entries.push(entry);
            bytes += size;
        }
    }
    const digest = digestIntent(plan, preparingRevision, entries);
    return stageGcRunDocument(io, { ...document, digest }, (value) => {
        const verified = readIntent(value, plan, _id);
        requireEvidence(verified.digest === digest);
        return verified;
    });
}

function digestDeletionEntries(
    intent: GcDeletionIntent,
    through: number,
    deletions: readonly GcDeletion[],
    version: 1 | 2
): string {
    return digestEntries(
        version === 1 ? [SETTLED_PROTOCOL, intent.digest] : [SETTLED_PROTOCOL, intent.digest, through],
        deletions.map(({ id, rev }) => [id, rev])
    );
}

/** The journal covers a contiguous prefix of the authorised requests. */
export type GCDeletionProgress = { revision?: string; through: number; deletions: readonly GcDeletion[] };

function readSettled(value: unknown, id: string, intent: GcDeletionIntent): GCDeletionProgress {
    requireEvidence(
        isRecord(value) &&
            hasOnlyKeys(value, ["_id", "_rev", "version", "intentDigest", "through", "deletions", "digest"]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            (value.version === 1 || value.version === 2) &&
            value.intentDigest === intent.digest &&
            Array.isArray(value.deletions)
    );
    const through = value.version === 1 ? intent.entries.length : value.through;
    requireEvidence(
        typeof through === "number" &&
            Number.isSafeInteger(through) &&
            through >= 0 &&
            through <= intent.entries.length &&
            (through === intent.entries.length || through % GC_COLLECTION_BATCH_SIZE === 0) &&
            value.deletions.length <= through &&
            (value.version !== 1 || value.through === undefined)
    );
    const expected = new Map(intent.entries.slice(0, through).map(({ id, rev }) => [id, rev]));
    const deletions = (value.deletions as unknown[]).map((item) => {
        requireEvidence(isRecord(item) && hasOnlyKeys(item, ["id", "rev"]) && typeof item.id === "string");
        const { id, rev } = item;
        const parent = expected.get(id);
        requireEvidence(parent && childRevision(parent, rev));
        expected.delete(id);
        return { id, rev };
    });
    requireEvidence(value.digest === digestDeletionEntries(intent, through, deletions, value.version));
    return { revision: value._rev, through, deletions };
}

/** Reopen the last confirmed prefix. Missing progress means only the first request may be outstanding. */
export async function readGCDeletionProgress(
    io: Pick<GcRunDocuments, "readDocument">,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent
): Promise<GCDeletionProgress> {
    const id = runDocumentId(SETTLED_PROTOCOL, plan);
    const doc = await io.readDocument(id);
    return doc === undefined ? { through: 0, deletions: [] } : readSettled(doc, id, intent);
}

/** Commit the verified outcome before any later request can be issued. */
export async function writeGCDeletionProgress(
    io: GcRunDocuments,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    previous: GCDeletionProgress,
    through: number,
    page: readonly GcDeletion[]
): Promise<GCDeletionProgress> {
    const _id = runDocumentId(SETTLED_PROTOCOL, plan);
    const deletions = [...previous.deletions, ...page];
    const digest = digestDeletionEntries(intent, through, deletions, 2);
    const doc = {
        _id,
        ...(previous.revision ? { _rev: previous.revision } : {}),
        version: 2,
        intentDigest: intent.digest,
        through,
        deletions,
        digest,
    };
    requireEvidence(new TextEncoder().encode(JSON.stringify(doc)).byteLength <= GC_RUN_DOCUMENT_BYTES);
    const verify = async () => {
        const result = readSettled(await io.readDocument(_id), _id, intent);
        requireEvidence(digestDeletionEntries(intent, result.through, result.deletions, 2) === digest);
        return result;
    };
    io.checkActive?.();
    try {
        await io.writeDocument(doc);
    } catch (error) {
        try {
            return await verify();
        } catch {
            throw error;
        }
    }
    return verify();
}
