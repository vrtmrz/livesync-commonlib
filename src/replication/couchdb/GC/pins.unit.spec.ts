import { afterEach, expect, it, vi } from "vitest";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { MILESTONE_DOCID } from "@lib/common/types.ts";
import { LOCAL_GC_POSITION_ID } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { COUCHDB_GC_CONTROL_ID } from "./controlDocument.ts";
import { enrolGCDevice } from "./enrolledDevices.ts";
import { publishCouchDBGCPins } from "./pins.ts";
import { gcPinStore } from "./pinStore.ts";

const databases: PouchDB.Database[] = [];
const settings = { encrypt: false, passphrase: "" };
const seed = () => Promise.resolve(new Uint8Array(16));
afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});
async function fixture() {
    const local = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    databases.push(local, remote);
    const milestone = await remote.put({ _id: MILESTONE_DOCID, created: 1 });
    const remoteId = (await readCouchDBGCRemoteId(remote))!;
    const member = { deviceId: "member", databaseId: await physicalDatabaseId(local) };
    await enrolGCDevice({ remoteId, remote }, member);
    await local.put({ _id: LOCAL_GC_POSITION_ID, ...member, remoteId, lastAppliedGC: 0 });
    const log = vi.fn();
    return { local, remote, remoteId, member, milestone, log };
}
it.each(["unknown", "leased", "unbound", "physical-id", "unregistered", "recreated"] as const)(
    "does not scan or publish when the remote is %s",
    async (reason) => {
        const { local, remote, remoteId, member, milestone, log } = await fixture();
        switch (reason) {
            case "leased":
                await remote.put({ ...(await remote.get(COUCHDB_GC_CONTROL_ID)), state: "preparing",
                    owner: member, runId: "run", targetGeneration: 1 });
                break;
            case "unbound":
                await local.remove(await local.get(LOCAL_GC_POSITION_ID));
                break;
            case "physical-id":
                await local.put({ ...(await local.get(LOCAL_GC_POSITION_ID)), databaseId: "other-db" });
                break;
            case "unregistered":
                await remote.put({ ...(await remote.get(COUCHDB_GC_CONTROL_ID)), members: [] });
                break;
            case "recreated":
                await remote.put({ _id: MILESTONE_DOCID, _rev: milestone.rev, created: 2 });
                break;
        }
        const scan = vi.spyOn(local, "allDocs");
        await publishCouchDBGCPins(local, remote, reason === "unknown" ? undefined : remoteId, settings, seed, log);
        expect(scan).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
    }
);
it("keeps replaced revisions and prunes expired History Pins during publication", async () => {
    const { local, remote, remoteId, member, log } = await fixture();
    const store = gcPinStore(remote, remoteId, false);
    const before = await local.put({ _id: "note.md", type: "plain", children: [] });
    await publishCouchDBGCPins(local, remote, remoteId, settings, seed, log);
    await local.put({ ...(await local.get(before.id)), children: ["h:new"] });
    await publishCouchDBGCPins(local, remote, remoteId, settings, seed, log);
    expect(await store.read("history", member)).toEqual([{ id: before.id, rev: before.rev, expiresAt: expect.any(Number) }]);
    const expired = { id: "old-note.md", rev: "1-expired", expiresAt: 1 };
    await store.recordHistory(member, [expired], 0);
    expect(await store.read("history", member)).toContainEqual(expired);
    await publishCouchDBGCPins(local, remote, remoteId, settings, seed, log);
    expect(await store.read("history", member)).toEqual([
        { id: before.id, rev: before.rev, expiresAt: expect.any(Number) },
    ]);
    const failure = new Error("metadata read failed");
    vi.spyOn(local, "allDocs").mockRejectedValueOnce(failure);
    await expect(publishCouchDBGCPins(local, remote, remoteId, settings, seed, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(failure);
});
