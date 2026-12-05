import { promiseWithResolvers } from "octagonal-wheels/promises";
import { expect, it } from "vitest";
import { PouchDB } from "./pouchdb-test";
import { withExclusivePhysicalDatabaseWrite, withPhysicalDatabaseWrite } from "./physicalDatabaseLock.ts";

it("drains concurrent writes across handles before queued exclusive work", async () => {
    const name = crypto.randomUUID();
    const first = new PouchDB(name, { adapter: "memory" });
    // Initialise the adapter's persisted identity before opening another handle.
    await first.info();
    const second = new PouchDB(name, { adapter: "memory" });
    const releases = [promiseWithResolvers<void>(), promiseWithResolvers<void>()];
    const entered = releases.map(() => promiseWithResolvers<void>());
    const exclusiveEntered = promiseWithResolvers<void>();
    const releaseExclusive = promiseWithResolvers<void>();
    const events: string[] = [];
    const failure = new Error("exclusive operation failed");
    const drainTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
        const writes = [first, second].map((database, index) =>
            withPhysicalDatabaseWrite(database, async () => {
                entered[index].resolve();
                await releases[index].promise;
                await database.put({ _id: `shared-${index}` });
            })
        );
        await Promise.all(entered.map(({ promise }) => promise));

        const exclusive = withExclusivePhysicalDatabaseWrite(first, async () => {
            events.push("first exclusive");
            exclusiveEntered.resolve();
            const { rows } = await first.allDocs();
            expect(rows.map(({ id }) => id)).toEqual(["shared-0", "shared-1"]);
            await releaseExclusive.promise;
            throw failure;
        });
        const rejected = expect(exclusive).rejects.toBe(failure);
        const nextExclusive = withExclusivePhysicalDatabaseWrite(first, async () => {
            events.push("second exclusive");
        });
        // Let both operations register for the same physical database before admitting a late write.
        await drainTurn();
        const late = withPhysicalDatabaseWrite(second, async () => {
            events.push("late write");
            await second.put({ _id: "late" });
        });
        releases[0].resolve();
        await writes[0];
        await drainTurn();
        expect(events).toEqual([]);
        releases[1].resolve();
        await writes[1];
        await exclusiveEntered.promise;
        expect(events).toEqual(["first exclusive"]);
        releaseExclusive.resolve();
        await Promise.all([rejected, nextExclusive, late]);
        expect(events).toEqual(["first exclusive", "second exclusive", "late write"]);
        await expect(first.get("late")).resolves.toMatchObject({ _id: "late" });
    } finally {
        for (const release of releases) {
            release.resolve();
        }
        releaseExclusive.resolve();
        await first.destroy();
    }
});

it("runs a waiting write batch before a later exclusive request", async () => {
    const database = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const firstEntered = promiseWithResolvers<void>();
    const releaseFirst = promiseWithResolvers<void>();
    const releaseWriter = promiseWithResolvers<void>();
    const events: string[] = [];
    const failure = new Error("shared write failed");
    const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const first = withExclusivePhysicalDatabaseWrite(database, async () => {
        events.push("first exclusive");
        firstEntered.resolve();
        await releaseFirst.promise;
    });
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
        await firstEntered.promise;
        const slow = withPhysicalDatabaseWrite(database, async () => {
            events.push("slow write");
            await releaseWriter.promise;
            throw failure;
        });
        const fast = withPhysicalDatabaseWrite(database, async () => {
            events.push("fast write");
            await database.put({ _id: "shared" });
        });
        await nextTurn();
        const second = withExclusivePhysicalDatabaseWrite(database, async () => {
            events.push("second exclusive");
            await expect(database.get("shared")).resolves.toMatchObject({ _id: "shared" });
        });
        const late = withPhysicalDatabaseWrite(database, async () => {
            events.push("late write");
        });
        pending = Promise.allSettled([slow, fast, second, late]);
        expect(events).toEqual(["first exclusive"]);

        releaseFirst.resolve();
        await first;
        await nextTurn();
        expect(events).toEqual(["first exclusive", "slow write", "fast write"]);
        releaseWriter.resolve();
        expect(await pending).toEqual([
            { status: "rejected", reason: failure },
            { status: "fulfilled", value: undefined },
            { status: "fulfilled", value: undefined },
            { status: "fulfilled", value: undefined },
        ]);
        expect(events).toEqual(["first exclusive", "slow write", "fast write", "second exclusive", "late write"]);
    } finally {
        releaseFirst.resolve();
        releaseWriter.resolve();
        await first;
        await pending;
        await database.destroy();
    }
});
