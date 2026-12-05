/** Stop handing out work after cancellation and keep the observations made so far. */
export function* untilInspectionAborts<T>(items: Iterable<T>, signal?: AbortSignal): IterableIterator<T> {
    for (const item of items) {
        if (signal?.aborted) return;
        yield item;
    }
}
