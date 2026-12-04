import { untilInspectionAborts } from "./inspectionSignal.ts";
import { readMetadataChunkReferences } from "../common/metadataChunkReferences.ts";
import { parseRevisionIdentifier } from "../pouchdb/revisionIdentity.ts";
import {
    inspectFileChunkReferences,
    isChunkId,
    type AgreementPoints,
    type FileRetentionEvidence,
    type FileRetentionIssue,
    type MissingRevisionReferenceReader,
    type MetadataReferenceReader,
} from "./chunkCandidateHistory.ts";
import { isDiagnosticSequence } from "./documentLeaves.ts";
import type { DiagnosticDatabaseSource, DiagnosticDocumentLeaves, DiagnosticStatus } from "./types.ts";

export interface ChunkCandidateFileEvidence {
    id: string;
    anchor?: string;
    /** Points already verified against the same membership by this observer. */
    agreements?: AgreementPoints;
    /** Exact revisions to protect, with optional complete references when known to a device. */
    revisions?: readonly { revision: string; chunkIds?: readonly string[] }[];
}

export interface ChunkCandidateParticipant {
    id: string;
    /** Omitted when the participant's evidence is unavailable. */
    evidence?: {
        coverage: { status: "complete" } | { status: "partial"; possibleChunkIds?: readonly string[] };
        files: readonly ChunkCandidateFileEvidence[];
        /** References from unsent saves, in-flight writes, or publication with an uncertain outcome. */
        pendingChunkIds?: readonly string[];
    };
}

export interface ChunkCandidateOptions {
    source: DiagnosticDatabaseSource;
    /** The caller supplies the verified roster and evidence for this remote and enrolment. Omit for an unknown roster. */
    participants?: readonly ChunkCandidateParticipant[];
    /** Read verified complete references for a required revision confirmed missing on the source. */
    readMissingRevisionReferences?: MissingRevisionReferenceReader;
    /** Code-unit ordering of Chunk IDs. Metadata is inspected across the entire source. */
    range?: { startInclusive?: string; endExclusive?: string };
    signal?: AbortSignal;
}

export type ChunkCandidateIssue =
    | FileRetentionIssue
    | { reason: "participant-coverage"; participant?: string; scope: "all" | "bounded" }
    | { reason: "source-unavailable" | "source-changed" };

export interface ChunkCandidateResult {
    status: DiagnosticStatus;
    protected: string[];
    candidates: string[];
    held: string[];
    coverage: {
        enumerationComplete: boolean;
        documentsInspected: number;
        documentsRetainingAllAvailableHistory: number;
        changedDuringRun: boolean;
    };
    issues: ChunkCandidateIssue[];
}

function emptyFileEvidence(): FileRetentionEvidence {
    return { anchors: new Set(), agreements: new Map(), protectedRevisions: new Set(), exactReferences: new Map() };
}

function collectParticipantEvidence(participants: ChunkCandidateOptions["participants"]) {
    const files = new Map<string, FileRetentionEvidence>();
    const protectedIds = new Set<string>();
    const heldIds = new Set<string>();
    const issues: ChunkCandidateIssue[] = [];
    let holdAll = false;
    const markCoverage = (participant?: string, possibleChunkIds?: readonly string[]) => {
        const bounded = possibleChunkIds !== undefined && possibleChunkIds.every(isChunkId);
        issues.push({ reason: "participant-coverage", participant, scope: bounded ? "bounded" : "all" });
        if (bounded) {
            for (const chunkId of possibleChunkIds) {
                heldIds.add(chunkId);
            }
        } else {
            holdAll = true;
        }
    };
    if (!participants) {
        markCoverage();
    }
    const roster = new Set<string>();
    for (const { id, evidence } of participants ?? []) {
        if (roster.has(id)) {
            markCoverage(id);
        }
        roster.add(id);
        if (!evidence) {
            markCoverage(id);
            continue;
        }
        if (evidence.coverage.status === "partial") {
            markCoverage(id, evidence.coverage.possibleChunkIds);
        }
        const pending = evidence.pendingChunkIds ?? [];
        for (const chunkId of pending.filter(isChunkId)) {
            protectedIds.add(chunkId);
        }
        if (!pending.every(isChunkId)) {
            markCoverage(id);
        }
        const reportedFiles = new Set<string>();
        for (const file of evidence.files) {
            if (reportedFiles.has(file.id)) {
                markCoverage(id);
            }
            reportedFiles.add(file.id);
            const indexed = files.get(file.id) ?? emptyFileEvidence();
            files.set(file.id, indexed);
            if (file.anchor !== undefined) {
                indexed.anchors.add(file.anchor);
            }
            if (file.agreements) {
                indexed.agreements.set(id, file.agreements);
            }
            for (const { revision, chunkIds } of file.revisions ?? []) {
                const known = chunkIds?.filter(isChunkId) ?? [];
                for (const chunkId of known) {
                    protectedIds.add(chunkId);
                }
                if (!parseRevisionIdentifier(revision)) {
                    markCoverage(id);
                    continue;
                }
                indexed.protectedRevisions.add(revision);
                if (chunkIds === undefined) {
                    continue;
                }
                if (known.length !== chunkIds.length) {
                    markCoverage(id);
                    continue;
                }
                const previous = indexed.exactReferences.get(revision);
                const current = new Set(known);
                if (previous && (previous.size !== current.size || !known.every((chunkId) => previous.has(chunkId)))) {
                    issues.push({ reason: "inconsistent-evidence", id: file.id, revision });
                    holdAll = true;
                } else {
                    indexed.exactReferences.set(revision, current);
                }
            }
        }
    }
    return { files, protectedIds, heldIds, issues, holdAll, participantCount: roster.size };
}

