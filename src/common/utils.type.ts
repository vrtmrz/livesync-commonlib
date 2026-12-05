// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Constructor type for generic error classes
export type Constructor<T> = new (...args: any[]) => T;

/** Whether a value is a string with at least one character. */
export function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

/** Whether a value can represent a non-negative integer without rounding. */
export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a value can represent a positive integer without rounding. */
export function isPositiveSafeInteger(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value > 0;
}

/** Narrow an untrusted object before inspecting its named fields. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
