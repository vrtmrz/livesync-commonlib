import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { LOCAL_GC_POSITION_ID } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import * as retainedRefs from "@lib/replication/GC/retainedRefs.ts";
import { afterEach, expect, it, vi } from "vitest";
import { collectUnsentGCChunkRefs } from "./gcUnsentChunkRefs.ts";

const dbs: PouchDB.Database[] = [];
function database() {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    dbs.push(db);
    return db;
}

afterEach(async () => {
    await Promise.all(dbs.splice(0).map((db) => db.destroy()));
});

async function putLeaf(db: PouchDB.Database, id: string, ids: string[], child: string, generation = ids.length) {
    await db.bulkDocs(
        [
            {
                _id: id,
                _rev: `${generation}-${ids[0]}`,
                _revisions: { start: generation, ids },
                type: "plain",
                children: [child],
            },
        ],
        { new_edits: false }
    );
}

it("protects 150 shared Metadata winners with two keyed batches and no remote Gets", async () => {
    const local = database();
    const remote = database();
    const documents = Array.from({ length: 150 }, (_, index) => ({
        _id: `note-${index}`, _rev: "1-original", type: "plain", children: [`h:chunk-${index}`],
    }));
    await local.bulkDocs(documents, { new_edits: false });
    await local.bulkDocs(Array.from({ length: 70 }, (_, index) => ({
        _id: `h:stored-${index}`, type: "leaf", data: `chunk-${index}`,
    })));
    await remote.bulkDocs(documents, { new_edits: false });
    const changes = vi.spyOn(local, "changes");
    const localRows = vi.spyOn(local, "allDocs");
    const remoteRows = vi.spyOn(remote, "allDocs");
    const remoteGet = vi.spyOn(remote, "get");

    const result = await collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
    });

    expect(new Set(result.chunkIds)).toEqual(new Set(documents.flatMap(({ children }) => children)));
    expect(remoteGet).not.toHaveBeenCalled();
    expect(changes.mock.calls.length).toBeGreaterThan(1);
    let since: string | number = 0;
    for (const [index, [options]] of changes.mock.calls.entries()) {
        expect(options).toMatchObject({ since, style: "all_docs", limit: 100 });
        expect(options?.include_docs).toBeFalsy();
        const page: PouchDB.Core.ChangesResponse<object> = await changes.mock.results[index].value;
        expect(page.results.length).toBeLessThanOrEqual(100);
        expect(page.results.every((change) => change.doc === undefined)).toBe(true);
        since = page.last_seq;
    }
    expect(since).toBe((await local.info()).update_seq);
    for (const reads of [localRows, remoteRows]) {
        const keyedReads = reads.mock.calls.map(([options]) => options)
            .filter((options) => options && "keys" in options);
        expect(keyedReads).toEqual([
            { keys: expect.any(Array), include_docs: true, conflicts: true },
            { keys: expect.any(Array), include_docs: true, conflicts: true },
        ]);
        expect(keyedReads.map((options) => options && "keys" in options && options.keys.length)).toEqual([100, 50]);
    }
    expect(remoteRows).toHaveBeenCalledTimes(2);
});

it("rejects malformed remote children even when the local winner has the same revision", async () => {
    const local = database();
    const remote = database();
    await putLeaf(local, "note", ["shared"], "h:valid");
    await putLeaf(remote, "note", ["shared"], "invalid-child");
    const remoteGet = vi.spyOn(remote, "get");

    await expect(collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
    })).rejects.toThrow("Invalid Metadata children during Coordinated GC.");
    expect(remoteGet).not.toHaveBeenCalled();
});

