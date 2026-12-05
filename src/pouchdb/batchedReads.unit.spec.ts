import { expect, it, vi } from "vitest";
import { documentReadBatches, iterateAllDocsPages, iterateAllDocsRows, iterateBulkGetDocs, readBatchedDocumentRows } from "./batchedReads.ts";
import { PouchDB } from "./pouchdb-test";

function fixture() {
    const allDocs = vi.fn(async ({ keys }: PouchDB.Core.AllDocsWithKeysOptions) => ({
        rows: keys.map((key) => ({ key, error: "not_found" as const })),
    }));
    // The reader only calls the keyed overload.
    const database = { allDocs: allDocs as unknown as PouchDB.Database["allDocs"] };
    return { allDocs, database };
}

it.each([
    [0, []],
    [12, [12]],
    [100, [100]],
    [101, [100, 1]],
    [230, [100, 100, 30]],
] as const)("reads %i keys in ordered batches of the expected sizes", async (count, sizes) => {
    const keys = Array.from({ length: count }, (_, index) => `key-${index}`);
    const { allDocs, database } = fixture();
    const batches = [...documentReadBatches(keys)];

    expect(batches.map((batch) => batch.length)).toEqual(sizes);
    expect(batches.flat()).toEqual(keys);
    expect(await readBatchedDocumentRows(database, keys)).toEqual(keys.map((key) => ({ key, error: "not_found" })));
    expect(allDocs.mock.calls).toEqual(batches.map((batch) => [{ keys: batch, include_docs: true }]));
});

it("requests conflicts with each batch when the caller needs conflict revisions", async () => {
    const keys = Array.from({ length: 101 }, (_, index) => `key-${index}`);
    const { allDocs, database } = fixture();

    await readBatchedDocumentRows(database, keys, { conflicts: true });

    expect(allDocs.mock.calls).toEqual(
        [...documentReadBatches(keys)].map((batch) => [{ keys: batch, include_docs: true, conflicts: true }])
    );
});

const chunkRange = { startkey: "h:", endkey: "h;", inclusive_end: false, include_docs: true, limit: 2 };

it("scans only the requested range and resumes after the previous page's last key", async () => {
    const database = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        await database.bulkDocs(["file", "h:a", "h:b", "h:c", "h;", "z"].map((_id) => ({ _id })));
        const allDocs = vi.spyOn(database, "allDocs");
        const ids = [];
        for await (const row of iterateAllDocsRows(database, chunkRange, new AbortController().signal)) {
            ids.push(row.id);
        }
        expect(ids).toEqual(["h:a", "h:b", "h:c"]);
        expect(allDocs.mock.calls).toEqual([
            [{ ...chunkRange, startkey: "h:", skip: 0 }],
            [{ ...chunkRange, startkey: "h:b", skip: 1 }],
        ]);
    } finally {
        await database.destroy();
    }
});

it("does not give a page to the caller if cancellation occurs during its read", async () => {
    const database = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        // Finish opening the adapter before spying on its first application read.
        await database.info();
        const abort = new AbortController();
        const read = database.allDocs.bind(database);
        const allDocs = vi.spyOn(database, "allDocs").mockImplementation(async (options) => {
            const result = await read(options);
            abort.abort(new Error("closed"));
            return result;
        });
        const pages = iterateAllDocsPages(database, chunkRange, abort.signal);
        await expect(pages.next()).rejects.toThrow("closed");
        expect(allDocs).toHaveBeenCalledOnce();
    } finally {
        await database.destroy();
    }
});

it("does not yield a bulk read under a different document or revision", async () => {
    const id = "h:chosen";
    const requested = { id, rev: "1-selected" };
    const chosen = { _id: id, _rev: requested.rev };
    const bulkGet = vi.fn(async () => ({
        results: [
            { id: "unrelated", docs: [{ ok: chosen }] },
            { id, docs: [{ ok: { ...chosen, _id: "unexpected" } }, { ok: { ...chosen, _rev: "1-old" } }, { ok: chosen }] },
        ],
    }));
    // The port is a fixed fixture for the promise overload only.
    const database = { bulkGet: bulkGet as PouchDB.Database["bulkGet"] };
    const actual = [];
    for await (const doc of iterateBulkGetDocs(database, [requested])) {
        actual.push(doc);
    }

    expect(bulkGet).toHaveBeenCalledExactlyOnceWith({ docs: [requested] });
    expect(actual).toEqual([chosen]);
});
