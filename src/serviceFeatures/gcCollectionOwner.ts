import { onAbort, throwIfAborted } from "@lib/common/cancellation.ts";
import { GCLockConflictError } from "@lib/replication/GC/errors.ts";
import type { GCCollectionRequest, GCCollectionResult } from "@lib/replication/couchdb/GC/collector.ts";
import { promiseWithResolvers } from "octagonal-wheels/promises";

type ExecuteCollection = (request: GCCollectionRequest, signal: AbortSignal) => Promise<GCCollectionResult>;

/** Own collection admission and cancellation for one host and its current database handle. */
export function createGCCollectionOwner(
    currentDatabase: () => PouchDB.Database | undefined,
    execute: ExecuteCollection,
    currentCloseSignal: () => AbortSignal | undefined
) {
    let active: { local: PouchDB.Database; abort: AbortController; promise: Promise<GCCollectionResult> } | undefined;
    let retiring: PouchDB.Database | undefined;
    let unloading = false;

    function assertCurrentDatabase(local: PouchDB.Database) {
        if (unloading || retiring === local || currentDatabase() !== local) {
            throw new GCLockConflictError("This local database cannot start another Coordinated GC collection.");
        }
    }

    async function runCollection(request: GCCollectionRequest): Promise<GCCollectionResult> {
        const { local, signal } = request;
        assertCurrentDatabase(local);
        if (active) {
            throw new GCLockConflictError("This local database cannot start another Coordinated GC collection.");
        }
        const closeSignal = currentCloseSignal();
        throwIfAborted(closeSignal);
        throwIfAborted(signal);
        retiring = undefined;
        const abort = new AbortController();
        const detachClose = closeSignal && onAbort(closeSignal, () => abort.abort(closeSignal.reason));
        const detachRequest = signal && onAbort(signal, () => abort.abort(signal.reason));
        const { promise, resolve, reject } = promiseWithResolvers<GCCollectionResult>();
        // Publish the reservation before any host code can begin a close or an unload.
        active = { local, abort, promise };
        try {
            throwIfAborted(abort.signal);
            void execute(request, abort.signal).then(resolve, reject);
        } catch (error) {
            reject(error);
        }
        try {
            return await promise;
        } finally {
            detachRequest?.();
            detachClose?.();
            active = undefined;
        }
    }

    async function stopCollection(local = currentDatabase()): Promise<void> {
        if (local === currentDatabase()) {
            retiring = local;
        }
        const run = active;
        if (run && (local === undefined || run.local === local)) {
            run.abort.abort();
            await run.promise.catch(() => {});
        }
    }

    async function stopForUnload(): Promise<void> {
        unloading = true;
        await stopCollection(active?.local);
    }

    return {
        runCollection,
        stopCollection,
        stopForUnload,
        isCollectionActive: (local: PouchDB.Database) => active?.local === local,
    };
}
