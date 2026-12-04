import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, E2EEAlgorithms, type DocumentID, type EntryDoc, type FilePathWithPrefix } from "@lib/common/types.ts";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import Replication from "pouchdb-replication";
import Transform from "transform-pouch";
import { enableEncryption } from "@lib/pouchdb/encryption.ts";
import { UnencryptedContentRejectedError } from "../../UnencryptedContentRejectedError.ts";
import { settleGcChunkRevisions } from "./outgoingReplication.chunkTransition.ts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { prepareGcTransfer } from "./outgoingReplication.ts";
import type { DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { initialiseGcFreshFetchPosition, readGcLocalState, writeGcLocalState, type GcLocalBinding } from "./generationState.ts";
import { buildGcGenerationResult } from "./generation.ts";

PouchDB.plugin(MemoryAdapter).plugin(Replication).plugin(Transform);

async function prepare(
    binding: GcLocalBinding,
    authority: DeviceAgreementAuthority,
    local: PouchDB.Database<EntryDoc>,
    overrides: Partial<Parameters<typeof prepareGcTransfer>[3]> = {}
) {
    const remote = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
    onTestFinished(async () => {
        await remote.destroy();
    });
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
        remote,
        {
            readLocalMergeSettings: () => DEFAULT_SETTINGS,
            readAdmission: async () => ({ binding, authority, deviceIds: authority.deviceIds }),
            resultPages: { read: async () => undefined },
            serviceRepairs: async () => false,
            requestRepair: async () => {},
            checkActive: () => {},
            withLocalGCTransition: async (operation) => await operation(),
            ...overrides,
        }
    );
}

