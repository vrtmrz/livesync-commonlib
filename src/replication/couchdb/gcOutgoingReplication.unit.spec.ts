import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, type DocumentID, type EntryDoc, type FilePathWithPrefix } from "@lib/common/types.ts";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { prepareGcTransfer } from "./gcOutgoingReplication.ts";
import { DEVICE_AGREEMENT_CONTROL_ID, type DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { readGcLocalState, writeGcLocalState, type GcLocalBinding } from "./gcGenerationState.ts";
import { buildGcGenerationResult } from "./gcGeneration.ts";

PouchDB.plugin(MemoryAdapter);

async function prepare(
    binding: GcLocalBinding,
    authority: DeviceAgreementAuthority,
    local: PouchDB.Database<EntryDoc>
) {
    return await prepareGcTransfer(
        DEFAULT_SETTINGS,
        {
            db: local,
            read: async (operation) => await operation(local),
            managers: {
                hashManager: {} as never,
                chunkManager: { clearCaches: vi.fn(), getCachedChunk: vi.fn() },
            },
        },
        new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" }),
        {
            readLocalMergeSettings: () => DEFAULT_SETTINGS,
            readAdmission: async () => ({ binding, authority, deviceIds: [binding.deviceId] }),
            resultPages: { read: async () => undefined },
            serviceRepairs: async () => false,
            requestRepair: async () => {},
            checkActive: () => {},
            getTransferSignal: () => undefined,
            checkControlPerBatch: false,
        }
    );
}

describe("initial CouchDB GC Head acknowledgement", () => {
    it("announces a formally enrolled G0 baseline on first sync and retry", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        const binding = { remoteId: "a".repeat(64), deviceId: "device-a", databaseId: await local.id() };
        const authority: DeviceAgreementAuthority = {
            revision: "1-control",
            deviceIds: [binding.deviceId],
            members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
            gc: { state: "open", completedGeneration: 0 },
        };

        try {
            const first = await prepare(binding, authority, local);
            expect(first.applied).toEqual({ ...binding, lastAppliedGC: 0 });

            const retry = await prepare(binding, authority, local);
            expect(retry.applied).toEqual({ ...binding, lastAppliedGC: 0 });
        } finally {
            await local.destroy();
        }
    });

    it("does not announce G0 for a prior agreement-only control", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        const binding = { remoteId: "b".repeat(64), deviceId: "device-b", databaseId: await local.id() };
        const authority: DeviceAgreementAuthority = {
            revision: "1-control",
            deviceIds: [binding.deviceId],
            members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
        };

        try {
            const result = await prepare(binding, authority, local);
            expect(result.applied).toBeUndefined();
        } finally {
            await local.destroy();
        }
    });

    const transferCases = [
        { batch: "Metadata", doc: { _id: "after-lock.md", type: "plain", children: [] } },
        { batch: "Chunk", doc: { _id: "h:chunk", type: "leaf", data: "late bytes" } },
        { batch: "tombstone", doc: { _id: "after-lock.md", _deleted: true } },
    ].flatMap((batch) => (["lock", "removal"] as const).map((transition) => ({ ...batch, transition })));
    it.each(transferCases)("fences a $batch push and a pull after $transition", async ({ doc, transition }) => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        const binding = { remoteId: "c".repeat(64), deviceId: "device-c", databaseId: await local.id() };
        const peer = { deviceId: "device-a", databaseId: "peer-db" };
        const member = { deviceId: binding.deviceId, databaseId: binding.databaseId };
        const authority: DeviceAgreementAuthority = {
            revision: "1-control",
            deviceIds: [peer.deviceId, binding.deviceId],
            members: [peer, member],
            gc: { state: "open", completedGeneration: 0 },
        };
        const initialControl = {
            _id: DEVICE_AGREEMENT_CONTROL_ID,
            _rev: "1-control",
            version: 1,
            remoteId: binding.remoteId,
            members: authority.members,
            gc: authority.gc,
        };
        let control: typeof initialControl & { excluded?: typeof authority.members } = initialControl;
        const remote = {
            allDocs: vi.fn(async () => ({
                rows: [{ key: control._id, id: control._id, value: { rev: control._rev }, doc: control }],
            })),
            bulkDocs: vi.fn().mockResolvedValue([]),
            bulkGet: vi.fn().mockResolvedValue({ results: [] }),
        };
        const outgoingMetadata = (id: string) => ({
            _id: id as never,
            _rev: "1-local",
            type: "plain",
            children: [],
        });

        try {
            const prepared = await prepareGcTransfer(
                DEFAULT_SETTINGS,
                {
                    db: local,
                    read: async (operation) => await operation(local),
                    managers: {
                        hashManager: {} as never,
                        chunkManager: { clearCaches: vi.fn(), getCachedChunk: vi.fn() },
                    },
                },
                remote as never,
                {
                    readLocalMergeSettings: () => DEFAULT_SETTINGS,
                    readAdmission: async () => ({ binding, authority, deviceIds: authority.deviceIds }),
                    resultPages: { read: async () => undefined },
                    serviceRepairs: async () => false,
                    requestRepair: async () => {},
                    checkActive: () => {},
                    getTransferSignal: () => undefined,
                    checkControlPerBatch: false,
                }
            );

            await prepared.target.bulkDocs([outgoingMetadata("before-lock.md") as never], { new_edits: false });
            expect(remote.allDocs).toHaveBeenCalledOnce();
            expect(remote.bulkDocs).toHaveBeenCalledOnce();

            control =
                transition === "lock"
                    ? {
                          ...control,
                          _rev: "2-control",
                          gc: {
                              state: "preparing",
                              completedGeneration: 0,
                              runId: "run",
                              owner: peer.deviceId,
                              started: 1,
                          },
                      }
                    : { ...control, _rev: "2-control", version: 2, members: [peer], excluded: [member] };
            await expect(
                prepared.target.bulkDocs([{ ...doc, _rev: "1-local" } as never], { new_edits: false })
            ).rejects.toThrow("admission has changed");
            await expect(prepared.target.bulkGet({ docs: [{ id: "incoming.md" }] })).rejects.toThrow(
                "admission has changed"
            );
            expect(remote.allDocs).toHaveBeenCalledTimes(3);
            expect(remote.bulkDocs).toHaveBeenCalledOnce();
            expect(remote.bulkGet).not.toHaveBeenCalled();
        } finally {
            await local.destroy();
        }
    });
});

