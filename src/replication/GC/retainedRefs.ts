import { documentReadBatches, iterateBulkGetDocs } from "@lib/pouchdb/batchedReads.ts";
import type { TextCodec } from "@lib/common/TextCodec.ts";
import type { DocumentID } from "@lib/common/types.ts";
import { isDocumentId, readMetadataChunkIds, type MetadataRevisionFields } from "@lib/common/utils.doc.ts";
import { GCStateError } from "./errors.ts";
import { handlers } from "@lib/services/lib/HandlerUtils.ts";
import type { GCDeviceIdentity } from "./localGenerationState.ts";

/** A Metadata document identifier and its exact retained revision. */
export interface GCMetadataRef {
    id: DocumentID;
    rev: string;
}

/** The database and membership snapshot used to resolve retention roots for a collection. */
export interface GCRetainedRefRequest {
    local: PouchDB.Database;
    remote: PouchDB.Database;
    remoteId: string;
    members: readonly GCDeviceIdentity[];
    remoteConflictIds?: ReadonlyArray<string>;
    encrypted: boolean;
    pinCodec: TextCodec;
}

/** Retention roots from one contributor, together with its required coverage. */
export interface GCRetainedRefContribution {
    source: string;
    requirement: "required" | "best-effort";
    coverage: "complete" | "partial";
    metadataRefs?: readonly GCMetadataRef[];
    chunkIds?: readonly DocumentID[];
}

/** Dispatch the retention request to the host's registered contributors. */
export interface GCRetainedRefCollector {
    /** Collect the independent retention results, preserving individual contributor failures. */
    collectGCRetainedRefs(request: GCRetainedRefRequest): Promise<(GCRetainedRefContribution | Error)[]>;
}

const GC_REQUIRED_REF_SOURCES = ["summary-pins", "unsent-local"] as const;

/** Only a valid Metadata document ID and a concrete revision identify a retained read. */
export function isGCMetadataRef(value: unknown): value is GCMetadataRef {
    // External documents are untyped until both address components have been checked.
    if (typeof value !== "object" || value === null) return false;
    if (!("id" in value) || !isDocumentId(value.id)) return false;
    if (!("rev" in value) || typeof value.rev !== "string") return false;
    return /^[1-9]\d*-[^\s]+$/.test(value.rev);
}

/**
 * Identify a retained document revision using a printable key.
 * @param ref - The document ID and revision. The revision must contain no whitespace.
 * @returns The revision followed by a space and the full document ID.
 */
export function gcMetadataRefKey({ id, rev }: { id: string; rev: string }): string {
    // A valid revision never contains spaces. A document ID may contain them.
    return `${rev} ${id}`;
}

/** Read only the ranges that can contain Metadata and control documents. */
export async function readGCMetadataRows(database: PouchDB.Database) {
    // The two ranges exclude the entire h: namespace before PouchDB reads document bodies.
    const options = { include_docs: true, conflicts: true };
    const [before, after] = await Promise.all([
        database.allDocs<MetadataRevisionFields>({ ...options, endkey: "h:", inclusive_end: false }),
        database.allDocs<MetadataRevisionFields>({ ...options, startkey: "h;" }),
    ]);
    return [...before.rows, ...after.rows];
}

type PendingRef = { ref: GCMetadataRef; required: boolean };

/** Require complete coverage before trusting any collection candidate. */
function validateContributors(
    results: readonly (GCRetainedRefContribution | Error)[]
): { contribution: GCRetainedRefContribution; required: boolean }[] {
    const complete = new Set<string>();
    const validated: { contribution: GCRetainedRefContribution; required: boolean }[] = [];
    for (const contribution of results) {
        if (contribution instanceof Error) {
            throw contribution;
        }
        const required = contribution.requirement === "required" || GC_REQUIRED_REF_SOURCES.some((source) => source === contribution.source);
        if (required && contribution.coverage !== "complete") {
            throw new GCStateError(`Incomplete Coordinated GC coverage from ${contribution.source}.`);
        }
        if (required) {
            complete.add(contribution.source);
        }
        validated.push({ contribution, required });
    }
    for (const source of GC_REQUIRED_REF_SOURCES) {
        if (!complete.has(source)) {
            throw new GCStateError(`Missing Coordinated GC contribution from ${source}.`);
        }
    }
    return validated;
}

