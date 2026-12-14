import type { CheckPointInfo } from "./JournalSyncTypes.ts";
import type { IJournalStorage } from "./objectstore/JournalStorageAdapter.ts";

const RESCAN_WINDOW_MS = 60 * 60 * 1000;

/** The sender names Journals before upload. Neither clock alone establishes delivery order. */
export function journalListingCursor({ receivedFiles, lastListingStartedAt }: CheckPointInfo): string {
    if (lastListingStartedAt === undefined || !Number.isSafeInteger(lastListingStartedAt)) return "";
    let newest = 0;
    for (const key of receivedFiles) {
        const match = /^(\d{13})-/.exec(key);
        if (!match) return "";
        newest = Math.max(newest, Number(match[1]));
    }
    const lowerBound = Math.min(newest, lastListingStartedAt) - RESCAN_WINDOW_MS;
    // StartAfter is exclusive. A bare timestamp sorts before every key at that millisecond.
    return lowerBound > 0 ? String(lowerBound).padStart(13, "0") : "";
}

/** Older adapters expose only an exclusive ordered listing. Advance before filtering out control keys. */
export async function* journalFilePages(storage: IJournalStorage, from: string): AsyncIterable<string[]> {
    if (storage.listFilePages) {
        yield* storage.listFilePages(from);
        return;
    }
    let cursor = from;
    while (true) {
        const page = await storage.listFiles(cursor);
        if (page.length === 0) return;
        const next = page[page.length - 1];
        if (next <= cursor) throw new Error("Journal listing did not advance");
        yield page;
        cursor = next;
    }
}
