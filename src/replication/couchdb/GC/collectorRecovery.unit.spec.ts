import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseEntry, DocumentID } from "@lib/common/types.ts";
import type { GcCollectionPlan } from "./collector.ts";
import { createGcCollectorRecoveryStore } from "./collectorRecovery.ts";

const MemoryPouch = PouchDB.plugin(MemoryAdapter).defaults({
    adapter: "memory",
});
const binding = {
    remoteId: "a".repeat(64),
    deviceId: "collector",
    databaseId: "collector-db",
};
const chunk = {
    id: "h:exact",
    rev: "1-source",
    data: "independent recovery bytes",
};
const resultDigest = "c".repeat(64);
const rootId = `_local/livesync-gc-recovery-v1-${binding.remoteId}` as DocumentID;

function plan(candidates = [chunk]): GcCollectionPlan {
    const owner = { deviceId: binding.deviceId, databaseId: binding.databaseId };
    return {
        remoteId: binding.remoteId,
        owner,
        runId: "run-1",
        started: 1,
        precedingGeneration: 0,
        controlRevision: "1-control",
        members: [owner],
        candidates: candidates.map(({ id, rev }) => ({ id, rev })),
    };
}

describe("collector-local GC recovery", () => {
    it("keeps verified bodies across multiple requests in one run", async () => {
        const local = new MemoryPouch<DatabaseEntry>(`gc-holder-${crypto.randomUUID()}`);
        const later = { id: "h:later", rev: "2-source", data: "a later body" };
        const manifest = plan([chunk, later]);
        const verify = vi.fn(async (id, data) =>
            [chunk, later].some((candidate) => candidate.id === id && candidate.data === data)
        );
        try {
            const holder = createGcCollectorRecoveryStore(local, binding, verify);
            await expect(holder.retain(manifest, [chunk])).resolves.toEqual(new Map([[chunk.id, chunk.data]]));
            await expect(holder.retain(manifest, [later])).resolves.toEqual(new Map([[later.id, later.data]]));
            verify.mockClear();
            const read = vi.spyOn(local, "get");
            await expect(holder.readRetainedChunks(manifest, [chunk])).resolves.toEqual(
                new Map([[chunk.id, chunk.data]])
            );
            expect(verify).toHaveBeenCalledExactlyOnceWith(chunk.id, chunk.data);
            expect(read).toHaveBeenCalledTimes(2);
            await expect(holder.readRetainedChunks(manifest, [later])).resolves.toEqual(
                new Map([[later.id, later.data]])
            );
        } finally {
            await local.destroy();
        }
    });

    it("holds large exact bodies and binds them to the completed result across database reopening", async () => {
        const name = `gc-holder-${crypto.randomUUID()}`;
        const local = new MemoryPouch<DatabaseEntry>(name);
        const largerThanReserve = {
            id: "h:large",
            rev: "1-large",
            data: "a".repeat(1024 * 1024),
        };
        const verify = vi.fn(async (id, data) =>
            [largerThanReserve, chunk].some((candidate) => candidate.id === id && candidate.data === data)
        );
        const holder = createGcCollectorRecoveryStore(local, binding, verify);
        const manifest = plan([largerThanReserve, chunk]);
        try {
            const retained = await holder.retain(manifest, [largerThanReserve, chunk]);
            expect(retained.size).toBe(2);
            expect(retained.get(largerThanReserve.id)?.length).toBe(largerThanReserve.data.length);
            expect(retained.get(chunk.id)).toBe(chunk.data);
            expect(await local.allDocs()).toMatchObject({ total_rows: 0, rows: [] });
            expect((await local.changes({ since: 0 })).results).toEqual([]);
            await local.compact();
            await holder.bindResult(manifest.runId, 1, resultDigest);
            await holder.bindResult(manifest.runId, 1, resultDigest);
            await expect(holder.bindResult(manifest.runId, 1, "d".repeat(64))).rejects.toThrow(
                "retained Chunk bodies could not be verified"
            );
            await local.close();
        } catch (error) {
            await local.destroy();
            throw error;
        }

        const reopened = new MemoryPouch<DatabaseEntry>(name);
        try {
            const retained = createGcCollectorRecoveryStore(reopened, binding, verify);
            await expect(retained.read()).resolves.toMatchObject({
                runId: manifest.runId,
                generation: 1,
                resultDigest,
            });
            const retainedLarge = await retained.readRetainedChunks(manifest, [largerThanReserve]);
            expect(retainedLarge.get(largerThanReserve.id)?.length).toBe(largerThanReserve.data.length);
            await expect(retained.readRetainedChunks(manifest, [chunk])).resolves.toEqual(
                new Map([[chunk.id, chunk.data]])
            );
            await expect(
                retained.readRetainedChunks(manifest, [{ id: chunk.id, rev: "2-other-source" }])
            ).resolves.toEqual(new Map());
            await expect(
                createGcCollectorRecoveryStore(reopened, { ...binding, databaseId: "other-db" }, verify).read()
            ).rejects.toThrow("retained Chunk bodies could not be verified");
            await retained.release({ runId: "other-run", generation: 1, resultDigest });
            await expect(retained.read()).resolves.toBeDefined();
            await expect(
                retained.release({ runId: manifest.runId, generation: 1, resultDigest: "e".repeat(64) })
            ).rejects.toThrow("retained Chunk bodies could not be verified");
            await retained.release({ runId: manifest.runId, generation: 1, resultDigest });
            await retained.release({ runId: manifest.runId, generation: 1, resultDigest });
            await expect(retained.read()).resolves.toBeUndefined();
        } finally {
            await reopened.destroy();
        }
    });

    it("does not return an unverified copy or overwrite a different run's holder", async () => {
        const local = new MemoryPouch<DatabaseEntry>(`gc-holder-${crypto.randomUUID()}`);
        try {
            const holder = createGcCollectorRecoveryStore(local, binding, async () => false);
            await expect(holder.retain(plan(), [chunk])).resolves.toEqual(new Map());
            await expect(holder.readRetainedChunks(plan(), [chunk])).resolves.toEqual(new Map());
            await expect(holder.retain({ ...plan(), runId: "run-2" }, [chunk])).rejects.toThrow(
                "retained Chunk bodies could not be verified"
            );
            await expect(holder.read()).resolves.toMatchObject({
                runId: plan().runId,
            });
        } finally {
            await local.destroy();
        }
    });

    it.each(["cannot be written", "cannot be read", "loses its write response"] as const)(
        "authorises only verified bodies when a part %s",
        async (failure) => {
            const local = new MemoryPouch<DatabaseEntry>(`gc-holder-${crypto.randomUUID()}`);
            const unavailable = { id: "h:unavailable", rev: "1-source", data: "a".repeat(1024 * 1024) };
            const manifest = plan([unavailable, chunk]);
            const put = local.put.bind(local);
            const get = local.get.bind(local);
            const attempted: string[] = [];
            vi.spyOn(local, "put").mockImplementation((async (document: DatabaseEntry) => {
                if (document._id === rootId) {
                    return await put(document);
                }
                attempted.push(document._id);
                if (attempted.length === 1 && failure === "cannot be written") {
                    throw new Error("Part write unavailable");
                }
                const result = await put(document);
                if (attempted.length === 1 && failure === "loses its write response") {
                    throw new Error("Part write response unavailable");
                }
                return result;
            }) as typeof local.put);
            const reading = vi.spyOn(local, "get").mockImplementation((async (id: string) => {
                if (id === attempted[0] && failure === "cannot be read") {
                    throw new Error("Part read unavailable");
                }
                return await get(id);
            }) as typeof local.get);
            try {
                const holder = createGcCollectorRecoveryStore(local, binding, async () => true);
                const expected = new Map([[chunk.id, chunk.data]]);
                if (failure === "loses its write response") {
                    expected.set(unavailable.id, unavailable.data);
                }
                await expect(holder.retain(manifest, [unavailable, chunk])).resolves.toEqual(expected);
                expect(attempted).toHaveLength(2);
                await expect(holder.readRetainedChunks(manifest, [unavailable, chunk])).resolves.toEqual(expected);
                reading.mockRestore();
                const metadata = await holder.read();
                expect(metadata).toBeDefined();
                await holder.releaseUnbound(metadata!);
                for (const partId of attempted) {
                    await expect(local.get(partId)).rejects.toMatchObject({ status: 404 });
                }
                await expect(holder.read()).resolves.toBeUndefined();
            } finally {
                await local.destroy();
            }
        }
    );

    it("resumes interrupted release and rejects a stale unbound revision", async () => {
        const local = new MemoryPouch<DatabaseEntry>(`gc-holder-${crypto.randomUUID()}`);
        const later = { id: "h:later", rev: "1-source", data: "a later body" };
        const manifest = plan([chunk, later]);
        try {
            const holder = createGcCollectorRecoveryStore(local, binding, async () => true);
            await holder.retain(manifest, [chunk]);
            const initial = (await holder.read())!;
            await holder.retain(manifest, [later]);
            const current = (await holder.read())!;
            await expect(holder.releaseUnbound(initial)).rejects.toThrow("retained Chunk bodies could not be verified");
            const remove = local.remove.bind(local);
            const removed: string[] = [];
            const interrupt = vi.spyOn(local, "remove").mockImplementation((async (id: string, rev: string) => {
                if (removed.length === 1) {
                    throw new Error("Release interrupted");
                }
                const result = await remove(id, rev);
                removed.push(id);
                return result;
            }) as typeof local.remove);
            await expect(holder.releaseUnbound(current)).rejects.toThrow("Release interrupted");
            expect(removed[0]).not.toBe(rootId);
            await expect(holder.read()).resolves.toEqual(current);
            await expect(holder.readRetainedChunks(manifest, [chunk, later])).resolves.toEqual(
                new Map([[later.id, later.data]])
            );
            interrupt.mockRestore();
            const resumed = createGcCollectorRecoveryStore(local, binding, async () => true);
            await resumed.releaseUnbound(current);
            await expect(resumed.read()).resolves.toBeUndefined();
        } finally {
            await local.destroy();
        }
    });

    it("reads and releases an inline version 1 holder", async () => {
        const local = new MemoryPouch<DatabaseEntry>(`gc-holder-${crypto.randomUUID()}`);
        const manifest = plan();
        try {
            await local.put({
                _id: rootId,
                version: 1,
                ...binding,
                runId: manifest.runId,
                generation: 1,
                chunks: [chunk],
            });
            const holder = createGcCollectorRecoveryStore(local, binding, async () => true);
            await expect(holder.readRetainedChunks(manifest, [chunk])).resolves.toEqual(
                new Map([[chunk.id, chunk.data]])
            );
            await holder.bindResult(manifest.runId, 1, resultDigest);
            await holder.release({ runId: manifest.runId, generation: 1, resultDigest });
            await expect(holder.read()).resolves.toBeUndefined();
        } finally {
            await local.destroy();
        }
    });
});
