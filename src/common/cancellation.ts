/**
 * Run cleanup once on cancellation, including when the signal is already aborted.
 * @param signal - The lifetime to observe.
 * @param cleanup - The synchronous cancellation callback.
 * @returns A callback that detaches the listener without running cleanup.
 */
export function onAbort(signal: AbortSignal, cleanup: () => void): () => void {
    if (signal.aborted) {
        cleanup();
        return () => {};
    }
    const listener = () => cleanup();
    signal.addEventListener("abort", listener, { once: true });
    return () => signal.removeEventListener("abort", listener);
}

/**
 * Throw the cancellation reason, including on browsers without native abort errors.
 * @param signal - The optional lifetime to check.
 * @throws The supplied reason, or an AbortError when there is no reason.
 */
export function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) {
        return;
    }
    if (signal.reason !== undefined) {
        throw signal.reason;
    }
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    throw error;
}
