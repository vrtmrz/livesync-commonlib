import { EntryTypes, IDPrefixes, type EntryDoc } from "../common/types.ts";
import type { CHeader } from "../common/models/fileaccess.const.ts";
import { isChunk } from "../common/typeUtils.ts";
import type { DiagnosticDatabaseSource, DiagnosticDocumentLeaves } from "./types.ts";

export interface AgreementPoints {
    latest: string;
    previous?: string;
}

export interface FileRetentionEvidence {
    anchors: Set<string>;
    agreements: Map<string, AgreementPoints>;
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

type History = { rev: string; status: "available" | "missing" | "deleted" }[];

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

export function revisionGeneration(value: unknown): number | undefined {
    const match = typeof value === "string" && /^([1-9][0-9]*)-.+$/.exec(value);
    const generation = match ? Number(match[1]) : undefined;
    return Number.isSafeInteger(generation) ? generation : undefined;
}

function readHistory(document: EntryDoc): History | undefined {
    const history = (document as { _revs_info?: unknown })._revs_info;
    if (!Array.isArray(history) || history[0]?.rev !== document._rev || history[0].status === "missing") {
        return undefined;
    }
    const start = revisionGeneration(document._rev);
    if (
        start === undefined ||
        !history.every(
            (node, index) =>
                revisionGeneration(node?.rev) === start - index &&
                (node.status === "available" || node.status === "missing" || node.status === "deleted")
        )
    ) {
        return undefined;
    }
    return history as History;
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
    return { chunkIds: [], complete: tombstone || inlineLegacy || NON_CHUNK_RECORD_TYPES.has(fields.type) };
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

function retainAvailableHistory(needed: Set<string>, branch: History, through?: string): void {
    for (const { rev, status } of branch) {
        if (status !== "missing") {
            needed.add(rev);
        }
        if (rev === through) {
            break;
        }
    }
}

function retainConflictHistory(needed: Set<string>, heads: History[]): void {
    for (const [index, branch] of heads.entries()) {
        const available = new Set(branch.filter(({ status }) => status === "available").map(({ rev }) => rev));
        for (const other of heads.slice(index + 1)) {
            const ancestor = other.find(({ rev, status }) => status === "available" && available.has(rev));
            retainAvailableHistory(needed, branch, ancestor?.rev);
            retainAvailableHistory(needed, other, ancestor?.rev);
        }
    }
}

async function readExactRevision(
    source: DiagnosticDatabaseSource,
    id: string,
    revision: string,
    withHistory: boolean
): Promise<EntryDoc | undefined> {
    try {
        const document = await source.get(id, { rev: revision, ...(withHistory ? { revs_info: true } : {}) });
        if (document._id === id && document._rev === revision) {
            return document;
        }
    } catch {
        // Exact participant references may still supply this body.
    }
}

export async function inspectFileChunkReferences({
    source,
    id,
    leaves,
    evidence,
    participantCount,
    signal,
}: {
    source: DiagnosticDatabaseSource;
    id: string;
    leaves?: DiagnosticDocumentLeaves;
    evidence: FileRetentionEvidence;
    participantCount: number;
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

    const needed = new Set(evidence.anchors);
    for (const { latest, previous } of evidence.agreements.values()) {
        needed.add(latest);
        if (previous !== undefined) {
            needed.add(previous);
        }
    }

    const allBranches: History[] = [];
    const liveBranches: History[] = [];
    const readLeaves = new Map<string, EntryDoc | undefined>();
    const observedLiveLeaves: string[] = [];
    for (const revision of new Set(leaves?.revisions)) {
        if (signal?.aborted) {
            break;
        }
        const body = await readExactRevision(source, id, revision, true);
        readLeaves.set(revision, body);
        if (body && !body._deleted) {
            observedLiveLeaves.push(revision);
        }
        const history = body && readHistory(body);
        if (!history) {
            issues.push({ reason: "revision-history-unavailable", id, revision });
        } else {
            allBranches.push(history);
            if (!body?._deleted) {
                liveBranches.push(history);
            }
        }
        if (!body || !body._deleted || leaves?.deleted || needed.has(revision)) {
            needed.add(revision);
        }
    }

    if (leaves && readLeaves.size > 0 && [...readLeaves.values()].every((body) => body !== undefined)) {
        if (leaves.deleted !== (observedLiveLeaves.length === 0)) {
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
    for (const branch of retainedBranches) {
        retainAvailableHistory(needed, branch, commonPoint);
    }
    retainConflictHistory(needed, liveBranches);

    for (const revision of needed) {
        if (signal?.aborted) {
            break;
        }
        const body = readLeaves.has(revision)
            ? readLeaves.get(revision)
            : leaves && (await readExactRevision(source, id, revision, false));
        protect(revision, body);
    }
    return { chunkIds, issues, retainedAllHistory: !commonPoint && retainedBranches.length > 0 };
}
