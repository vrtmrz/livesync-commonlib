import { expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { PouchDB } from "./pouchdb-test.ts";
import { createWriteGuardedDatabase } from "./writeGuardedDatabase.ts";

it("runs each promised write through the guard while using the original database", async () => {
    const source = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const withWrite = vi.fn(<T>(work: () => Promise<T>) => work());
    const { database, stop } = createWriteGuardedDatabase(source, withWrite);
    try {
        expect(database).not.toBe(source);
        const first = await database.put({ _id: "first" });
        const [second] = await database.bulkDocs([{ _id: "second" }]);
        await database.remove(first.id, first.rev);
        await database.remove(await source.get(second.id), {});
        expect((await source.info()).doc_count).toBe(0);
        expect((await database.info()).doc_count).toBe(0);
        expect(withWrite).toHaveBeenCalledTimes(4);
        stop();
        await expect(database.put({ _id: "late" })).rejects.toThrow("unavailable");
        expect(withWrite).toHaveBeenCalledTimes(4);
    } finally {
        await source.destroy();
    }
});

it("rejects a queued write after retirement even when its initial admission succeeded", async () => {
    const source = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const entered = promiseWithResolvers<void>();
    const release = promiseWithResolvers<void>();
    const { database, stop } = createWriteGuardedDatabase(source, async (work) => {
        entered.resolve();
        await release.promise;
        return await work();
    });
    try {
        const failure = expect(database.bulkDocs([{ _id: "queued" }])).rejects.toThrow("unavailable");
        await entered.promise;
        stop();
        release.resolve();
        await failure;
        await expect(source.get("queued")).rejects.toMatchObject({ status: 404 });
    } finally {
        release.resolve();
        await source.destroy();
    }
});
