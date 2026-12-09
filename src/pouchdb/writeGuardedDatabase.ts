type WithWrite = <T>(work: () => Promise<T>) => Promise<T>;

/** Fence a borrowed database's writes without changing its methods or its lifetime. */
export function createWriteGuardedDatabase<T extends object>(database: PouchDB.Database<T>, withWrite: WithWrite) {
    let stopped = false;
    function assertWritable() {
        if (stopped) {
            throw new Error("The hosted database is unavailable.");
        }
    }
    async function write<R>(work: () => Promise<R>): Promise<R> {
        assertWritable();
        return await withWrite(() => {
            // The owner may retire while this request is queued behind a database transition.
            assertWritable();
            return work();
        });
    }
    const guarded: PouchDB.Database<T> = Object.assign(Object.create(database), {
        put: (doc: PouchDB.Core.PutDocument<T>, options: PouchDB.Core.PutOptions = {}) =>
            write(() => database.put(doc, options)),
        bulkDocs: (docs: PouchDB.Core.PutDocument<T>[], options: PouchDB.Core.BulkDocsOptions = {}) =>
            write(() => database.bulkDocs(docs, options)),
        remove: (doc: PouchDB.Core.RemoveDocument | string, revisionOrOptions?: string | PouchDB.Core.Options, options?: PouchDB.Core.Options) =>
            write(() => {
                if (typeof doc === "string") {
                    const revision = typeof revisionOrOptions === "string" ? revisionOrOptions : "";
                    return database.remove(doc, revision, options ?? {});
                }
                const removeOptions = typeof revisionOrOptions === "object" ? revisionOrOptions : {};
                return database.remove(doc, removeOptions);
            }),
    });
    return {
        database: guarded,
        stop() {
            stopped = true;
        },
    };
}
