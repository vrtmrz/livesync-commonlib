import { untilInspectionAborts } from "./inspectionSignal.ts";
import { isRecord } from "../common/utils.type.ts";
import type { EntryDoc } from "../common/types.ts";
import type { CHeader } from "../common/models/fileaccess.const.ts";
import { readMetadataChunkReferences } from "../common/metadataChunkReferences.ts";
import { isMetadataChunkId } from "../common/typeUtils.chunk.ts";
import { isTombstoneRevision } from "../common/utils.doc.ts";
import { matchesRevisionIdentity, parseRevisionIdentifier, readRevisionAncestry } from "../pouchdb/revisionIdentity.ts";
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

export function isChunkId(value: unknown): value is `${typeof CHeader}${string}` {
    return isMetadataChunkId(value);
}

/** Match a status row to its expected place in a single revision branch. */
function matchesHistoryEntry(node: unknown, generation: number, expectedRev?: string): boolean {
    if (!isRecord(node) || parseRevisionIdentifier(node.rev)?.generation !== generation) return false;
    if (expectedRev !== undefined && node.rev !== expectedRev) return false;
    return node.status === "available" || node.status === "missing" || node.status === "deleted";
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
    if (!Array.isArray(_revs_info) || (path && path.length !== _revs_info.length)) return undefined;
    const head = _revs_info[0];
    if (head?.rev !== document._rev || head.status === "missing") return undefined;
    const valid = _revs_info.every((node, index) =>
        matchesHistoryEntry(node, revision.generation - index, path?.[index])
    );
    return valid ? (_revs_info as History) : undefined;
}

export type MetadataReferenceReader = (document: EntryDoc) => ReturnType<typeof readMetadataChunkReferences>;

