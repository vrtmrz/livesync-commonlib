import { isChunk } from "../../common/typeUtils.chunk.ts";

const MAX_PARTICIPANTS = 128;
const HEX_DIGEST = /^[0-9a-f]{64}$/;

export function requireValid(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("Invalid or unsupported device summary document");
    }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

export function isDigest(value: unknown): value is string {
    return typeof value === "string" && HEX_DIGEST.test(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPublication(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value > 0;
}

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