type LocalRevision = {
    ancestry: string[];
    path?: string;
    mtime?: number;
    deleted?: boolean;
} & ({ children: string[] } | { inline: { data: string | string[]; type?: "notes" } });

const baseChunkId = "h:base" as DocumentID;
const fileId = "conflicted.md" as DocumentID;
const defaultBase: LocalRevision = { ancestry: ["base"], children: [baseChunkId] };

async function putLocalConflictRevision(db: PouchDB.Database<EntryDoc>, revision: LocalRevision) {
    const { ancestry, path = fileId, deleted, mtime = ancestry.length } = revision;
    const body = "inline" in revision ? revision.inline : { type: "plain" as const, children: revision.children };
    await db.bulkDocs(
        [
            {
                _id: fileId,
                _rev: `${ancestry.length}-${ancestry[0]}`,
                _revisions: { start: ancestry.length, ids: ancestry },
                path: path as FilePathWithPrefix,
                mtime,
                ctime: 1,
                size: 1,
                eden: {},
                ...body,
                deleted,
            },
        ],
        { new_edits: false }
    );
}

async function createConflictCatchUp({
    left = { ancestry: ["left", "base"], children: ["h:left"] },
    right = { ancestry: ["right", "base"], children: ["h:right"] },
    base = defaultBase,
    olderBase,
    third,
    retainBaseChunkLocally = true,
    recordDeletion = true,
    priorDeletion = false,
    localMergeSettings = DEFAULT_SETTINGS,
    checkActive = () => {},
}: {
    left?: LocalRevision;
    right?: LocalRevision | null;
    base?: LocalRevision | null;
    olderBase?: LocalRevision;
    third?: LocalRevision;
    retainBaseChunkLocally?: boolean;
    recordDeletion?: boolean;
    priorDeletion?: boolean;
    localMergeSettings?: typeof DEFAULT_SETTINGS;
    checkActive?: () => void;
} = {}) {
    const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
    onTestFinished(async () => {
        await Promise.all([local.destroy(), remote.destroy()]);
    });
    const binding = { remoteId: "d".repeat(64), deviceId: "device-a", databaseId: await local.id() };
    const chunk = { _id: baseChunkId, type: "leaf" as const, data: "base contents" };
    if (retainBaseChunkLocally) {
        await local.put(chunk);
    }
    await local.bulkDocs(
        Object.entries({ left: "left", right: "right", whole: "same bytes", first: "same ", rest: "bytes" }).map(
            ([id, data]) => ({ _id: `h:${id}` as DocumentID, type: "leaf" as const, data })
        )
    );
    const remoteChunk = await remote.put(chunk);
    const tombstone = await remote.remove(baseChunkId, remoteChunk.rev);
    const deletion = { id: baseChunkId, rev: tombstone.rev };
    const generation = priorDeletion ? 2 : 1;
    const deletions = recordDeletion && !priorDeletion ? [deletion] : [];
    const { control, pages } = buildGcGenerationResult(binding.remoteId, generation, deletions);
    const pageById = new Map(pages.map((page) => [page._id, { ...page, _rev: "0-1" }]));
    const authority: DeviceAgreementAuthority = {
        revision: `${generation + 1}-control`,
        deviceIds: [binding.deviceId],
        members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
        gc: control,
    };
    for (const revision of [olderBase, base, left, right, third]) {
        if (revision) {
            await putLocalConflictRevision(local, revision);
        }
    }
    const baseline = await writeGcLocalState(local, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
    if (priorDeletion) {
        await writeGcLocalState(local, binding, baseline, {
            lastAppliedGC: 1,
            rechecks: new Map([[deletion.id, deletion.rev]]),
        });
    }
    const sequenceBeforeObservation = (await local.info()).update_seq;
    const requestRepair = vi.fn(async () => {});
    const readLocalMergeSettings = vi.fn(() => localMergeSettings);
    const prepare = () =>
        prepareGcTransfer(
            DEFAULT_SETTINGS,
            {
                db: local,
                read: async (operation) => await operation(local),
                managers: {
                    hashManager: {
                        initialise: async () => {},
                        computeHashWithoutEncryption: async (data: string) => (data === chunk.data ? "base" : "wrong"),
                    } as never,
                    chunkManager: { clearCaches: vi.fn(), getCachedChunk: vi.fn() },
                },
            },
            remote,
            {
                readLocalMergeSettings,
                readAdmission: async () => ({ binding, authority, deviceIds: [binding.deviceId] }),
                resultPages: { read: async (id) => pageById.get(id) },
                serviceRepairs: async () => false,
                requestRepair,
                checkActive,
                getTransferSignal: () => undefined,
                checkControlPerBatch: false,
            }
        );
    return {
        local,
        remote,
        binding,
        chunk,
        deletion,
        prepare,
        requestRepair,
        readLocalMergeSettings,
        sequenceBeforeObservation,
    };
}

describe("CouchDB GC catch-up for local conflicts", () => {
    it("restores a Chunk used only by the local merge base before applying the generation", async () => {
        const { local, remote, binding, chunk, prepare, sequenceBeforeObservation } = await createConflictCatchUp();
        const readRemote = vi.spyOn(remote, "allDocs");
        const writePosition = vi.spyOn(local, "put");
        const changes = vi.spyOn(local, "changes");

        const result = await prepare();

        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
        expect(readRemote).toHaveBeenCalledTimes(2);
        expect(readRemote.mock.invocationCallOrder[1]).toBeLessThan(writePosition.mock.invocationCallOrder[0]);
        expect(result.applied).toEqual({ ...binding, lastAppliedGC: 1 });
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            lastAppliedGC: 1,
            rechecks: new Map(),
        });
        expect((await local.info()).update_seq).toBe(sequenceBeforeObservation);
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        expect(changes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ since: 0, style: "all_docs" }));
    });

    it("repairs an outstanding recheck referenced by the base when the new generation has no deletions", async () => {
        const { local, remote, binding, chunk, prepare } = await createConflictCatchUp({ priorDeletion: true });
        const changes = vi.spyOn(local, "changes");

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 2 } });

        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
        expect(changes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ since: 0, style: "all_docs" }));
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            lastAppliedGC: 2,
            rechecks: new Map(),
        });
    });

    it("preserves the base when equal bytes use different Chunk lists without reading those Chunks", async () => {
        const { local, remote, chunk, prepare } = await createConflictCatchUp({
            left: { ancestry: ["left", "base"], children: ["h:whole"] },
            right: { ancestry: ["right", "base"], children: ["h:first", "h:rest"] },
        });
        const get = vi.spyOn(local, "get");
        const bulkGet = vi.spyOn(local, "bulkGet");

        await prepare();

        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
        expect(get.mock.calls.filter(([id]) => id.startsWith("h:")).map(([id]) => id)).toEqual([baseChunkId]);
        expect(bulkGet.mock.calls.flatMap(([options]) => options.docs.map(({ id }) => id))).toEqual([fileId, fileId]);
    });

    it.each([
        {
            name: "the leaves use the same Chunk representation",
            left: { ancestry: ["left", "base"], children: ["h:left"] },
            right: { ancestry: ["right", "base"], children: ["h:left"] },
        },
        {
            name: "the legacy inline string and fragments contain the same bytes",
            left: { ancestry: ["left", "base"], inline: { type: "notes" as const, data: "same bytes" } },
            right: { ancestry: ["right", "base"], inline: { data: ["same ", "bytes"] } },
        },
        {
            name: "the exact recorded filenames differ in case",
            left: { ancestry: ["left", "base"], path: "Conflicted.md", children: ["h:left"] },
        },
        {
            name: "a recorded filename is absent",
            left: { ancestry: ["left", "base"], path: "", children: ["h:left"] },
        },
        {
            name: "the selected conflict is a logical deletion",
            left: { ancestry: ["left", "base"], children: ["h:left"], deleted: true },
        },
        {
            name: "the conflict type has no automatic merge",
            left: { ancestry: ["left", "base"], path: "conflicted.bin", children: ["h:left"] },
            right: { ancestry: ["right", "base"], path: "conflicted.bin", children: ["h:right"] },
        },
        {
            name: "automatic merge is disabled locally",
            localMergeSettings: { ...DEFAULT_SETTINGS, disableMarkdownAutoMerge: true },
        },
        { name: "the file has only a straight-line draft", right: null },
    ])("does not read ancestry when $name", async ({ left, right, localMergeSettings }) => {
        const { local, remote, binding, deletion, prepare } = await createConflictCatchUp({
            left,
            right,
            localMergeSettings,
        });
        const get = vi.spyOn(local, "get");
        const readRemote = vi.spyOn(remote, "allDocs");

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(get.mock.calls.some(([, options]) => options && "revs_info" in options)).toBe(false);
        expect(readRemote).not.toHaveBeenCalled();
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            lastAppliedGC: 1,
            rechecks: new Map([[deletion.id, deletion.rev]]),
        });
    });

    it("uses a normalised recorded path with an eligible structured-data extension", async () => {
        const { remote, chunk, prepare } = await createConflictCatchUp({
            left: { ancestry: ["left", "base"], path: "café.json", children: ["h:left"] },
            right: { ancestry: ["right", "base"], path: "café.json", children: ["h:right"] },
            localMergeSettings: { ...DEFAULT_SETTINGS, pathNormalizationVersion: 1 },
        });
        await prepare();
        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
    });

    it("selects the nearest base of the first pair using the conflict manager's equal-generation mtime order", async () => {
        const { remote, chunk, prepare } = await createConflictCatchUp({
            olderBase: { ancestry: ["root"], children: ["h:old-base"] },
            base: { ancestry: ["near", "root"], children: [baseChunkId] },
            left: { ancestry: ["aaaa", "near", "root"], children: ["h:left"], mtime: 100 },
            right: { ancestry: ["zzzz", "near", "root"], children: ["h:right"], mtime: 200 },
            third: { ancestry: ["bbbb", "alternate", "root"], children: ["h:whole"], mtime: 300 },
        });
        await prepare();
        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
    });

    it("applies the generation without a common base when the ancestor body is unavailable", async () => {
        const { local, remote, binding, deletion, prepare } = await createConflictCatchUp({ base: null });
        const get = vi.spyOn(local, "get");
        const readRemote = vi.spyOn(remote, "allDocs");

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(get).toHaveBeenCalledWith(fileId, { rev: "2-left", revs_info: true });
        expect(get).toHaveBeenCalledWith(fileId, { rev: "2-right", revs_info: true });
        expect(get).not.toHaveBeenCalledWith(fileId, { rev: "1-base" });
        expect(readRemote).not.toHaveBeenCalled();
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            rechecks: new Map([[deletion.id, deletion.rev]]),
        });
    });

    it("does not start a scan without rechecks", async () => {
        const { local, remote, binding, prepare, readLocalMergeSettings } = await createConflictCatchUp({
            recordDeletion: false,
        });
        const changes = vi.spyOn(local, "changes");
        const readRemote = vi.spyOn(remote, "allDocs");

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(changes).not.toHaveBeenCalled();
        expect(readRemote).not.toHaveBeenCalled();
        expect(readLocalMergeSettings).not.toHaveBeenCalled();
    });

    it("uses collector repair and verifies the Chunk before applying when its local bytes are unavailable", async () => {
        const { local, remote, binding, chunk, deletion, prepare, requestRepair } = await createConflictCatchUp({
            retainBaseChunkLocally: false,
        });
        await expect(prepare()).rejects.toThrow("Waiting for the collector");
        expect(requestRepair).toHaveBeenCalledExactlyOnceWith(binding, deletion);
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });

        await remote.put(chunk);
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        expect(requestRepair).toHaveBeenCalledOnce();
    });

    it.each(["read fails", "transfer stops"] as const)(
        "does not apply the generation when the exact base %s",
        async (failure) => {
            let stopped = false;
            const { local, remote, binding, prepare } = await createConflictCatchUp({
                checkActive: () => {
                    if (stopped) {
                        throw new Error("Stopped during required base read");
                    }
                },
            });
            const get = local.get.bind(local);
            vi.spyOn(local, "get").mockImplementation(((...args: unknown[]) => {
                const [id, options] = args as [string, PouchDB.Core.GetOptions | undefined];
                if (id === fileId && options?.rev === "1-base") {
                    if (failure === "read fails") {
                        return Promise.reject(new Error("Failed required base read"));
                    }
                    stopped = true;
                }
                return Reflect.apply(get, local, args);
            }) as typeof local.get);

            await expect(prepare()).rejects.toThrow(
                failure === "read fails" ? "Failed required base read" : "Stopped during required base read"
            );
            await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
            await expect(remote.get(baseChunkId)).rejects.toMatchObject({ status: 404 });
        }
    );
});
