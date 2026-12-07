import type { EntryDoc } from "@lib/common/types.ts";
import { isChunkDocumentId } from "@lib/common/utils.doc.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import { LOCAL_GC_POSITION_ID } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import type { IDatabaseEventService, IReplicationService } from "@lib/services/base/IService.ts";
import { handlers } from "@lib/services/lib/HandlerUtils.ts";
import { afterEach, expect, it, vi } from "vitest";
import { useGCChunkConflictCleanup } from "./gcChunkConflicts.ts";

const open: PouchDB.Database[] = [];
const id = "h:duplicate";
const batch = [
    { _id: id, type: "leaf", data: "same", _rev: "1-winner" },
    { _id: "note.md", type: "plain", children: [id], _rev: "1-note" },
] as PouchDB.Core.ExistingDocument<EntryDoc>[];

async function database() {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    open.push(db);
    await db.put({
        _id: LOCAL_GC_POSITION_ID,
        lastAppliedGC: 0,
        deviceId: "device",
        databaseId: await physicalDatabaseId(db),
        remoteId: "remote",
    });
    await db.bulkDocs(
        [
            { _id: id, _rev: "1-winner", type: "leaf", data: "same" },
            { _id: id, _rev: "1-duplicate", type: "leaf", data: "same" },
            { _id: id, _rev: "1-different", type: "leaf", data: "different" },
        ],
        { new_edits: false }
    );
    return db;
}

function fixture(current: () => PouchDB.Database | undefined) {
    const parse = handlers<IReplicationService>().all("parseSynchroniseResult");
    const onResetDatabase = handlers<IDatabaseEventService>().bailFirstFailure("onResetDatabase");
    const onCloseDatabase = handlers<IDatabaseEventService>().allSettled("onCloseDatabase");
    const log = vi.fn();
    const cleanup = useGCChunkConflictCleanup(
        { parseSynchroniseResult: parse },
        { onResetDatabase, onCloseDatabase },
        current,
        log
    );
    const later = vi.fn(async () => true);
    parse.addHandler(later);
    return { parse, onResetDatabase, onCloseDatabase, later, log, cleanup };
}

afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.destroy()));
});

it("reads uncontested Chunks in two batches and deletes only matching conflict leaves in bulk", async () => {
    const local = await database();
    const { parse, cleanup, log } = fixture(() => local);
    const uncontested = Array.from({ length: 150 }, (_, index): PouchDB.Core.ExistingDocument<EntryDoc> => {
        const chunkId = `h:uncontested-${index}`;
        if (!isChunkDocumentId(chunkId)) {
            throw new Error("Invalid test Chunk ID");
        }
        return { _id: chunkId, _rev: "1-original", type: "leaf", data: "same" };
    });
    await local.bulkDocs(uncontested, { new_edits: false });
    const allDocs = vi.spyOn(local, "allDocs");
    const get = vi.spyOn(local, "get");
    const put = vi.spyOn(local, "put");
    const bulkDocs = vi.spyOn(local, "bulkDocs");

    await parse(uncontested);
    await withExclusivePhysicalDatabaseWrite(local, () => cleanup(local));
    expect(allDocs.mock.calls).toEqual([
        [{ keys: uncontested.slice(0, 100).map(({ _id }) => _id), include_docs: true, conflicts: true }],
        [{ keys: uncontested.slice(100).map(({ _id }) => _id), include_docs: true, conflicts: true }],
    ]);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(bulkDocs).not.toHaveBeenCalled();

    await parse(batch);
    await withExclusivePhysicalDatabaseWrite(local, () => cleanup(local));
    expect(get).toHaveBeenCalledWith(id, { rev: "1-duplicate" });
    expect(get).toHaveBeenCalledWith(id, { rev: "1-different" });
    expect(put).not.toHaveBeenCalled();
    expect(bulkDocs).toHaveBeenCalledExactlyOnceWith([{ _id: id, _rev: "1-duplicate", _deleted: true }]);
    expect((await local.get(id, { conflicts: true }))._conflicts).toEqual(["1-different"]);
    expect(log).not.toHaveBeenCalled();
});

