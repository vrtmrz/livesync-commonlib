import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import type { FileStatusContext } from "./fileStatus";

const DEFERRED_DELETIONS_KEY = "offlineDeletionsDeferred";
const DEFERRED_DELETIONS_LOCK = "offlineScanner-offlineDeletionsDeferred";

/**
 * Test whether the captured store is still the one which the host selects.
 * @remarks The last-seen module keeps the same check private, so this list makes its own.
 */
function isCurrentStore({ keyValueDB, kvDB }: FileStatusContext): boolean {
    try {
        return keyValueDB.kvDB === kvDB;
    } catch {
        // The backing store may no longer exist after an explicit close or reset.
        return false;
    }
}

/**
 * Read the offline local deletions about which a person chose to decide later.
 * @param status - The captured key-value store, which also holds the last-seen records.
 * @returns The comparison keys of those candidates. A store which holds no list, or a value of another shape,
 * yields none.
 * @remarks The list lives in the device-local store beside the last-seen records, so a reset of that store
 * discards both together.
 * @throws If the store cannot be read.
 */
export async function readDeferredOfflineDeletions(status: FileStatusContext): Promise<Set<string>> {
    return await withLock(DEFERRED_DELETIONS_LOCK, async () => {
        const stored = status.kvDB?.get ? await status.kvDB.get<unknown>(DEFERRED_DELETIONS_KEY) : undefined;
        const keys = Array.isArray(stored) ? stored : [];
        return new Set(keys.filter((key): key is string => typeof key === "string"));
    });
}

/**
 * Replace the stored list of offline local deletions about which a person chose to decide later.
 * @param status - The captured key-value store.
 * @param keys - The comparison keys to keep. An empty set clears the list.
 * @returns Whether the captured store was still current, so that the list was written.
 * @throws If the store cannot be written.
 */
export async function writeDeferredOfflineDeletions(
    status: FileStatusContext,
    keys: ReadonlySet<string>
): Promise<boolean> {
    return await withLock(DEFERRED_DELETIONS_LOCK, async () => {
        if (!isCurrentStore(status)) {
            return false;
        }
        if (status.kvDB?.set) {
            await status.kvDB.set(DEFERRED_DELETIONS_KEY, [...keys]);
        }
        return true;
    });
}
