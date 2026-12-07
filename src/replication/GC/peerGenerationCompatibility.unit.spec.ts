import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { expect, it } from "vitest";
import { GCStateError } from "./errors.ts";
import { LOCAL_GC_POSITION_ID } from "./localGenerationState.ts";
import { GC_PEER_COMPATIBILITY_POLICY } from "./peerGenerationCompatibility.ts";

const applied = { remoteId: "remote-a", lastAppliedGC: 1 };

it("verifies the current database without retaining a database handle or checkpoint", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const other = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const policy = GC_PEER_COMPATIBILITY_POLICY;
    try {
        expect(await policy.readToken(db)).toBeNull();
        await expect(policy.verifyCompatibility(db, null)).resolves.toBeNull();
        await db.put({ _id: LOCAL_GC_POSITION_ID, deviceId: "member", databaseId: "db", ...applied });
        expect(await policy.readToken(db)).toEqual(applied);
        await expect(policy.verifyCompatibility(db, applied)).resolves.toEqual(applied);
        await expect(policy.verifyCompatibility(other, applied)).rejects.toThrow(GCStateError);
        await db.put({ ...(await db.get(LOCAL_GC_POSITION_ID)), applyingGeneration: 0 });
        await expect(policy.readToken(db)).rejects.toThrow(GCStateError);
        await expect(policy.verifyCompatibility(db, applied)).rejects.toThrow(GCStateError);
    } finally {
        await Promise.all([db.destroy(), other.destroy()]);
    }
});