it("records a mixed batch without writing and cleans identical leaves inside the existing lock", async () => {
    const local = await database();
    const { parse, later, cleanup, log } = fixture(() => local);
    await withExclusivePhysicalDatabaseWrite(local, async () => {
        await expect(parse(batch)).resolves.toBe(true);
        expect(later).toHaveBeenCalledExactlyOnceWith(batch);
        expect((await local.get(id, { conflicts: true }))._conflicts).toContain("1-duplicate");
        await cleanup(local);
        expect((await local.get(id, { conflicts: true }))._conflicts).toEqual(["1-different"]);
    });
    expect(log).not.toHaveBeenCalled();
});

it.each(["onResetDatabase", "onCloseDatabase"] as const)(
    "forgets candidates for a retired handle at %s",
    async (event) => {
        const retired = await database();
        const current = await database();
        let selected = retired;
        const fixtureData = fixture(() => selected);
        await fixtureData.parse(batch);
        await fixtureData[event]({ localDatabase: retired } as unknown as LiveSyncLocalDB);
        await fixtureData.parse(batch);
        selected = current;
        await fixtureData.parse(batch);
        await fixtureData.cleanup(retired);
        expect((await retired.get(id, { conflicts: true }))._conflicts).toContain("1-duplicate");
        await fixtureData.cleanup(current);
        expect((await current.get(id, { conflicts: true }))._conflicts).toEqual(["1-different"]);
    }
);

it("logs failures without vetoing the receive batch or the exclusive cleanup", async () => {
    const local = await database();
    const { parse, cleanup, log } = fixture(() => local);
    const corrupt = { _id: null } as unknown as PouchDB.Core.ExistingDocument<EntryDoc>;
    await expect(parse([...batch, corrupt])).resolves.toBe(true);
    const failure = new Error("could not read Chunk winner");
    vi.spyOn(local, "allDocs").mockRejectedValueOnce(failure);
    await expect(withExclusivePhysicalDatabaseWrite(local, () => cleanup(local))).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(failure);
});

it("ignores an unavailable database, missing winners, and a throwing diagnostic sink", async () => {
    const local = await database();
    const unavailable = new Error("database temporarily unavailable");
    const current = vi.fn<() => PouchDB.Database | undefined>(() => local);
    const { parse, cleanup, log, later } = fixture(current);
    current.mockReturnValueOnce(undefined);
    await expect(parse(batch)).resolves.toBe(true);
    await cleanup(local);
    expect((await local.get(id, { conflicts: true }))._conflicts).toContain("1-duplicate");
    current.mockImplementationOnce(() => { throw unavailable; });
    log.mockImplementationOnce(() => { throw new Error("diagnostic failure"); });
    await expect(parse(batch)).resolves.toBe(true);
    expect(log).toHaveBeenCalledWith(unavailable);
    const absent = { ...batch[0], _id: "h:absent" } as typeof batch[number];
    await parse([absent]);
    await expect(cleanup(local)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledTimes(3);
});

it("does not retire a duplicate when the queued Chunk now has an unreadable winner", async () => {
    const local = await database();
    const { parse, cleanup, log } = fixture(() => local);
    await parse(batch);
    const winner = await local.get(id);
    await local.put({ ...winner, isCorrupted: true });
    await withExclusivePhysicalDatabaseWrite(local, () => cleanup(local));
    expect((await local.get(id, { conflicts: true }))._conflicts).toContain("1-duplicate");
    expect(log).not.toHaveBeenCalled();
});

it("keeps the pending Chunk set bounded and still delivers the whole batch", async () => {
    const local = await database();
    const { parse, cleanup, later } = fixture(() => local);
    const chunks = Array.from({ length: 1000 }, (_, index): PouchDB.Core.ExistingDocument<EntryDoc> => {
        const chunkId = `h:missing-${index}`;
        if (!isChunkDocumentId(chunkId)) {
            throw new Error("Invalid test Chunk ID");
        }
        return { _id: chunkId, _rev: "1-missing", type: "leaf", data: "missing" };
    });
    const received = [...chunks, ...batch];
    await expect(parse(received)).resolves.toBe(true);
    await withExclusivePhysicalDatabaseWrite(local, () => cleanup(local));
    expect(later).toHaveBeenCalledExactlyOnceWith(received);
    expect((await local.get(id, { conflicts: true }))._conflicts).toContain("1-duplicate");
});
