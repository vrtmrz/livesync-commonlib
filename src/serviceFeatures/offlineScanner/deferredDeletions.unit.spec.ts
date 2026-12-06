import { describe, expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { readDeferredOfflineDeletions, writeDeferredOfflineDeletions } from "./deferredDeletions";
import { captureFileStatus } from "./fileStatus";

const DEFERRED_DELETIONS_KEY = "offlineDeletionsDeferred";

/** A key-value store which holds the given value as the list, or no list when the value is omitted. */
function createStore(initial?: unknown) {
    const stored = new Map<string, unknown>(initial === undefined ? [] : [[DEFERRED_DELETIONS_KEY, initial]]);
    const kvDB = {
        get: vi.fn(async (key: string) => stored.get(key)),
        set: vi.fn(async (key: string, value: unknown) => {
            stored.set(key, value);
        }),
    };
    const keyValueDB: { kvDB: unknown } = { kvDB };
    return { kvDB, keyValueDB, status: captureFileStatus(keyValueDB as any), stored };
}

describe("the stored list of offline deletions left for later", () => {
    it("reads none from a store which holds no list", async () => {
        const { status, kvDB } = createStore();

        await expect(readDeferredOfflineDeletions(status)).resolves.toEqual(new Set());

        expect(kvDB.get).toHaveBeenCalledExactlyOnceWith(DEFERRED_DELETIONS_KEY);
    });

    it.each([
        { name: "an object", value: { "note.md": 1 } },
        { name: "a string", value: "note.md" },
        { name: "null", value: null },
    ])("reads none from a stored value which is $name", async ({ value }) => {
        const { status } = createStore(value);

        await expect(readDeferredOfflineDeletions(status)).resolves.toEqual(new Set());
    });

    it("ignores stored members which are not strings", async () => {
        const { status } = createStore(["first.md", 1, null, "second.md"]);

        await expect(readDeferredOfflineDeletions(status)).resolves.toEqual(new Set(["first.md", "second.md"]));
    });

    it("writes the keys as an array under one key, and reads them back", async () => {
        const { status, kvDB } = createStore();

        await expect(writeDeferredOfflineDeletions(status, new Set(["first.md", "second.md"]))).resolves.toBe(true);

        expect(kvDB.set).toHaveBeenCalledExactlyOnceWith(DEFERRED_DELETIONS_KEY, ["first.md", "second.md"]);
        await expect(readDeferredOfflineDeletions(status)).resolves.toEqual(new Set(["first.md", "second.md"]));
    });

    it("clears the list when it is given no keys", async () => {
        const { status, stored } = createStore(["first.md"]);

        await expect(writeDeferredOfflineDeletions(status, new Set())).resolves.toBe(true);

        expect(stored.get(DEFERRED_DELETIONS_KEY)).toEqual([]);
    });

    it("does not write to a store which the host no longer selects", async () => {
        const { status, kvDB, keyValueDB } = createStore(["first.md"]);
        const replacement = { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) };
        // A reset selects another store after the scan captured this one.
        keyValueDB.kvDB = replacement;

        await expect(writeDeferredOfflineDeletions(status, new Set(["second.md"]))).resolves.toBe(false);

        expect(kvDB.set).not.toHaveBeenCalled();
        expect(replacement.set).not.toHaveBeenCalled();
    });

    it("does not write once the store has been closed", async () => {
        const { status, kvDB, keyValueDB } = createStore();
        Object.defineProperty(keyValueDB, "kvDB", {
            get: () => {
                throw new Error("KeyValueDB is not initialized yet");
            },
        });

        await expect(writeDeferredOfflineDeletions(status, new Set(["first.md"]))).resolves.toBe(false);

        expect(kvDB.set).not.toHaveBeenCalled();
    });

    it("reads the list only after a write which is still in progress", async () => {
        const { status, kvDB, stored } = createStore(["first.md"]);
        const writing = promiseWithResolvers<void>();
        const finishWrite = promiseWithResolvers<void>();
        kvDB.set.mockImplementationOnce(async (key: string, value: unknown) => {
            writing.resolve();
            await finishWrite.promise;
            stored.set(key, value);
        });

        const write = writeDeferredOfflineDeletions(status, new Set(["second.md"]));
        await writing.promise;
        const read = readDeferredOfflineDeletions(status);
        finishWrite.resolve();

        await expect(write).resolves.toBe(true);
        await expect(read).resolves.toEqual(new Set(["second.md"]));
    });

    it("treats a host which supplies no store accessors as holding no list", async () => {
        const status = captureFileStatus({ kvDB: {} } as any);

        await expect(readDeferredOfflineDeletions(status)).resolves.toEqual(new Set());
        await expect(writeDeferredOfflineDeletions(status, new Set(["first.md"]))).resolves.toBe(true);
    });
});
