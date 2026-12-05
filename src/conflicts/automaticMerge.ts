import type PouchDB from "pouchdb-core";
import { isObjectMargeApplicable, isSensibleMargeApplicable } from "@lib/common/utils.patch.ts";

export function automaticMergeKind(path: string | undefined): "text" | "object" | undefined {
    if (path && isSensibleMargeApplicable(path)) {
        return "text";
    }
    if (path && isObjectMargeApplicable(path)) {
        return "object";
    }
}

type ConflictCandidate = { revision: string; mtime: number | undefined };

function revisionGeneration(revision: string): number {
    const generation = Number(revision.split("-", 1)[0]);
    return Number.isFinite(generation) ? generation : Number.MAX_SAFE_INTEGER;
}

export function compareConflictCandidates(left: ConflictCandidate, right: ConflictCandidate): number {
    const generationDifference = revisionGeneration(left.revision) - revisionGeneration(right.revision);
    if (generationDifference !== 0) {
        return generationDifference;
    }

    // A missing modification time is reviewed first.
    const leftMtime = Number.isFinite(left.mtime) ? left.mtime! : Number.NEGATIVE_INFINITY;
    const rightMtime = Number.isFinite(right.mtime) ? right.mtime! : Number.NEGATIVE_INFINITY;
    const mtimeDifference = leftMtime - rightMtime;
    if (mtimeDifference !== 0) {
        return mtimeDifference;
    }

    // Compare the complete revision IDs by code unit independently of the host locale.
    if (left.revision < right.revision) {
        return -1;
    }
    if (left.revision > right.revision) {
        return 1;
    }
    return 0;
}

/** Find the nearest exact revision whose body is available on both branches. */
export function findAvailableCommonRevision(
    current: readonly PouchDB.Core.RevisionInfo[] = [],
    conflicted: readonly PouchDB.Core.RevisionInfo[] = []
): string | undefined {
    const available = new Set(current.filter(({ status }) => status === "available").map(({ rev }) => rev));
    return conflicted
        .filter(({ rev, status }) => status === "available" && available.has(rev))
        .sort((left, right) => revisionGeneration(right.rev) - revisionGeneration(left.rev))[0]?.rev;
}