it("protects every changed Metadata leaf and both local and remote merge bases", async () => {
    const local = database();
    const remote = database();
    await putLeaf(local, "already-confirmed", ["root"], "h:already-confirmed");
    await putLeaf(local, "divergent", ["root"], "h:remote-merge-base");
    await putLeaf(local, "divergent", ["base", "root"], "h:local-merge-base");
    await putLeaf(remote, "divergent", ["root"], "h:remote-merge-base");
    await putLeaf(remote, "divergent", ["remote", "root"], "h:remote-leaf");
    await local.put({
        _id: LOCAL_GC_POSITION_ID,
        lastAppliedGC: 0,
        deviceId: "device",
        databaseId: await physicalDatabaseId(local),
        remoteId: "remote",
        lastConfirmedPushSeq: (await local.info()).update_seq,
    });
    await putLeaf(local, "divergent", ["edit", "base", "root"], "h:unsent");
    await putLeaf(local, "divergent", ["conflict", "base", "root"], "h:conflicting");
    const request = { local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false };
    const remoteGet = vi.spyOn(remote, "get");
    const contribution = await collectUnsentGCChunkRefs(request);
    expect(remoteGet).toHaveBeenCalledWith("divergent", { open_revs: "all", revs: true });
    expect(contribution).toMatchObject({ source: "unsent-local", coverage: "complete", requirement: "required" });
    expect(new Set(contribution.chunkIds)).toEqual(
        new Set(["h:unsent", "h:conflicting", "h:remote-leaf", "h:local-merge-base", "h:remote-merge-base"])
    );
    await expect(collectUnsentGCChunkRefs({ ...request, remoteId: "another" })).rejects.toThrow("another database");
    await local.compact();
    const compacted = await collectUnsentGCChunkRefs(request);
    expect(compacted).toMatchObject({ coverage: "complete", requirement: "required" });
    expect(new Set(compacted.chunkIds)).toEqual(
        new Set(["h:unsent", "h:conflicting", "h:remote-leaf", "h:remote-merge-base"])
    );
});

it.each([false, true])("protects a Metadata conflict under a non-Metadata winner (Push confirmed: %s)", async (confirmed) => {
    const local = database();
    const remote = database();
    const id = "mixed.md";
    const docs = [
        { _id: id, _rev: "1-z", type: "versioninfo" },
        { _id: id, _rev: "1-a", type: "plain", children: ["h:required"] },
    ];
    await local.bulkDocs(docs, { new_edits: false });
    if (confirmed) {
        await remote.bulkDocs(docs, { new_edits: false });
        await local.put({
            _id: LOCAL_GC_POSITION_ID,
            lastAppliedGC: 0,
            deviceId: "device",
            databaseId: await physicalDatabaseId(local),
            remoteId: "remote",
            lastConfirmedPushSeq: (await local.info()).update_seq,
        });
    }
    expect(await local.get(id, { conflicts: true })).toMatchObject({ type: "versioninfo", _conflicts: ["1-a"] });

    await expect(collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
    })).resolves.toMatchObject({ coverage: "complete", chunkIds: ["h:required"] });
});

it("protects the common parent of a conflict already covered by the Push checkpoint", async () => {
    const local = database();
    const remote = database();
    for (const db of [local, remote]) {
        await putLeaf(db, "conflicted", ["root"], "h:base");
        await putLeaf(db, "conflicted", ["left", "root"], "h:left");
        await putLeaf(db, "conflicted", ["right", "root"], "h:right");
    }
    await local.put({
        _id: LOCAL_GC_POSITION_ID,
        lastAppliedGC: 0,
        deviceId: "device",
        databaseId: await physicalDatabaseId(local),
        remoteId: "remote",
        lastConfirmedPushSeq: (await local.info()).update_seq,
    });
    const result = await collectUnsentGCChunkRefs({ local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false });
    expect(new Set(result.chunkIds)).toEqual(new Set(["h:base", "h:left", "h:right"]));
});

it.each([false, true])(
    "keeps both live leaves without a known common parent (one complete branch: %s)",
    async (complete) => {
        const local = database();
        const remote = database();
        await putLeaf(local, "branched", ["left", "left-root"], "h:left", complete ? 2 : 5);
        await putLeaf(remote, "branched", ["right", "right-root"], "h:right", 5);
        const result = collectUnsentGCChunkRefs({ local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false });
        const retained = await result;
        expect(retained).toMatchObject({ coverage: "complete", requirement: "required" });
        expect(new Set(retained.chunkIds)).toEqual(new Set(["h:left", "h:right"]));
    }
);

it("uses the remote's longer history to connect truncated local branches", async () => {
    const local = database();
    const remote = database();
    await putLeaf(local, "branched", ["left", "leftparent"], "h:left", 4);
    await putLeaf(local, "branched", ["right", "rightparent"], "h:right", 4);
    await putLeaf(remote, "branched", ["root"], "h:base");
    await putLeaf(remote, "branched", ["older", "root"], "h:merge-base");
    await putLeaf(remote, "branched", ["leftparent", "older", "root"], "h:left-parent");
    await putLeaf(remote, "branched", ["rightparent", "older", "root"], "h:right-parent");
    const result = await collectUnsentGCChunkRefs({ local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false });
    expect(new Set(result.chunkIds)).toEqual(
        new Set(["h:left", "h:right", "h:left-parent", "h:right-parent", "h:merge-base"])
    );
});