/** Compare a retained revision with the exact Chunk references witnessed by a participant. */
export function classifyProtectedRevisionReferences(
    id: string,
    revision: string,
    body: EntryDoc | undefined,
    exact: ReadonlySet<string> | undefined,
    readReferences: MetadataReferenceReader = readMetadataChunkReferences
): { chunkIds: string[]; issue?: FileRetentionIssue } {
    const references = body && readReferences(body);
    const chunkIds = references?.chunkIds ?? [];
    if (exact) {
        const read = new Set(chunkIds);
        if (
            [...read].some((chunkId) => !exact.has(chunkId)) ||
            (references?.complete && [...exact].some((chunkId) => !read.has(chunkId)))
        ) {
            return { chunkIds, issue: { reason: "inconsistent-evidence", id, revision } };
        }
    } else if (!references?.complete) {
        return { chunkIds, issue: { reason: body ? "unsupported-references" : "revision-unavailable", id, revision } };
    }
    return { chunkIds };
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

function selectAnchoredBranches(anchors: ReadonlySet<string>, heads: History[], allBranches: History[]) {
    const relevantBranches = [...heads];
    let anchorHistoryUnknown = false;
    for (const anchor of anchors) {
        const currentBranch = heads.find((branch) => branch.some(({ rev }) => rev === anchor));
        const anchoredBranches = currentBranch
            ? [currentBranch]
            : allBranches.filter((branch) => branch.some(({ rev }) => rev === anchor));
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
    return {
        anchorHistoryUnknown,
        relevantBranches,
        retainedBranches: anchorHistoryUnknown ? allBranches : relevantBranches,
    };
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
    if (!acceptLocalMissing || !isRecord(error)) return { kind: "unavailable" };
    if (error.status !== 404 || error.name !== "not_found" || error.message !== "missing") {
        return { kind: "unavailable" };
    }
    return { kind: "missing" };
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
            for (const rev of untilInspectionAborts(requested, signal)) {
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

type LeafRevisionObservation = {
    body: EntryDoc | undefined;
    history: History | undefined;
    isLive: boolean;
    required: boolean;
    issue: FileRetentionIssue | undefined;
};

type LeafHistoryObservation = {
    allBranches: History[];
    liveBranches: History[];
    required: Set<string>;
    issues: FileRetentionIssue[];
};

type BranchReadPlan = {
    commonPoint: string | undefined;
    liveBranches: History[];
    retainedBranches: History[];
    planned: Set<string>;
    required: Set<string>;
};

/** Describe the readable history and required evidence for one reported Leaf. */
export function classifyLeafRevision(
    id: string,
    revision: string,
    result: ExactRevisionRead | undefined,
    deletedLeaves: boolean
): LeafRevisionObservation {
    const body = result?.kind === "body" ? result.body : undefined;
    const tombstone = body ? isTombstoneRevision(body) : false;
    const history = body && readHistory(body);
    return {
        body,
        history,
        isLive: !!body && !tombstone,
        required: !body || !tombstone || deletedLeaves,
        issue: history ? undefined : { reason: "revision-history-unavailable", id, revision },
    };
}

function requiredRevisions(evidence: FileRetentionEvidence): Set<string> {
    const required = new Set([...evidence.anchors, ...evidence.protectedRevisions]);
    for (const { latest, previous } of evidence.agreements.values()) {
        required.add(latest);
        if (previous !== undefined) {
            required.add(previous);
        }
    }
    return required;
}

async function observeLeafHistory(
    id: string,
    leaves: DiagnosticDocumentLeaves | undefined,
    required: Set<string>,
    reader: ReturnType<typeof createExactRevisionReader>,
    signal?: AbortSignal
): Promise<LeafHistoryObservation> {
    const leafRevisions = new Set(leaves?.revisions);
    await reader.read(leafRevisions, true);

    const observed: LeafHistoryObservation = {
        allBranches: [],
        liveBranches: [],
        required,
        issues: [],
    };
    let observedLeaves = 0;
    let observedLiveLeaves = 0;
    for (const revision of untilInspectionAborts(leafRevisions, signal)) {
        const leaf = classifyLeafRevision(id, revision, reader.reads.get(revision), leaves?.deleted ?? false);
        if (leaf.body) {
            observedLeaves++;
        }
        if (leaf.isLive) {
            observedLiveLeaves++;
        }
        if (leaf.history) {
            observed.allBranches.push(leaf.history);
            if (leaf.isLive) {
                observed.liveBranches.push(leaf.history);
            }
        } else if (leaf.issue) {
            observed.issues.push(leaf.issue);
        }
        if (leaf.required) {
            observed.required.add(revision);
        }
    }

    if (leaves && observedLeaves > 0 && observedLeaves === leafRevisions.size) {
        if (leaves.deleted !== (observedLiveLeaves === 0)) {
            observed.issues.push({ reason: "revision-history-unavailable", id, revision: leaves.revisions[0] });
        }
    }
    return observed;
}

function planEvidenceBranchReads(
    evidence: FileRetentionEvidence,
    participantCount: number,
    deletedLeaves: boolean,
    observation: LeafHistoryObservation
): BranchReadPlan {
    const heads = deletedLeaves ? observation.allBranches : observation.liveBranches;
    const branchSelection = selectAnchoredBranches(evidence.anchors, heads, observation.allBranches);
    const commonPoint =
        branchSelection.anchorHistoryUnknown || observation.issues.length > 0
            ? undefined
            : latestCommonPoint(branchSelection.relevantBranches, evidence.agreements, participantCount);
    const retainedBranches = branchSelection.retainedBranches;
    const planned = new Set(observation.required);
    for (const branch of retainedBranches) {
        planBranchReads(planned, branch, commonPoint);
    }
    return {
        commonPoint,
        liveBranches: observation.liveBranches,
        retainedBranches,
        planned,
        required: observation.required,
    };
}

async function collectRequiredExactReferences({
    id,
    evidence,
    plan,
    reader,
    hasLeaves,
    readReferences,
    readMissingRevisionReferences,
    signal,
}: {
    id: string;
    evidence: FileRetentionEvidence;
    plan: BranchReadPlan;
    reader: ReturnType<typeof createExactRevisionReader>;
    hasLeaves: boolean;
    readReferences: MetadataReferenceReader;
    readMissingRevisionReferences?: MissingRevisionReferenceReader;
    signal?: AbortSignal;
}): Promise<{ chunkIds: Set<string>; issues: FileRetentionIssue[] }> {
    const chunkIds = new Set<string>();
    const issues: FileRetentionIssue[] = [];
    await reader.read(plan.planned);
    if (hasLeaves) {
        await retainConflictHistory(
            plan.liveBranches,
            plan.planned,
            plan.required,
            evidence.exactReferences,
            reader,
            signal
        );
        await reader.read(readMissingRevisionReferences ? new Set([...plan.planned, ...plan.required]) : plan.planned);
    }

    for (const revision of untilInspectionAborts(new Set([...plan.planned, ...plan.required]), signal)) {
        const result = reader.reads.get(revision);
        if (result?.kind === "missing") {
            if (!plan.required.has(revision)) {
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
        const protectedRevision = classifyProtectedRevisionReferences(
            id,
            revision,
            result?.kind === "body" ? result.body : undefined,
            evidence.exactReferences.get(revision),
            readReferences
        );
        for (const chunkId of protectedRevision.chunkIds) {
            chunkIds.add(chunkId);
        }
        if (protectedRevision.issue) {
            issues.push(protectedRevision.issue);
        }
    }
    return { chunkIds, issues };
}

export async function inspectFileChunkReferences({
    source,
    id,
    leaves,
    evidence,
    participantCount,
    readReferences,
    readMissingRevisionReferences,
    signal,
}: {
    source: DiagnosticDatabaseSource;
    id: string;
    leaves?: DiagnosticDocumentLeaves;
    evidence: FileRetentionEvidence;
    participantCount: number;
    readReferences: MetadataReferenceReader;
    readMissingRevisionReferences?: MissingRevisionReferenceReader;
    signal?: AbortSignal;
}): Promise<{ chunkIds: Set<string>; issues: FileRetentionIssue[]; retainedAllHistory: boolean }> {
    const required = requiredRevisions(evidence);
    const reader = createExactRevisionReader(source, id, signal);
    const leafHistory = await observeLeafHistory(id, leaves, required, reader, signal);
    const branchReadPlan = planEvidenceBranchReads(evidence, participantCount, leaves?.deleted ?? false, leafHistory);
    const references = await collectRequiredExactReferences({
        id,
        evidence,
        plan: branchReadPlan,
        reader,
        hasLeaves: leaves !== undefined,
        readReferences,
        readMissingRevisionReferences,
        signal,
    });
    return {
        chunkIds: references.chunkIds,
        issues: [...leafHistory.issues, ...references.issues],
        retainedAllHistory: !branchReadPlan.commonPoint && branchReadPlan.retainedBranches.length > 0,
    };
}
