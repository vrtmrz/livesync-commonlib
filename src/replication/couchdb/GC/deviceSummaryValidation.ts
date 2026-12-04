import { isChunk } from "../../../common/typeUtils.chunk.ts";
import { isNonEmptyString } from "../../../common/utils.type.ts";

export { isNonEmptyString, isRecord } from "../../../common/utils.type.ts";

const MAX_PARTICIPANTS = 128;

export function requireValid(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("Invalid or unsupported device summary document");
    }
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

export { isDigest, isNonNegativeSafeInteger, isPublication } from "../../GC/publication.predicates.ts";

export function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left === right ? 0 : 1;
}

export function decodeChunkIds(value: unknown): string[] {
    requireValid(Array.isArray(value));
    const chunkIds = new Set<string>();
    for (const id of value as unknown[]) {
        requireValid(isNonEmptyString(id) && isChunk(id));
        chunkIds.add(id);
    }
    return [...chunkIds].sort(compareStrings);
}

export function validParticipantCount(count: number): boolean {
    return count > 0 && count <= MAX_PARTICIPANTS;
}
