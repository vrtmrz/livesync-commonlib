import { EntryTypes, IDPrefixes, type EntryDoc } from "../common/types.ts";
import type { CHeader } from "../common/models/fileaccess.const.ts";
import { isChunk } from "../common/typeUtils.ts";
import { isTombstoneRevision } from "../common/utils.doc.ts";
import { matchesRevisionIdentity, parseRevisionIdentifier, readRevisionAncestry } from "../pouchdb/revisionIdentity.ts";
import { isDeviceAgreementControlDocument } from "../replication/couchdb/deviceAgreementAuthority.ts";
import { DiagnosticReadError, type DiagnosticDatabaseSource, type DiagnosticDocumentLeaves } from "./types.ts";

export interface AgreementPoints {
    latest: string;
    previous?: string;
}

export interface FileRetentionEvidence {
    anchors: Set<string>;
    agreements: Map<string, AgreementPoints>;
    protectedRevisions: Set<string>;
    exactReferences: Map<string, Set<string>>;
}

export interface FileRetentionIssue {
    reason:
        | "revision-unavailable"
        | "revision-history-unavailable"
        | "unsupported-references"
        | "inconsistent-evidence";
    id: string;
    revision: string;
}

export type MissingRevisionReferenceReader = (id: string, revision: string) => Promise<readonly string[] | undefined>;

type HistoryStatus = "available" | "missing" | "deleted" | "unknown";
type History = { rev: string; status: HistoryStatus }[];

type ExactRevisionRead = { kind: "body"; body: EntryDoc } | { kind: "missing" } | { kind: "unavailable" };