describe("CouchDB GC transfer admission", () => {
    it("reports the remote lock before reading the local applied position", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        onTestFinished(async () => {
            await local.destroy();
        });
        const binding = { remoteId: "a".repeat(64), deviceId: "device-b", databaseId: await local.id() };
        const authority: DeviceAgreementAuthority = {
            revision: "2-control",
            deviceIds: ["device-a", binding.deviceId],
            members: [
                { deviceId: "device-a", databaseId: "database-a" },
                { deviceId: binding.deviceId, databaseId: binding.databaseId },
            ],
            gc: { state: "deleting", completedGeneration: 0, runId: "run", owner: "device-a", started: 100 },
        };
        const readLocalPosition = vi.spyOn(local, "get");
        const serviceRepairs = vi.fn(async () => false);
        const readResult = vi.fn(async () => undefined);

        await expect(
            prepare(binding, authority, local, { serviceRepairs, resultPages: { read: readResult } })
        ).rejects.toThrow("locked by device-a (started at 100)");
        expect(readLocalPosition).not.toHaveBeenCalled();
        expect(serviceRepairs).not.toHaveBeenCalled();
        expect(readResult).not.toHaveBeenCalled();
    });

    it("checks the refreshed lock before reading the local position after servicing repairs", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        onTestFinished(async () => {
            await local.destroy();
        });
        const binding = { remoteId: "b".repeat(64), deviceId: "device-b", databaseId: await local.id() };
        const deviceIds = ["device-a", binding.deviceId];
        const open: DeviceAgreementAuthority = {
            revision: "2-control",
            deviceIds,
            members: [
                { deviceId: "device-a", databaseId: "database-a" },
                { deviceId: binding.deviceId, databaseId: binding.databaseId },
            ],
            gc: { state: "open", completedGeneration: 1 },
        };
        const locked: DeviceAgreementAuthority = {
            ...open,
            revision: "3-control",
            gc: { state: "preparing", completedGeneration: 1, runId: "run", owner: "device-a", started: 200 },
        };
        const readAdmission = vi.fn(async () => ({ binding, authority: locked, deviceIds }));
        readAdmission.mockResolvedValueOnce({ binding, authority: open, deviceIds });
        const serviceRepairs = vi.fn(async () => true);
        const readLocalPosition = vi.spyOn(local, "get");

        await expect(prepare(binding, open, local, { readAdmission, serviceRepairs })).rejects.toThrow(
            "locked by device-a (started at 200)"
        );
        expect(serviceRepairs).toHaveBeenCalledOnce();
        expect(readAdmission).toHaveBeenCalledTimes(2);
        expect(readLocalPosition).not.toHaveBeenCalled();
    });

    it("admits an already applied generation without a second control read or a local transition", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        onTestFinished(async () => {
            await local.destroy();
        });
        const binding = { remoteId: "c".repeat(64), deviceId: "device-c", databaseId: await local.id() };
        await initialiseGcFreshFetchPosition(local, binding, 1, true);
        const deviceIds = [binding.deviceId];
        const authority: DeviceAgreementAuthority = {
            revision: "2-control",
            deviceIds,
            members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
            gc: { state: "open", completedGeneration: 1 },
        };
        const readAdmission = vi.fn(async () => ({ binding, authority, deviceIds }));
        const readResult = vi.fn(async () => undefined);
        const transitionEntered = vi.fn();

        await expect(
            prepare(binding, authority, local, {
                readAdmission,
                resultPages: { read: readResult },
                withLocalGCTransition: async (operation) => {
                    transitionEntered();
                    return await operation();
                },
            })
        ).resolves.toMatchObject({ controlRevision: authority.revision, applied: { ...binding, lastAppliedGC: 1 } });
        expect(readAdmission).toHaveBeenCalledOnce();
        expect(readResult).not.toHaveBeenCalled();
        expect(transitionEntered).not.toHaveBeenCalled();
    });
});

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

    it("withholds admission when control changes before applying the baseline", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        onTestFinished(async () => {
            await local.destroy();
        });
        const binding = { remoteId: "c".repeat(64), deviceId: "device-c", databaseId: await local.id() };
        const authority: DeviceAgreementAuthority = {
            revision: "1-control",
            deviceIds: [binding.deviceId],
            members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
            gc: { state: "open", completedGeneration: 0 },
        };
        const readAdmission = vi.fn(async () => ({
            binding,
            authority: { ...authority, revision: "2-control" },
            deviceIds: authority.deviceIds,
        }));
        readAdmission.mockResolvedValueOnce({ binding, authority, deviceIds: authority.deviceIds });

        await expect(prepare(binding, authority, local, { readAdmission })).rejects.toThrow("admission has changed");
        await expect(readGcLocalState(local, binding)).resolves.toBeUndefined();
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
    legacyCurrent = false,
    generation = priorDeletion ? 2 : 1,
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
    legacyCurrent?: boolean;
    generation?: number;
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
    await initialiseGcFreshFetchPosition(local, binding, generation - 1, true);
    if (priorDeletion || legacyCurrent) {
        const previous = await readGcLocalState(local, binding);
        await writeGcLocalState(local, binding, previous, {
            lastAppliedGC: legacyCurrent ? generation : generation - 1,
            rechecks: new Map([[deletion.id, deletion.rev]]),
        });
    }
    const sequenceBeforeObservation = (await local.info()).update_seq;
    const requestRepair = vi.fn(async () => {});
    const resultPageRead = vi.fn(async (id: string) => pageById.get(id));
    const clearCaches = vi.fn();
    const transitionEntered = vi.fn();
    const transitionExited = vi.fn();
    const withLocalGCTransition = async <T>(operation: () => Promise<T>) => {
        transitionEntered();
        try {
            return await operation();
        } finally {
            transitionExited();
        }
    };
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
                    chunkManager: { clearCaches, getCachedChunk: vi.fn() },
                },
            },
            remote,
            {
                readLocalMergeSettings,
                readAdmission: async () => ({ binding, authority, deviceIds: [binding.deviceId] }),
                resultPages: { read: resultPageRead },
                serviceRepairs: async () => false,
                requestRepair,
                checkActive,
                withLocalGCTransition,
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
        resultPageRead,
        clearCaches,
        transitionEntered,
        transitionExited,
        sequenceBeforeObservation,
    };
}

