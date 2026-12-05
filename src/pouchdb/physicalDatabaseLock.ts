import { withLock } from "octagonal-wheels/concurrency/lock";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { physicalDatabaseId } from "./physicalDatabaseId.ts";

type WriteBatch = {
    ready: Promise<void>;
    release: () => Promise<void>;
    remaining: number;
};

const trailingWriteBatches = new Map<string, WriteBatch>();

/**
 * Reserve one FIFO lock turn for consecutive shared writes. Writers arriving before an
 * exclusive request join the trailing batch and may run concurrently in that turn.
 */
function enqueueWriteBatch(key: string): WriteBatch {
    // All members wait for ready. The lock owner waits for drained from the last member.
    const ready = promiseWithResolvers<void>();
    const drained = promiseWithResolvers<void>();
    const released = withLock(key, () => {
        ready.resolve();
        return drained.promise;
    });
    const batch = {
        ready: ready.promise,
        release: () => {
            drained.resolve();
            // Let the last member wait for the lock to release after the batch drains.
            return released;
        },
        remaining: 0,
    };
    trailingWriteBatches.set(key, batch);
    return batch;
}

/** Run consecutive writes together in one FIFO turn for this physical database. */
export async function withPhysicalDatabaseWrite<T>(database: PouchDB.Database, work: () => Promise<T>): Promise<T> {
    const key = `physical-database-write:${await physicalDatabaseId(database)}`;
    const batch = trailingWriteBatches.get(key) ?? enqueueWriteBatch(key);
    batch.remaining++;
    await batch.ready;
    try {
        return await work();
    } finally {
        if (--batch.remaining === 0) {
            if (trailingWriteBatches.get(key) === batch) {
                trailingWriteBatches.delete(key);
            }
            await batch.release();
        }
    }
}

/**
 * Wait for earlier write batches and exclusive operations before taking exclusive access.
 * @remarks Work holding access must use the database directly. Reacquiring access can deadlock.
 */
export async function withExclusivePhysicalDatabaseWrite<T>(
    database: PouchDB.Database,
    work: () => Promise<T>
): Promise<T> {
    const key = `physical-database-write:${await physicalDatabaseId(database)}`;
    // Seal the trailing batch so later writers form a new batch behind this exclusive turn.
    trailingWriteBatches.delete(key);
    return await withLock(key, work);
}
