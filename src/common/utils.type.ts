// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Constructor type for generic error classes
export type Constructor<T> = new (...args: any[]) => T;

/** Narrow an untrusted object before inspecting its named fields. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
