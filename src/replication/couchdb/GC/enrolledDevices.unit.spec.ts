import { GCLockConflictError, GCRemoteMismatchError } from "@lib/replication/GC/errors.ts";
import { MILESTONE_DOCID } from "@lib/common/types.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { afterEach, assert, expect, it, vi } from "vitest";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { COUCHDB_GC_CONTROL_ID, readCouchDBGCControl } from "./controlDocument.ts";
import { enrolGCDevice, rejoinGCDevice, removeGCDevice } from "./enrolledDevices.ts";

const databases: PouchDB.Database[] = [];
const a = { deviceId: "A", databaseId: "db-a" };
const b = { deviceId: "B", databaseId: "db-b" };

async function fixture() {
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    databases.push(remote);
    await remote.put({ _id: MILESTONE_DOCID, created: 1 });
    return { remote, remoteId: (await readCouchDBGCRemoteId(remote))! };
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

it("creates an open generation-zero control and re-joins and removes exact devices", async () => {
    const context = await fixture();
    await expect(enrolGCDevice({ ...context, readChunksOnline: true }, a)).rejects.toThrow("Fetch chunks on demand");
    await expect(enrolGCDevice({ ...context, useEden: true }, a)).rejects.toThrow("Incubate Chunks in Document");
    await expect(enrolGCDevice(context, { ...a, databaseId: " " })).rejects.toThrow("valid");
    await expect(readCouchDBGCControl(context.remote)).resolves.toBeUndefined();
    await enrolGCDevice(context, a);
    const initial = (await readCouchDBGCControl(context.remote))!;
    expect(initial).toMatchObject({ state: "open", completedGeneration: 0, members: [a] });
    await enrolGCDevice(context, a);
    expect((await readCouchDBGCControl(context.remote))?._rev).toBe(initial._rev);

    await enrolGCDevice(context, b);
    const replacement = { ...a, databaseId: "db-new" };
    await expect(enrolGCDevice(context, replacement)).rejects.toThrow("membership");
    await rejoinGCDevice(context, replacement);
    await expect(removeGCDevice(context, a)).rejects.toThrow("no longer enrolled");
    await removeGCDevice(context, b);
    expect((await readCouchDBGCControl(context.remote))?.members).toEqual([replacement]);
});

it("preserves a lock and loses a concurrent CouchDB write with a real 409", async () => {
    const context = await fixture();
    const { remote } = context;
    await enrolGCDevice(context, a);
    const original = (await readCouchDBGCControl(remote))!;
    const put = vi.fn(async (doc: typeof original) => {
        await remote.put({ ...original, owner: a, runId: "locked", state: "preparing", targetGeneration: 1 });
        return await remote.put(doc);
    });
    const connection = {
        id: () => (remote as typeof remote & { id(): Promise<string> }).id(),
        get: remote.get.bind(remote),
        put,
    } as unknown as PouchDB.Database;
    await expect(enrolGCDevice({ ...context, remote: connection }, b)).rejects.toMatchObject({ status: 409 });
    expect(put).toHaveBeenCalledOnce();
    await expect(removeGCDevice(context, a)).rejects.toThrow("locked");
    expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "preparing", members: [a], runId: "locked" });
});

it("rejects rejoin against a revision replaced by another physical database", async () => {
    const context = await fixture();
    await enrolGCDevice(context, a);
    const displayed = await readCouchDBGCControl(context.remote);
    assert(displayed);
    const expectedControl = { exists: true, rev: displayed._rev } as const;

    await rejoinGCDevice(context, { ...a, databaseId: "db-other" });
    const current = await readCouchDBGCControl(context.remote);
    await expect(rejoinGCDevice({ ...context, expectedControl }, { ...a, databaseId: "db-requested" }))
        .rejects.toBeInstanceOf(GCLockConflictError);
    await expect(readCouchDBGCControl(context.remote)).resolves.toEqual(current);
});

it("rejects initial enrolment when the control already exists", async () => {
    const context = await fixture();
    await enrolGCDevice(context, a);
    const current = await readCouchDBGCControl(context.remote);
    const expectedControl = { exists: false } as const;
    await expect(enrolGCDevice({ ...context, expectedControl }, b)).rejects.toBeInstanceOf(GCLockConflictError);
    await expect(readCouchDBGCControl(context.remote)).resolves.toEqual(current);
});

it("rejects a remote identity change after reading the control and before committing membership", async () => {
    const context = await fixture();
    const { remote } = context;
    await enrolGCDevice(context, a);
    const current = await readCouchDBGCControl(remote);
    const milestone = await remote.get<{ created: number }>(MILESTONE_DOCID);
    const readPort: {
        get(id: string, options?: PouchDB.Core.GetOptions): Promise<PouchDB.Core.ExistingDocument<object>>;
    } = remote;
    const get = readPort.get.bind(readPort);
    const read = vi.spyOn(readPort, "get").mockImplementation(async (id, options) => {
        const doc = await get(id, options ?? {});
        if (id === COUCHDB_GC_CONTROL_ID) {
            await remote.put({ ...milestone, created: 2 });
        }
        return doc;
    });
    try {
        await expect(enrolGCDevice(context, b)).rejects.toBeInstanceOf(GCRemoteMismatchError);
    } finally {
        read.mockRestore();
    }
    expect(await readCouchDBGCRemoteId(remote)).not.toBe(context.remoteId);
    await expect(readCouchDBGCControl(remote)).resolves.toEqual(current);
});

it("honours cancellation during the final remote identity read before writing membership", async () => {
    const context = await fixture();
    const { remote } = context;
    await enrolGCDevice(context, a);
    const current = await readCouchDBGCControl(remote);
    const readPort: {
        get(id: string, options?: PouchDB.Core.GetOptions): Promise<PouchDB.Core.ExistingDocument<object>>;
    } = remote;
    const get = readPort.get.bind(readPort);
    let milestoneReads = 0;
    const abort = new AbortController();
    const incompatible = new Error("Eden was enabled during remote verification.");
    const read = vi.spyOn(readPort, "get").mockImplementation(async (id, options) => {
        const doc = await get(id, options ?? {});
        if (id === MILESTONE_DOCID && ++milestoneReads === 2) abort.abort(incompatible);
        return doc;
    });
    const write = vi.spyOn(remote, "put");
    const guarded = { ...context, signal: abort.signal };
    try {
        await expect(removeGCDevice(guarded, a)).rejects.toBe(incompatible);
        expect(milestoneReads).toBe(2);
        expect(write).not.toHaveBeenCalled();
        expect(await readCouchDBGCControl(remote)).toEqual(current);
    } finally {
        read.mockRestore();
        write.mockRestore();
    }
});