describe("CouchDB GC catch-up exact encrypted revision reads", () => {
    async function encryptedDatabases(algorithm: (typeof E2EEAlgorithms)["ForceV1" | "V2"]) {
        const name = randomUUID();
        const remote = new PouchDB<EntryDoc>(name, { adapter: "memory" });
        const raw = new PouchDB<EntryDoc>(name, { adapter: "memory" });
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        const readLocal = async <T>(operation: (pouch: typeof local) => Promise<T>) => await operation(local);
        await Promise.all([remote.info(), raw.info(), local.info()]);
        enableEncryption(remote, "GC exact revision fixture", false, false, async () => new Uint8Array(32), algorithm);
        onTestFinished(async () => {
            await Promise.all([remote.destroy(), local.destroy()]);
        });
        const chunk = { _id: "h:+exact" as DocumentID, type: "leaf" as const, data: "restored data" };
        const settle = (rev: string) => settleGcChunkRevisions(
            local, readLocal, remote, [{ id: chunk._id, rev }], new Set(),
            { verifyChunk: async (id, data) => id === chunk._id && data === chunk.data, checkActive: () => {} }
        );
        return { remote, raw, local, chunk, settle };
    }

    it.each([E2EEAlgorithms.ForceV1, E2EEAlgorithms.V2])(
        "recovers the exact encrypted live revision when the PouchDB bulk shim applies the strict transform twice (%s)",
        async (algorithm) => {
            const { remote, raw, local, chunk, settle } = await encryptedDatabases(algorithm);
            const original = await remote.put(chunk);
            const deletion = await remote.remove(chunk._id, original.rev);
            const restored = await remote.put(chunk);
            const exact = { id: chunk._id, rev: restored.rev };

            await expect(raw.get(chunk._id)).resolves.toMatchObject({ e_: true });
            await expect(remote.get(exact.id, { rev: exact.rev, revs: true })).resolves.toMatchObject({ data: chunk.data });
            await expect(remote.bulkGet({ docs: [exact], revs: true })).resolves.toMatchObject({
                results: [{ id: exact.id, docs: [{
                    error: { name: "UnencryptedContentRejectedError", documentId: exact.id, contentKind: "chunk" },
                }] }],
            });

            await settle(deletion.rev);
            await expect(local.get(chunk._id)).resolves.toMatchObject({ _rev: restored.rev, data: chunk.data });
        }
    );

    it("preserves strict plaintext rejection on the exact-revision fallback", async () => {
        const { remote, raw, local, chunk, settle } = await encryptedDatabases(E2EEAlgorithms.V2);
        const original = await remote.put(chunk);
        const deletion = await remote.remove(chunk._id, original.rev);
        const restored = await remote.put(chunk);
        const read = remote.allDocs.bind(remote);
        let plaintextRevision: string | undefined;
        vi.spyOn(remote, "allDocs").mockImplementation((async (...args: unknown[]) => {
            const response = await read.apply(remote, args as Parameters<typeof read>);
            const [options] = args as [PouchDB.Core.AllDocsOptions];
            if (options.include_docs && !plaintextRevision) {
                plaintextRevision = (await raw.put({ ...chunk, _rev: restored.rev })).rev;
            }
            return response;
        }) as typeof remote.allDocs);
        const get = vi.spyOn(remote, "get");

        await expect(settle(deletion.rev)).rejects.toBeInstanceOf(UnencryptedContentRejectedError);
        expect(plaintextRevision).toBeDefined();
        expect(get).toHaveBeenCalledWith(chunk._id, { rev: plaintextRevision, revs: true });
        await expect(local.get(chunk._id)).rejects.toMatchObject({ status: 404 });
    });
});

