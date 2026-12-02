import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseEntry } from "@lib/common/types.ts";
import type { GcCollectionPlan } from "./gcCollector.ts";
import { createGcCollectorRecoveryStore } from "./gcCollectorRecovery.ts";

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
    it("holds only bounded exact bytes and binds them to the completed result across database reopening", async () => {
        const name = `gc-holder-${crypto.randomUUID()}`;
        const local = new MemoryPouch<DatabaseEntry>(name);
        const largerThanReserve = {
            id: "h:large",
            rev: "1-large",
            data: "a".repeat(1024 * 1024),
        };
        const verify = vi.fn(async (id, data) => id === chunk.id && data === chunk.data);
        const holder = createGcCollectorRecoveryStore(local, binding, verify);
        const manifest = plan([largerThanReserve, chunk]);
        try {
            await expect(holder.retain(manifest, [largerThanReserve, chunk])).resolves.toEqual(
                new Map([[chunk.id, chunk.data]])
            );
            expect(verify).toHaveBeenCalledExactlyOnceWith(chunk.id, chunk.data);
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
                chunks: [chunk],
            });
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
            await expect(holder.retain(plan(), [chunk])).rejects.toThrow("retained Chunk bodies could not be verified");
            await expect(holder.retain({ ...plan(), runId: "run-2" }, [chunk])).rejects.toMatchObject({ status: 409 });
            await expect(holder.read()).resolves.toMatchObject({
                runId: plan().runId,
                chunks: [chunk],
            });
        } finally {
            await local.destroy();
        }
    });
});
