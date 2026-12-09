/**
 * Accept an exactly representable integer, including zero.
 * @param value - The value to validate, including values read from storage.
 * @returns Whether the value is a non-negative safe integer.
 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        return false;
    }
    return true;
}