describe("CouchDB GC catch-up for future Chunk reuse", () => {
    it.each([true, false])(
        "allows a later ordinary save when the device held the old Chunk: %s",
        async (retainBaseChunkLocally) => {
            const { local, remote, binding, chunk, deletion, prepare, transitionEntered } = await createConflictCatchUp({
                base: null,
                retainBaseChunkLocally,
                generation: 9,
            });
            const reader = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
            onTestFinished(async () => {
                await reader.destroy();
            });
            const unrelated = { _id: "h:other" as DocumentID, type: "leaf" as const, data: "unrelated bytes" };
            await local.put(unrelated);
            const unrelatedRemote = await remote.put(unrelated);
            await remote.remove(unrelated._id, unrelatedRemote.rev);

            const prepared = await prepare();
            expect(prepared.applied).toEqual({ ...binding, lastAppliedGC: 9 });
            expect(prepared.target).toBe(remote);
            await expect(local.get(unrelated._id)).resolves.toMatchObject({ data: unrelated.data });
            await expect(local.get(chunk._id, { rev: deletion.rev, revs: true })).resolves.toEqual(
                await remote.get(chunk._id, { rev: deletion.rev, revs: true })
            );

            const [saved] = await local.bulkDocs([chunk]);
            const metadata = {
                _id: "tuesday.md" as DocumentID,
                type: "plain" as const,
                path: "tuesday.md" as FilePathWithPrefix,
                children: [chunk._id],
                ctime: 1,
                mtime: 1,
                size: chunk.data.length,
            };
            await local.put(metadata);
            await local.replicate.to(prepared.target);
            await reader.replicate.from(prepared.target);

            await expect(reader.get(metadata._id)).resolves.toMatchObject({ children: [chunk._id] });
            await expect(reader.get(chunk._id)).resolves.toMatchObject({ data: chunk.data });
            expect(saved).toMatchObject({ ok: true, rev: expect.stringMatching(/^3-/) });
            await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 9 } });
            expect(transitionEntered).toHaveBeenCalledOnce();
        }
    );

    it("applies the exact GC deletion when an earlier local tombstone wins, then reuses the Chunk", async () => {
        const { local, remote, binding, chunk, deletion, prepare } = await createConflictCatchUp({
            base: null,
            retainBaseChunkLocally: false,
        });
        const first = await local.put(chunk);
        const next = await local.put({ ...chunk, _rev: first.rev });
        const priorDeletion = await local.remove(chunk._id, next.rev);

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(local.get(chunk._id, { rev: deletion.rev })).resolves.toMatchObject({ _deleted: true });
        const { rows } = await local.allDocs({ keys: [chunk._id] });
        expect(rows[0]).toMatchObject({ value: { rev: priorDeletion.rev, deleted: true } });
        const saved = await local.put(chunk);
        await local.replicate.to(remote);
        await expect(remote.get(chunk._id)).resolves.toMatchObject({ _rev: saved.rev, data: chunk.data });
    });

    it("settles a legacy recheck on an already applied generation before ordinary replication", async () => {
        const { local, remote, binding, deletion, prepare, resultPageRead, transitionEntered } = await createConflictCatchUp({
            base: null,
            legacyCurrent: true,
            generation: 9,
        });

        await expect(prepare()).resolves.toMatchObject({ target: remote, applied: { ...binding, lastAppliedGC: 9 } });
        await expect(local.get(deletion.id, { rev: deletion.rev })).resolves.toMatchObject({ _deleted: true });
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 9, rechecks: new Map() });

        await prepare();
        expect(transitionEntered).toHaveBeenCalledOnce();
        expect(resultPageRead).not.toHaveBeenCalled();
    });

    it("installs a verified live winner when the recorded remote tombstone has been compacted", async () => {
        const { local, remote, binding, chunk, deletion, prepare } = await createConflictCatchUp({
            base: null,
            retainBaseChunkLocally: false,
        });
        const live = await remote.put(chunk);
        await remote.compact();
        await expect(remote.get(deletion.id, { rev: deletion.rev })).rejects.toMatchObject({ status: 404 });

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(local.get(chunk._id, { revs: true })).resolves.toMatchObject({
            _rev: live.rev,
            _revisions: { start: 3 },
            data: chunk.data,
        });
    });

    it("withholds the position if an apparently successful import did not store the tombstone", async () => {
        const { local, binding, chunk, deletion, prepare, clearCaches, transitionExited } = await createConflictCatchUp({
            base: null,
        });
        const write = vi.spyOn(local, "bulkDocs").mockResolvedValueOnce([]);

        await expect(prepare()).rejects.toThrow("Could not verify Chunk");
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
        await expect(local.get(chunk._id)).resolves.toMatchObject({ data: chunk.data });
        expect(clearCaches.mock.invocationCallOrder[0]).toBeLessThan(transitionExited.mock.invocationCallOrder[0]);

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(local.get(deletion.id, { rev: deletion.rev })).resolves.toMatchObject({ _deleted: true });
        expect(write).toHaveBeenCalledTimes(2);
    });

    it("restores a verified divergent live branch while preserving the local branch", async () => {
        const { local, remote, binding, chunk, deletion, prepare } = await createConflictCatchUp({
            base: null,
            retainBaseChunkLocally: false,
        });
        const reader = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        onTestFinished(async () => {
            await reader.destroy();
        });
        const divergent = {
            ...chunk,
            _rev: "1-divergent",
            _revisions: { start: 1, ids: ["divergent"] },
        };
        await local.bulkDocs([divergent], { new_edits: false });

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(local.get(chunk._id)).resolves.toMatchObject({ _rev: divergent._rev, data: chunk.data });
        await expect(local.get(deletion.id, { rev: deletion.rev })).rejects.toMatchObject({ status: 404 });
        await reader.replicate.from(remote);
        await expect(reader.get(chunk._id)).resolves.toMatchObject({ data: chunk.data });
    });

    it("rejects a tombstone without a verified parent before hiding the local body", async () => {
        const { local, remote, binding, chunk, deletion, prepare } = await createConflictCatchUp({ base: null });
        const doc = await remote.get(deletion.id, { rev: deletion.rev, revs: true });
        const badTree = { ...doc, _revisions: { start: 2, ids: [deletion.rev.slice(2)] } };
        vi.spyOn(remote, "bulkGet").mockResolvedValueOnce({
            results: [{ id: deletion.id, docs: [{ ok: badTree }] }],
        });

        await expect(prepare()).rejects.toThrow("Could not verify Chunk");
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
        await expect(local.get(chunk._id)).resolves.toMatchObject({ data: chunk.data });
        await expect(local.get(deletion.id, { rev: deletion.rev })).rejects.toMatchObject({ status: 404 });
    });

    it("keeps the generation pending when the winning local Chunk fails its content check", async () => {
        const { local, remote, binding, chunk, prepare } = await createConflictCatchUp({
            base: null,
            retainBaseChunkLocally: false,
        });
        const revisions = [
            { ...chunk, data: "different bytes", _rev: "1-zzzz", _revisions: { start: 1, ids: ["zzzz"] } },
            { ...chunk, _rev: "1-aaaa", _revisions: { start: 1, ids: ["aaaa"] } },
        ];
        await local.bulkDocs(revisions, { new_edits: false });

        await expect(prepare()).rejects.toThrow("Could not verify");
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
        await expect(local.get(chunk._id, { conflicts: true })).resolves.toMatchObject({
            data: "different bytes",
            _conflicts: ["1-aaaa"],
        });
        await expect(local.get(chunk._id, { rev: "1-aaaa" })).resolves.toMatchObject({ data: chunk.data });
        await expect(remote.get(chunk._id)).rejects.toMatchObject({ status: 404 });
    });
});