type DiagnosticSourceInfo = Awaited<ReturnType<DiagnosticDatabaseSource["info"]>>;

async function readSourceInfo(source: DiagnosticDatabaseSource): Promise<DiagnosticSourceInfo | undefined> {
    try {
        const info = await source.info();
        if (
            isDiagnosticSequence(info.update_seq) &&
            (info.purge_seq === undefined || isDiagnosticSequence(info.purge_seq))
        ) {
            return info;
        }
    } catch {
        // Without comparable source evidence, unprotected IDs remain held.
    }
}

function inRange(id: string, range: ChunkCandidateOptions["range"]): boolean {
    return (
        (range?.startInclusive === undefined || id >= range.startInclusive) &&
        (range?.endExclusive === undefined || id < range.endExclusive)
    );
}

/** Estimate protection and candidates for GC V4 (Coordinated GC) from read-only evidence. */
export async function inspectChunkCandidates(
    {
        source,
        participants,
        readMissingRevisionReferences,
        range,
        signal,
    }: ChunkCandidateOptions,
    readReferences: MetadataReferenceReader = readMetadataChunkReferences
): Promise<ChunkCandidateResult> {
    const { files, protectedIds, heldIds, issues, holdAll, participantCount } =
        collectParticipantEvidence(participants);
    const liveChunks = new Set<string>();
    const coverage = {
        enumerationComplete: false,
        documentsInspected: 0,
        documentsRetainingAllAvailableHistory: 0,
        changedDuringRun: false,
    };
    let unboundedUncertainty = holdAll;
    const inspectFile = async (id: string, leaves?: DiagnosticDocumentLeaves) => {
        const result = await inspectFileChunkReferences({
            source,
            id,
            leaves,
            evidence: files.get(id) ?? emptyFileEvidence(),
            participantCount,
            readReferences,
            readMissingRevisionReferences,
            signal,
        });
        files.delete(id);
        if (leaves) {
            coverage.documentsInspected++;
        }
        if (result.retainedAllHistory) {
            coverage.documentsRetainingAllAvailableHistory++;
        }
        for (const chunkId of result.chunkIds) {
            protectedIds.add(chunkId);
        }
        if (result.issues.length) {
            unboundedUncertainty = true;
            issues.push(...result.issues);
        }
    };

    if (!signal?.aborted) {
        const start = await readSourceInfo(source);
        try {
            if (!source.enumerateLeaves) {
                throw new Error("Leaf enumeration unavailable");
            }
            for await (const leaves of source.enumerateLeaves()) {
                if (signal?.aborted) {
                    break;
                }
                const { id, deleted } = leaves;
                if (isChunkId(id)) {
                    if (!deleted && inRange(id, range)) {
                        liveChunks.add(id);
                    }
                } else if (!id.startsWith("_design/") && !id.startsWith("_local/")) {
                    await inspectFile(id, leaves);
                }
            }
            coverage.enumerationComplete = !signal?.aborted;
        } catch {
            coverage.enumerationComplete = false;
        }
        for (const id of untilInspectionAborts(files.keys(), signal)) {
            await inspectFile(id);
        }
        if (!signal?.aborted) {
            const end = await readSourceInfo(source);
            if (!start || !end || !coverage.enumerationComplete) {
                issues.push({ reason: "source-unavailable" });
                unboundedUncertainty = true;
            }
            if (
                start &&
                end &&
                (start.update_seq !== end.update_seq ||
                    start.purge_seq !== end.purge_seq ||
                    start.doc_count !== end.doc_count)
            ) {
                coverage.changedDuringRun = true;
                issues.push({ reason: "source-changed" });
                unboundedUncertainty = true;
            }
        }
    }

    const status: DiagnosticStatus = signal?.aborted
        ? "cancelled"
        : !coverage.enumerationComplete && coverage.documentsInspected === 0 && liveChunks.size === 0
          ? "failed"
          : issues.length > 0
            ? "partial"
            : "complete";
    const result: ChunkCandidateResult = { status, protected: [], candidates: [], held: [], coverage, issues };
    for (const id of [...liveChunks].sort()) {
        if (protectedIds.has(id)) {
            result.protected.push(id);
        } else if (unboundedUncertainty || status === "cancelled" || heldIds.has(id)) {
            result.held.push(id);
        } else {
            result.candidates.push(id);
        }
    }
    return result;
}
