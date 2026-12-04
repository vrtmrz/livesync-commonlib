export { isNonNegativeSafeInteger, isPositiveSafeInteger as isPublication } from "../../common/utils.type.ts";

const HEX_DIGEST = /^[0-9a-f]{64}$/;

export function isDigest(value: unknown): value is string {
    return typeof value === "string" && HEX_DIGEST.test(value);
}
