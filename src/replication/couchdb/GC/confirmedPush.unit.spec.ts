import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { EventEmitter } from "node:events";
import { MILESTONE_DOCID } from "@lib/common/types.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { collectUnsentGCChunkRefs } from "@lib/serviceFeatures/gcUnsentChunkRefs.ts";
import { LOCAL_GC_POSITION_ID, readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { afterEach, expect, it, vi } from "vitest";
import { couchDBPushOptions, readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { confirmGCSequence, observeGCConfirmedPush, prepareGCConfirmedPush } from "./confirmedPush.ts";
import { COUCHDB_GC_CONTROL_ID, readCouchDBGCControl } from "./controlDocument.ts";

const dbs: PouchDB.Database[] = [];
async function fixture(control = true) {
    const local = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    dbs.push(local, remote);
    await remote.put({ _id: MILESTONE_DOCID, created: 1 });
    async function writeControl() {
        await remote.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0, members: [] });
    }
    if (control) {
        await writeControl();
    }
    const remoteId = (await readCouchDBGCRemoteId(remote))!;
    await local.put({
        _id: LOCAL_GC_POSITION_ID,
        deviceId: "device",
        databaseId: await physicalDatabaseId(local),
        remoteId,
        lastAppliedGC: 0,
    });
    await local.put({ _id: "pushed", type: "plain", children: [] });
    const onError = vi.fn();
    return {
        local,
        remote,
        remoteId,
        onError,
        writeControl,
        prepare: async (mode: "sync" | "pushOnly" | "pullOnly" = "pushOnly") => {
            const control = await readCouchDBGCControl(remote);
            return prepareGCConfirmedPush(local, remote, remoteId, control?._rev, mode, onError);
        },
        position: () => readLocalGCPosition(local),
    };
}

afterEach(async () => {
    await Promise.all(dbs.splice(0).map((db) => db.destroy()));
});

it.each([true, false])("records the exact completed Push sequence (control present: %s)", async (control) => {
    const { local, remote, prepare, position, onError } = await fixture(control);
    const confirm = await prepare();
    const result = await local.replicate.to(remote, couchDBPushOptions());
    await local.put({ _id: "written-after-push" });
    await confirm!.complete(Promise.resolve(result));
    expect((await position())?.lastConfirmedPushSeq).toBe(result.last_seq);
    expect(result.last_seq).toBeLessThan((await local.info()).update_seq);
    expect(onError).not.toHaveBeenCalled();
});

it("leaves the position intact when the control revision changes or the control appears", async () => {
    for (const control of [true, false]) {
        const { local, remote, prepare, position, writeControl } = await fixture(control);
        const confirm = await prepare();
        const result = await local.replicate.to(remote, couchDBPushOptions());
        if (control) {
            await remote.put({ ...(await remote.get(COUCHDB_GC_CONTROL_ID)), completedGeneration: 1 });
        } else {
            await writeControl();
        }
        await confirm!.complete(Promise.resolve(result));
        expect((await position())?.lastConfirmedPushSeq).toBeUndefined();
    }
});

it("ignores Pull-only, cancellation, denied writes, partial sync and failed Push", async () => {
    const { prepare, position, onError } = await fixture();
    expect(await prepare("pullOnly")).toBeUndefined();
    const confirm = (await prepare())!;
    const complete = { ok: true, status: "complete", errors: [], doc_write_failures: 0, last_seq: 5 };
    await confirm.complete(Promise.resolve({ ...complete, status: "cancelled" }));
    await confirm.complete(Promise.resolve({ ...complete, doc_write_failures: 1 }));
    await (await prepare("sync"))!.complete(Promise.resolve({ push: complete }));
    const failure = new Error("push failed");
    await confirm.complete(Promise.reject(failure));
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect((await position())?.lastConfirmedPushSeq).toBeUndefined();
});

it("records an error-free bidirectional replication at its native Push sequence", async () => {
    const { local, remote, prepare, position } = await fixture();
    await remote.put({ _id: "pull-only" });
    const confirm = (await prepare("sync"))!;
    const result = await local.sync(remote, { push: couchDBPushOptions() });
    await confirm.complete(Promise.resolve(result));
    expect((await position())?.lastConfirmedPushSeq).toBe(result.push!.last_seq);
});

it("stops at a denied revision skipped by a later successful Push, then catches up after retry", async () => {
    const { local, remote, prepare, position } = await fixture();
    await local.bulkDocs(Array.from({ length: 200 }, (_, i) => ({ _id: `confirmed-${i}` })));
    const { last_seq: prefix } = await local.replicate.to(remote, couchDBPushOptions());
    const denied = await local.put({ _id: "denied" });
    const deniedSeq = (await local.info()).update_seq;
    await (await prepare())!.complete(
        Promise.resolve({
            ok: true,
            status: "complete",
            last_seq: deniedSeq,
            doc_write_failures: 1,
            errors: [{ name: "forbidden" }],
        })
    );
    expect((await position())?.lastConfirmedPushSeq).toBeUndefined();

    await local.put({ _id: "later" });
    const skipped = await local.replicate.to(remote, { ...couchDBPushOptions(), since: deniedSeq });
    expect(skipped.doc_write_failures).toBe(0);
    await expect(remote.get("denied")).rejects.toMatchObject({ status: 404 });
    await (await prepare())!.complete(Promise.resolve(skipped));
    expect((await position())?.lastConfirmedPushSeq).toBe(prefix);
    await (await prepare())!.complete(Promise.resolve(skipped));
    expect((await position())?.lastConfirmedPushSeq).toBe(prefix);

    await local.remove("denied", denied.rev);
    const retried = await local.replicate.to(remote, couchDBPushOptions());
    await (await prepare())!.complete(Promise.resolve(retried));
    expect((await position())?.lastConfirmedPushSeq).toBe(retried.last_seq);
});