it.each(["local", "remote"] as const)("still rejects an invalid live leaf on the %s", async (invalid) => {
    const local = database();
    const remote = database();
    await putLeaf(local, "branched", ["left", "root"], invalid === "local" ? "invalid" : "h:left");
    await putLeaf(remote, "branched", ["right", "root"], invalid === "remote" ? "invalid" : "h:right");
    await expect(
        collectUnsentGCChunkRefs({ local, remote, remoteId: "remote", members: [], pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false })
    ).rejects.toThrow("Invalid Metadata children during Coordinated GC");
});

it("protects a remote-only conflict and its common parent using the supplied document ID", async () => {
    const local = database();
    const remote = database();
    await putLeaf(remote, "remote-only", ["root"], "h:base");
    await putLeaf(remote, "remote-only", ["left", "root"], "h:left");
    await putLeaf(remote, "remote-only", ["right", "root"], "h:right");
    const result = await collectUnsentGCChunkRefs({
        local,
        remote,
        remoteId: "remote",
        members: [],
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
        remoteConflictIds: ["remote-only"],
    });
    expect(new Set(result.chunkIds)).toEqual(new Set(["h:base", "h:left", "h:right"]));
});

it("protects a remote-only Metadata conflict under a non-Metadata winner", async () => {
    const local = database();
    const remote = database();
    const id = "mixed.md";
    await remote.bulkDocs(
        [
            { _id: id, _rev: "1-z", type: "versioninfo" },
            { _id: id, _rev: "1-a", type: "plain", children: ["h:required"] },
        ],
        { new_edits: false }
    );
    expect(await remote.get(id, { conflicts: true })).toMatchObject({ type: "versioninfo", _conflicts: ["1-a"] });

    await expect(
        collectUnsentGCChunkRefs({
            local,
            remote,
            remoteId: "remote",
            members: [],
            pinCodec: PASS_THROUGH_TEXT_CODEC,
            encrypted: false,
            remoteConflictIds: [id],
        })
    ).resolves.toMatchObject({ coverage: "complete", chunkIds: ["h:required"] });
});

it("refuses to retain a checkpoint from a different remote even if there are no local changes", async () => {
    const local = database();
    const remote = database();
    await local.put({
        _id: LOCAL_GC_POSITION_ID, deviceId: "member", databaseId: await physicalDatabaseId(local),
        remoteId: "previous", lastAppliedGC: 1,
    });
    const changes = vi.spyOn(local, "changes");
    await expect(collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [], encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
    })).rejects.toThrow("another database");
    expect(changes).not.toHaveBeenCalled();
});

it("excludes deleted Metadata from the retained chunks", async () => {
    const local = database();
    const remote = database();
    await local.put({ _id: "deleted.md", type: "plain", deleted: true, children: ["h:removed"] });
    const result = await collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [],
        encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
    });
    expect(result.chunkIds).toEqual([]);
});

it("fails closed when an unsent leaf advances between the changes feed and the leaf read", async () => {
    const local = database();
    const remote = database();
    const leaf = await local.put({ _id: "draft.md", type: "plain", children: ["h:old"] });
    const readRows = retainedRefs.readGCMetadataRows;
    const scan = vi.spyOn(retainedRefs, "readGCMetadataRows").mockImplementationOnce(async (db) => {
        const rows = await readRows(db);
        await local.put({ _id: leaf.id, _rev: leaf.rev, type: "plain", children: ["h:new"] });
        return rows;
    });
    try {
        await expect(collectUnsentGCChunkRefs({
            local, remote, remoteId: "remote", members: [], encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
        })).rejects.toThrow("Metadata leaves changed during the Coordinated GC protection scan");
        expect((await local.get<{ children: string[] }>(leaf.id)).children).toEqual(["h:new"]);
    } finally {
        scan.mockRestore();
    }
});

it("propagates a remote read failure instead of treating it as an absent leaf", async () => {
    const local = database();
    const remote = database();
    await putLeaf(local, "draft.md", ["root"], "h:draft");
    const failure = new Error("remote read failed");
    const get = vi.spyOn(remote, "get").mockRejectedValueOnce(failure);
    await expect(collectUnsentGCChunkRefs({
        local, remote, remoteId: "remote", members: [], encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
    })).rejects.toBe(failure);
    expect(get).toHaveBeenCalledWith("draft.md", { open_revs: "all", revs: true });
});
