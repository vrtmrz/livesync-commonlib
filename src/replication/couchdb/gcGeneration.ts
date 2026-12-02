import { CHeader } from "../../common/models/fileaccess.const.ts";
import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
} from "./deviceSummaryValidation.ts";

const RESULT_PROTOCOL = "livesync-gc-result-v1";
const MAX_RESULT_PAGES = 128;
const MAX_DELETIONS_PER_PAGE = 256;

export type GcDeletion = { id: string; rev: string };

type GcResultReference = {
    pageCount: number;
    deletionCount: number;
    digest: string;
};

type GcCompletedGeneration = {
    completedGeneration: number;
    result?: GcResultReference;
};

export type GcOpenGenerationControl = GcCompletedGeneration & { state: "open" };

export type GcGenerationControl =
    | GcOpenGenerationControl
    | (GcCompletedGeneration & {
          state: "preparing" | "deleting" | "reconciling" | "manual-recovery";
          runId: string;
          owner: string;
          started: number;
      });

function invalidControl(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("Invalid CouchDB garbage collection control.");
    }
}

function decodeResultReference(value: unknown): GcResultReference {
    invalidControl(isRecord(value) && hasOnlyKeys(value, ["pageCount", "deletionCount", "digest"]));
    const { pageCount, deletionCount, digest } = value;
    invalidControl(
        isPublication(pageCount) &&
            pageCount <= MAX_RESULT_PAGES &&
            isNonNegativeSafeInteger(deletionCount) &&
            (deletionCount >= pageCount || (pageCount === 1 && deletionCount === 0)) &&
            deletionCount <= pageCount * MAX_DELETIONS_PER_PAGE &&
            isDigest(digest)
    );
    return { pageCount, deletionCount, digest };
}

export function decodeGcGenerationControl(value: unknown): GcGenerationControl {
    invalidControl(isRecord(value) && isNonNegativeSafeInteger(value.completedGeneration));
    const { state, completedGeneration } = value;
    const common = ["state", "completedGeneration", "result"];
    const completed: GcCompletedGeneration = { completedGeneration };
    if (value.result !== undefined) {
        invalidControl(completedGeneration > 0);
        completed.result = decodeResultReference(value.result);
    }

    if (state === "open") {
        invalidControl(hasOnlyKeys(value, common));
        return { state, ...completed };
    }

    const { runId, owner, started } = value;
    invalidControl(
        (state === "preparing" || state === "deleting" || state === "reconciling" || state === "manual-recovery") &&
            hasOnlyKeys(value, [...common, "runId", "owner", "started"]) &&
            isNonEmptyString(runId) &&
            isNonEmptyString(owner) &&
            isPublication(started)
    );
    return { state, ...completed, runId, owner, started };
}

export function isGcChunkId(value: unknown): value is string {
    return typeof value === "string" && value.length > CHeader.length && value.startsWith(CHeader);
}

export function gcResultPageId(remoteId: string, generation: number, index: number): string {
    return `_local/${RESULT_PROTOCOL}-${remoteId}-${generation}-${index}`;
}

export function digestGcResult(remoteId: string, generation: number, deletions: readonly GcDeletion[]): string {
    return digestEntries(
        [RESULT_PROTOCOL, remoteId, generation],
        deletions.map(({ id, rev }) => [id, rev])
    );
}

function requireResult(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The complete CouchDB garbage collection result could not be verified.");
    }
}

function matchesResultReference(value: unknown, expected: GcResultReference): boolean {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ["pageCount", "deletionCount", "digest"]) &&
        value.pageCount === expected.pageCount &&
        value.deletionCount === expected.deletionCount &&
        value.digest === expected.digest
    );
}

function decodeResultPage(
    value: unknown,
    identity: { id: string; remoteId: string; generation: number; index: number },
    result: GcResultReference,
    seen: Set<string>
): GcDeletion[] {
    requireResult(
        isRecord(value) &&
            hasOnlyKeys(value, ["_id", "_rev", "version", "remoteId", "generation", "index", "result", "deletions"]) &&
            value._id === identity.id &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            value.remoteId === identity.remoteId &&
            value.generation === identity.generation &&
            value.index === identity.index &&
            matchesResultReference(value.result, result) &&
            Array.isArray(value.deletions) &&
            (value.deletions.length > 0 || result.deletionCount === 0) &&
            value.deletions.length <= MAX_DELETIONS_PER_PAGE
    );
    const deletions: GcDeletion[] = [];
    for (const record of value.deletions as unknown[]) {
        requireResult(isRecord(record) && hasOnlyKeys(record, ["id", "rev"]));
        const { id: chunkId, rev } = record;
        requireResult(
            isGcChunkId(chunkId) && typeof rev === "string" && parseRevisionIdentifier(rev) && !seen.has(chunkId)
        );
        seen.add(chunkId);
        deletions.push({ id: chunkId, rev });
    }
    return deletions;
}

export function buildGcGenerationResult(remoteId: string, generation: number, deletions: readonly GcDeletion[]) {
    const result = {
        pageCount: Math.max(1, Math.ceil(deletions.length / MAX_DELETIONS_PER_PAGE)),
        deletionCount: deletions.length,
        digest: digestGcResult(remoteId, generation, deletions),
    };
    requireResult(isDigest(remoteId) && isPublication(generation) && result.pageCount <= MAX_RESULT_PAGES);
    const control: GcOpenGenerationControl = {
        state: "open",
        completedGeneration: generation,
        result,
    };
    const pages = Array.from({ length: result.pageCount }, (_, index) => ({
        _id: gcResultPageId(remoteId, generation, index),
        version: 1,
        remoteId,
        generation,
        index,
        result,
        deletions: deletions.slice(index * MAX_DELETIONS_PER_PAGE, (index + 1) * MAX_DELETIONS_PER_PAGE),
    }));
    return { control, pages };
}

/** Read every named page through the vault's remote local-document reader before returning any deletions. */
export async function readGcGenerationResult(
    readPage: (id: string) => Promise<unknown>,
    remoteId: string,
    control: GcOpenGenerationControl
): Promise<readonly GcDeletion[]> {
    const { result, completedGeneration } = control;
    requireResult(result);
    const deletions: GcDeletion[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < result.pageCount; index++) {
        const id = gcResultPageId(remoteId, completedGeneration, index);
        const page = decodeResultPage(
            await readPage(id),
            { id, remoteId, generation: completedGeneration, index },
            result,
            seen
        );
        deletions.push(...page);
        requireResult(deletions.length <= result.deletionCount);
    }
    requireResult(
        deletions.length === result.deletionCount &&
            digestGcResult(remoteId, completedGeneration, deletions) === result.digest
    );
    return deletions;
}