it("confirms only the Push child's clean pause after a native checkpoint", async () => {
    const push = new EventEmitter();
    const pull = new EventEmitter();
    const confirm = vi.fn(async () => {});
    const stop = observeGCConfirmedPush({ push, pull }, confirm)!;
    pull.emit("checkpoint", { checkpoint: 10 });
    pull.emit("paused");
    push.emit("paused");
    push.emit("checkpoint", { checkpoint: 5 });
    push.emit("paused");
    push.emit("checkpoint", { checkpoint: 6 });
    push.emit("paused", new Error("network"));
    push.emit("paused");
    await stop();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5);
});

it("keeps all leaves of a denied document edited beyond the verified Push boundary", async () => {
    const { local, remote, remoteId, prepare, position } = await fixture();
    await local.bulkDocs([{ _id: "second" }, { _id: "third" }, { _id: "fourth" }]);
    await local.replicate.to(remote, couchDBPushOptions());
    const denied = await local.put({ _id: "denied", type: "plain", children: ["h:denied"] });
    const deniedSeq = (await local.info()).update_seq;
    expect(deniedSeq).toBe(5);
    await local.bulkDocs(Array.from({ length: 5 }, (_, i) => ({ _id: `later-${i}` })));
    const confirmation = (await prepare())!;
    const push = await local.replicate.to(remote, { ...couchDBPushOptions(), since: deniedSeq });
    expect(push.last_seq).toBe(10);

    await local.bulkDocs([{ _id: denied.id, _rev: "1-offline", type: "plain", children: ["h:edited"] }], {
        new_edits: false,
    });
    expect((await local.info()).update_seq).toBe(11);
    await expect(remote.get(denied.id)).rejects.toMatchObject({ status: 404 });
    await confirmation.complete(Promise.resolve(push));
    expect((await position())?.lastConfirmedPushSeq).toBe(10);

    const retained = await collectUnsentGCChunkRefs({ local, remote, remoteId, members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false });
    expect(new Set(retained.chunkIds)).toEqual(new Set(["h:denied", "h:edited"]));
});

it("discards a proved prefix when the CouchDB identity changes during confirmation", async () => {
    const { local, remote, remoteId, position } = await fixture();
    const result = await local.replicate.to(remote, couchDBPushOptions());
    const dbPosition = (await position())!;
    const control = await remote.get(COUCHDB_GC_CONTROL_ID);
    const actualRevsDiff = remote.revsDiff.bind(remote);
    const diff = vi.spyOn(remote, "revsDiff").mockImplementation(async (docs) => {
        const proof = await actualRevsDiff(docs);
        await remote.put({ ...(await remote.get(MILESTONE_DOCID)), created: 2 });
        return proof;
    });
    await confirmGCSequence({ local, remote, remoteId, databaseId: dbPosition.databaseId, controlRev: control._rev },
        result.last_seq);
    expect(diff).toHaveBeenCalled();
    expect((await position())?.lastConfirmedPushSeq).toBeUndefined();
});

it("does not query revisions for invalid, repeated, or backwards checkpoints", async () => {
    const { local, remote, prepare, position, onError } = await fixture();
    const checkpoint = (await prepare())!.checkpoint;
    const result = await local.replicate.to(remote, couchDBPushOptions());
    await checkpoint(result.last_seq);
    const diff = vi.spyOn(remote, "revsDiff");
    await checkpoint({ invalid: true });
    await checkpoint(String(result.last_seq));
    await checkpoint(0);
    expect(diff).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect((await position())?.lastConfirmedPushSeq).toBe(result.last_seq);
});

it("rechecks the control after revision proof and logs without persisting a failed proof", async () => {
    const { local, remote, prepare, position, onError } = await fixture();
    const confirm = (await prepare())!;
    const { last_seq } = await local.replicate.to(remote, couchDBPushOptions());
    const realDiff = remote.revsDiff.bind(remote);
    const failure = new Error("revision query failed");
    const diff = vi.spyOn(remote, "revsDiff").mockRejectedValueOnce(failure);
    await confirm.checkpoint(last_seq);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect((await position())?.lastConfirmedPushSeq).toBeUndefined();
    diff.mockImplementationOnce(async (options) => {
        const proof = await realDiff(options);
        await remote.put({ ...(await remote.get(COUCHDB_GC_CONTROL_ID)), completedGeneration: 1 });
        return proof;
    });
    await confirm.checkpoint(last_seq);
    expect((await position())?.lastConfirmedPushSeq).toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
});
