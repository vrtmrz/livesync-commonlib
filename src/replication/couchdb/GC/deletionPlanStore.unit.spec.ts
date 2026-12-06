import { expect, it, vi } from "vitest";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { clearLocalGCPlan, planId, readPlanHeader, writePlanDocument } from "./deletionPlanStore.ts";

it("uses the stored page count to clean pages past a missing page", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const run = "interrupted";
        await writePlanDocument(db, planId(run, "head"), { pages: 3, sequence: "8-g1" });
        await writePlanDocument(db, planId(run, 2), { candidates: [], done: true });
        const read = vi.spyOn(db, "get");
        await clearLocalGCPlan(db, run);
        expect(read.mock.calls.map(([id]) => id)).toContain(planId(run, 2));
        await expect(db.get(planId(run, 2))).rejects.toMatchObject({ status: 404 });
        await expect(readPlanHeader(db, run)).resolves.toBeUndefined();
    } finally {
        await db.destroy();
    }
});

it("logs failed reads without letting diagnostics prevent best-effort cleanup", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const run = "broken-header";
        await db.put({ _id: planId(run, "head"), pages: -1, sequence: "bad" });
        await expect(readPlanHeader(db, run)).rejects.toThrow("invalid");
        const log = vi.fn(() => { throw new Error("diagnostics unavailable"); });
        const denied = new Error("read failed");
        vi.spyOn(db, "get").mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
        await expect(clearLocalGCPlan(db, run, undefined, log)).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledTimes(2);
        await expect(db.get(planId(run, "head"))).rejects.toMatchObject({ status: 404 });
    } finally {
        await db.destroy();
    }
});