const NON_CHUNK_RECORD_TYPES = new Set<unknown>([
    EntryTypes.CHUNK,
    EntryTypes.CHUNK_PACK,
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

export function isChunkId(value: unknown): value is `${typeof CHeader}${string}` {
    return typeof value === "string" && value.length > IDPrefixes.Chunk.length && isChunk(value);
}

function readHistory(document: EntryDoc): History | undefined {
    const revision = parseRevisionIdentifier(document._rev);
    if (!revision) return undefined;
    const { _revisions, _revs_info } = document as { _revisions?: unknown; _revs_info?: unknown };
    const hashes = readRevisionAncestry(_revisions, revision);
    if (_revisions !== undefined && !hashes) return undefined;
    const path = hashes?.map((hash, index) => `${revision.generation - index}-${hash}`);
    if (path && !path.every(parseRevisionIdentifier)) return undefined;

    if (_revs_info === undefined) {
        // A CouchDB revision path identifies the ancestors without reporting which bodies remain.
        return path?.map((rev) => ({ rev, status: "unknown" }));
    }
    if (
        !Array.isArray(_revs_info) ||
        _revs_info[0]?.rev !== document._rev ||
        _revs_info[0].status === "missing" ||
        (path && path.length !== _revs_info.length) ||
        !_revs_info.every(
            (node, index) =>
                parseRevisionIdentifier(node?.rev)?.generation === revision.generation - index &&
                (!path || node.rev === path[index]) &&
                (node.status === "available" || node.status === "missing" || node.status === "deleted")
        )
    ) {
        return undefined;
    }
    return _revs_info as History;
}

function readReferences(document: EntryDoc): { chunkIds: string[]; complete: boolean } {
    const fields = document as unknown as Record<string, unknown>;
    if ("children" in fields) {
        const chunkIds = Array.isArray(fields.children) ? fields.children.filter(isChunkId) : [];
        return { chunkIds, complete: Array.isArray(fields.children) && fields.children.length === chunkIds.length };
    }
    const tombstone = document._deleted === true && Object.keys(document).every((key) => TOMBSTONE_FIELDS.has(key));
    const inlineLegacy =
        (fields.type === undefined || fields.type === EntryTypes.NOTE_LEGACY) &&
        (typeof fields.data === "string" ||
            (Array.isArray(fields.data) && fields.data.every((part) => typeof part === "string")));
    return {
        chunkIds: [],
        complete:
            tombstone ||
            inlineLegacy ||
            NON_CHUNK_RECORD_TYPES.has(fields.type) ||
            isDeviceAgreementControlDocument(fields),
    };
}

function latestCommonPoint(
    branches: History[],
    agreements: Map<string, AgreementPoints>,
    participantCount: number
): string | undefined {
    if (agreements.size === 0 || agreements.size !== participantCount) {
        return undefined;
    }
    const points = [...agreements.values()];
    const proof = branches.find((branch) => {
        const indexByRevision = new Map(branch.map(({ rev }, index) => [rev, index]));
        return points.every(({ latest, previous }) => {
            const latestIndex = indexByRevision.get(latest);
            const previousIndex = previous === undefined ? undefined : indexByRevision.get(previous);
            return latestIndex !== undefined && previousIndex !== undefined && latestIndex < previousIndex;
        });
    });
    if (!proof) {
        return undefined;
    }
    const latestPoints = new Set(points.map(({ latest }) => latest));
    return proof.find(
        ({ rev }) => latestPoints.has(rev) && branches.every((branch) => branch.some((node) => node.rev === rev))
    )?.rev;
}

function planBranchReads(revisions: Set<string>, branch: History, through?: string): void {
    for (const { rev, status } of branch) {
        if (status !== "missing") {
            revisions.add(rev);
        }
        if (rev === through) {
            break;
        }
    }
}

function classifyExactBody(document: EntryDoc, id: string, rev: string): ExactRevisionRead {
    if (
        matchesRevisionIdentity(document, { id, rev }) &&
        (document._deleted === undefined || typeof document._deleted === "boolean")
    ) {
        return { kind: "body", body: document };
    }
    return { kind: "unavailable" };
}

function classifyExactError(error: unknown, acceptLocalMissing = false): ExactRevisionRead {
    if (error instanceof DiagnosticReadError) {
        return { kind: error.missing ? "missing" : "unavailable" };
    }
    if (
        acceptLocalMissing &&
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        error.status === 404 &&
        "name" in error &&
        error.name === "not_found" &&
        "message" in error &&
        error.message === "missing"
    ) {
        return { kind: "missing" };
    }
    return { kind: "unavailable" };
}

function createExactRevisionReader(source: DiagnosticDatabaseSource, id: string, signal?: AbortSignal) {
    const reads = new Map<string, ExactRevisionRead>();
    const read = async (revisions: Iterable<string>, withHistory = false) => {
        const requested = [...revisions].filter((rev) => !reads.has(rev));
        if (requested.length === 0 || signal?.aborted) return;
        if (source.getRevisions) {
            try {
                const results = await source.getRevisions(requested.map((rev) => ({ id, rev })));
                if (results.length === requested.length) {
                    for (const [index, rev] of requested.entries()) {
                        const result = results[index];
                        if (result?.id !== id || result.rev !== rev) continue;
                        const read =
                            result.document === undefined
                                ? classifyExactError(result.error)
                                : classifyExactBody(result.document, id, rev);
                        reads.set(rev, read);
                    }
                }
            } catch {
                // An unsuccessful batch gives no exact evidence about any unreturned revision.
            }
            for (const rev of requested) {
                if (!reads.has(rev)) reads.set(rev, { kind: "unavailable" });
            }
        } else {
            for (const rev of requested) {
                if (signal?.aborted) break;
                try {
                    const document = await source.get(id, {
                        rev,
                        ...(withHistory ? { revs: true, revs_info: true } : {}),
                    });
                    reads.set(rev, classifyExactBody(document, id, rev));
                } catch (error) {
                    reads.set(rev, classifyExactError(error, true));
                }
            }
        }
    };
    return { reads, read };
}

async function findConflictBase(
    commonAncestors: History,
    required: Set<string>,
    exactReferences: FileRetentionEvidence["exactReferences"],
    reader: ReturnType<typeof createExactRevisionReader>,
    signal?: AbortSignal
): Promise<string | undefined> {
    let nearestMissing: string | undefined;
    let hasExactEvidence = false;
    for (const { rev, status } of commonAncestors) {
        if (signal?.aborted) return;
        if (!reader.reads.has(rev) && status !== "missing") {
            // A base can be older than the retained agreement range. Stop reading at the first usable one.
            await reader.read([rev]);
        }
        const result = reader.reads.get(rev);
        if (result?.kind === "body") {
            if (isTombstoneRevision(result.body)) continue;
            return rev;
        }
        if (result?.kind === "unavailable") {
            required.add(rev);
        } else {
            nearestMissing ??= rev;
        }
        hasExactEvidence ||= exactReferences.has(rev);
    }
    if (nearestMissing && !hasExactEvidence) required.add(nearestMissing);
}

async function retainConflictHistory(
    liveBranches: History[],
    planned: Set<string>,
    required: Set<string>,
    exactReferences: FileRetentionEvidence["exactReferences"],
    reader: ReturnType<typeof createExactRevisionReader>,
    signal?: AbortSignal
): Promise<void> {
    for (const [index, branch] of liveBranches.entries()) {
        const byRevision = new Map(branch.map((node) => [node.rev, node.status]));
        for (const other of liveBranches.slice(index + 1)) {
            const commonAncestors: History = [];
            for (const { rev, status } of other) {
                const branchStatus = byRevision.get(rev);
                if (branchStatus === undefined || branchStatus === "deleted" || status === "deleted") continue;
                commonAncestors.push({ rev, status: branchStatus === "missing" ? "missing" : status });
            }
            const base = await findConflictBase(commonAncestors, required, exactReferences, reader, signal);
            planBranchReads(planned, branch, base);
            planBranchReads(planned, other, base);
        }
    }
}

async function readVerifiedReferences(read: MissingRevisionReferenceReader, id: string, revision: string) {
    try {
        const references = await read(id, revision);
        if (!Array.isArray(references)) {
            return;
        }
        const chunkIds = [...references];
        if (chunkIds.every(isChunkId)) {
            return chunkIds;
        }
    } catch {
        // Unavailable exact references leave the revision's required coverage unknown.
    }
}

export async function inspectFileChunkReferences({
    source,
    id,
    leaves,
    evidence,
    participantCount,
    readMissingRevisionReferences,
    signal,
}: {
    source: DiagnosticDatabaseSource;
    id: string;
    leaves?: DiagnosticDocumentLeaves;
    evidence: FileRetentionEvidence;
    participantCount: number;
    readMissingRevisionReferences?: MissingRevisionReferenceReader;
    signal?: AbortSignal;
}): Promise<{ chunkIds: Set<string>; issues: FileRetentionIssue[]; retainedAllHistory: boolean }> {
    const issues: FileRetentionIssue[] = [];
    const chunkIds = new Set<string>();
    const protect = (revision: string, body: EntryDoc | undefined) => {
        const exact = evidence.exactReferences.get(revision);
        const references = body && readReferences(body);
        for (const chunkId of references?.chunkIds ?? []) {
            chunkIds.add(chunkId);
        }
        if (exact) {
            const read = new Set(references?.chunkIds);
            if (
                [...read].some((chunkId) => !exact.has(chunkId)) ||
                (references?.complete && [...exact].some((chunkId) => !read.has(chunkId)))
            ) {
                issues.push({ reason: "inconsistent-evidence", id, revision });
            }
        } else if (!references?.complete) {
            issues.push({ reason: body ? "unsupported-references" : "revision-unavailable", id, revision });
        }
    };

    const needed = new Set([...evidence.anchors, ...evidence.protectedRevisions]);
    for (const { latest, previous } of evidence.agreements.values()) {
        needed.add(latest);
        if (previous !== undefined) {
            needed.add(previous);
        }
    }

    const allBranches: History[] = [];
    const liveBranches: History[] = [];
    const reader = createExactRevisionReader(source, id, signal);
    const leafRevisions = new Set(leaves?.revisions);
    await reader.read(leafRevisions, true);
    let observedLeaves = 0;
    let observedLiveLeaves = 0;
    for (const revision of leafRevisions) {
        if (signal?.aborted) {
            break;
        }
        const result = reader.reads.get(revision);
        const body = result?.kind === "body" ? result.body : undefined;
        if (body) {
            observedLeaves++;
            if (!isTombstoneRevision(body)) observedLiveLeaves++;
        }
        const history = body && readHistory(body);
        if (!history) {
            issues.push({ reason: "revision-history-unavailable", id, revision });
        } else {
            allBranches.push(history);
            if (body && !isTombstoneRevision(body)) {
                liveBranches.push(history);
            }
        }
        if (!body || !isTombstoneRevision(body) || leaves?.deleted) {
            needed.add(revision);
        }
    }

    if (leaves && observedLeaves > 0 && observedLeaves === leafRevisions.size) {
        if (leaves.deleted !== (observedLiveLeaves === 0)) {
            issues.push({ reason: "revision-history-unavailable", id, revision: leaves.revisions[0] });
        }
    }
    const heads = leaves?.deleted ? allBranches : liveBranches;
    const relevantBranches = [...heads];
    let anchorHistoryUnknown = false;
    for (const anchor of evidence.anchors) {
        const containsAnchor = (branch: History) => branch.some(({ rev }) => rev === anchor);
        const currentBranch = heads.find(containsAnchor);
        const anchoredBranches = currentBranch ? [currentBranch] : allBranches.filter(containsAnchor);
        if (anchoredBranches.length === 0) {
            anchorHistoryUnknown = true;
            continue;
        }
        if (!currentBranch) {
            relevantBranches.push(...anchoredBranches);
        }
        const branch = anchoredBranches[0];
        relevantBranches.push(branch.slice(branch.findIndex(({ rev }) => rev === anchor)));
    }
    const commonPoint =
        anchorHistoryUnknown || issues.length > 0
            ? undefined
            : latestCommonPoint(relevantBranches, evidence.agreements, participantCount);
    const retainedBranches = anchorHistoryUnknown ? allBranches : relevantBranches;
    const planned = new Set(needed);
    for (const branch of retainedBranches) {
        planBranchReads(planned, branch, commonPoint);
    }
    await reader.read(planned);
    if (leaves) {
        await retainConflictHistory(liveBranches, planned, needed, evidence.exactReferences, reader, signal);
        await reader.read(readMissingRevisionReferences ? new Set([...planned, ...needed]) : planned);
    }

    for (const revision of new Set([...planned, ...needed])) {
        if (signal?.aborted) break;
        const result = reader.reads.get(revision);
        if (result?.kind === "missing") {
            if (!needed.has(revision)) {
                continue;
            }
            if (
                readMissingRevisionReferences &&
                !evidence.exactReferences.has(revision) &&
                parseRevisionIdentifier(revision)
            ) {
                const references = await readVerifiedReferences(readMissingRevisionReferences, id, revision);
                if (references !== undefined) {
                    for (const chunkId of references) {
                        chunkIds.add(chunkId);
                    }
                    continue;
                }
            }
        }
        protect(revision, result?.kind === "body" ? result.body : undefined);
    }
    return { chunkIds, issues, retainedAllHistory: !commonPoint && retainedBranches.length > 0 };
}