describe("CouchDB GC catch-up for local conflicts", () => {
    it("restores a Chunk used only by the local merge base before applying the generation", async () => {
        const { local, remote, binding, chunk, prepare, sequenceBeforeObservation } = await createConflictCatchUp();
        const readRemote = vi.spyOn(remote, "allDocs");
        const writePosition = vi.spyOn(local, "put");
        const changes = vi.spyOn(local, "changes");

        const result = await prepare();

        await expect(remote.get(baseChunkId)).resolves.toMatchObject({ data: chunk.data });
        expect(readRemote.mock.invocationCallOrder.at(-1)).toBeLessThan(writePosition.mock.invocationCallOrder[0]);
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
        expect(bulkGet.mock.calls.filter(([options]) => !options.revs).flatMap(([options]) => options.docs.map(({ id }) => id))).toEqual([fileId, fileId]);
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
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(get.mock.calls.some(([, options]) => options && "revs_info" in options)).toBe(false);
        await expect(remote.get(deletion.id)).rejects.toMatchObject({ status: 404 });
        await expect(local.get(deletion.id, { rev: deletion.rev })).resolves.toMatchObject({ _deleted: true });
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            lastAppliedGC: 1,
            rechecks: new Map(),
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
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(get).toHaveBeenCalledWith(fileId, { rev: "2-left", revs_info: true });
        expect(get).toHaveBeenCalledWith(fileId, { rev: "2-right", revs_info: true });
        expect(get).not.toHaveBeenCalledWith(fileId, { rev: "1-base" });
        await expect(remote.get(deletion.id)).rejects.toMatchObject({ status: 404 });
        await expect(local.get(deletion.id, { rev: deletion.rev })).resolves.toMatchObject({ _deleted: true });
        await expect(readGcLocalState(local, binding)).resolves.toMatchObject({
            rechecks: new Map(),
        });
    });

    it("does not start a scan without rechecks", async () => {
        const { local, remote, binding, prepare, readLocalMergeSettings, resultPageRead, transitionEntered } =
            await createConflictCatchUp({ recordDeletion: false });
        const changes = vi.spyOn(local, "changes");
        const readRemote = vi.spyOn(remote, "allDocs");

        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });
        await expect(prepare()).resolves.toMatchObject({ applied: { ...binding, lastAppliedGC: 1 } });

        expect(changes).not.toHaveBeenCalled();
        expect(readRemote).not.toHaveBeenCalled();
        expect(readLocalMergeSettings).not.toHaveBeenCalled();
        expect(resultPageRead).toHaveBeenCalledOnce();
        expect(transitionEntered).toHaveBeenCalledOnce();
    });

    it("uses collector repair and verifies the Chunk before applying when its local bytes are unavailable", async () => {
        const { local, remote, binding, chunk, deletion, prepare, requestRepair, transitionExited } =
            await createConflictCatchUp({ retainBaseChunkLocally: false });
        await expect(prepare()).rejects.toThrow("Waiting for the collector");
        expect(requestRepair).toHaveBeenCalledExactlyOnceWith(binding, deletion);
        expect(transitionExited).toHaveBeenCalledOnce();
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
                return get.apply(local, args as Parameters<typeof get>);
            }) as typeof local.get);

            await expect(prepare()).rejects.toThrow(
                failure === "read fails" ? "Failed required base read" : "Stopped during required base read"
            );
            await expect(readGcLocalState(local, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
            await expect(remote.get(baseChunkId)).rejects.toMatchObject({ status: 404 });
        }
    );
});
