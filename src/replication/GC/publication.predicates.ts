const HEX_DIGEST = /^[0-9a-f]{64}$/;

export function isDigest(value: unknown): value is string {
    return typeof value === "string" && HEX_DIGEST.test(value);
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPublication(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value > 0;
}