/** Merge Metadata references from one contributor, preserving required coverage on duplicates. */
function mergePendingRefs(
    refs: Map<string, PendingRef>,
    contribution: GCRetainedRefContribution,
    required: boolean,
    alreadyResolved: ReadonlySet<string>
): void {
    for (const ref of contribution.metadataRefs ?? []) {
        if (!isGCMetadataRef(ref)) {
            if (required) {
                throw new GCStateError("Invalid Metadata reference required for Coordinated GC.");
            }
            continue;
        }
        const key = gcMetadataRefKey(ref);
        if (!alreadyResolved.has(key)) {
            refs.set(key, { ref, required: required || refs.get(key)?.required === true });
        }
    }
}

/** Only references not already protected by the live scan require a bulk read. */
function extractPendingRefs(
    contributions: ReturnType<typeof validateContributors>,
    alreadyResolved: ReadonlySet<string>,
    chunks: Set<DocumentID>
): PendingRef[] {
    const refs = new Map<string, PendingRef>();
    for (const { contribution, required } of contributions) {
        for (const id of contribution.chunkIds ?? []) {
            chunks.add(id);
        }
        mergePendingRefs(refs, contribution, required, alreadyResolved);
    }
    return [...refs.values()];
}

/** Ignore a failed batch read only when every ref in it is best-effort. */
async function resolveRetainedBatch(remote: PouchDB.Database, batch: readonly PendingRef[]) {
    try {
        const resolved = new Map<string, DocumentID[]>();
        for await (const doc of iterateBulkGetDocs<MetadataRevisionFields>(remote, batch.map(({ ref }) => ref))) {
            const children = readMetadataChunkIds(doc);
            if (children) {
                resolved.set(gcMetadataRefKey({ id: doc._id, rev: doc._rev }), children);
            }
        }
        return resolved;
    } catch (error) {
        if (batch.some(({ required }) => required)) {
            throw error;
        }
        return new Map<string, DocumentID[]>();
    }
}

/** Resolve Metadata in bounded reads and protect its referenced Chunks. */
async function protectBatchedRefs(remote: PouchDB.Database, pending: PendingRef[], chunks: Set<DocumentID>) {
    for (const batch of documentReadBatches(pending)) {
        const resolved = await resolveRetainedBatch(remote, batch);
        for (const { ref, required } of batch) {
            const children = resolved.get(gcMetadataRefKey(ref));
            if (!children && required) {
                throw new GCStateError("Could not resolve a Metadata revision required for Coordinated GC.");
            }
            for (const id of children ?? []) {
                chunks.add(id);
            }
        }
    }
}

/**
 * Resolve all established retention sources before choosing any deletion candidates.
 * @param replication - The contributors for this host.
 * @param request - The local and remote state to protect.
 * @param alreadyResolved - Revisions whose Chunks the caller has already protected.
 * @returns The Chunks protected by the contributors.
 */
export async function collectGCProtectedChunks(
    replication: GCRetainedRefCollector,
    request: GCRetainedRefRequest,
    alreadyResolved: ReadonlySet<string> = new Set()
): Promise<Set<DocumentID>> {
    const contributions = validateContributors(await replication.collectGCRetainedRefs(request));
    const chunks = new Set<DocumentID>();
    const pending = extractPendingRefs(contributions, alreadyResolved, chunks);
    await protectBatchedRefs(request.remote, pending, chunks);
    return chunks;
}

/** Give each host independently composed protection contributions. */
export function createGCRetainedRefContributors() {
    return { collectGCRetainedRefs: handlers<GCRetainedRefCollector>().dispatchParallel("collectGCRetainedRefs") };
}
