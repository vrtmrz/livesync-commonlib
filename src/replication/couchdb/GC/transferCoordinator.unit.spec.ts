import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import * as controlDocument from "./controlDocument.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { MILESTONE_DOCID, type EntryDoc, type RemoteDBSettings } from "@lib/common/types.ts";
import { applyCouchDBGCCatchUp, pullCatchUpGeneration, createCouchDBGCTransferParticipant } from "./transferCoordinator.ts";
import { COUCHDB_GC_CONTROL_ID, readCouchDBGCControl } from "./controlDocument.ts";
import { LOCAL_GC_POSITION_ID, readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { installChunkDeletionGate } from "./chunkDeletionGate.ts";
import { GCCatchUpRequiredError, GC_CATCH_UP_REQUIRED_MESSAGE } from "@lib/replication/GC/errors.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";

it("cancels an admitted finite Pull and removes the guard after a receive error", async () => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        const error = new Error("receive refused");
        const process = vi.fn(async () => { throw error; });
        const guard = vi.fn();
        const cancel = vi.fn();
        const transfer = Object.assign(Promise.resolve(undefined), new EventEmitter(), { cancel });
        const from = vi.spyOn(local.replicate, "from").mockReturnValue(
            transfer as unknown as PouchDB.Replication.Replication<EntryDoc>
        );
        await expect(pullCatchUpGeneration(local, remote, { batch_size: 40 }, guard, 2, process)).rejects.toBe(error);
        expect(from).toHaveBeenCalledExactlyOnceWith(remote, { batch_size: 40, batches_limit: undefined });
        expect(cancel).toHaveBeenCalledOnce();
        expect(guard.mock.calls.map(([generation]) => generation)).toEqual([2, undefined]);
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it("rejects direct Chunk sending once GC is enabled", async () => {
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const transport = { suspendPeerTransport: vi.fn(async () => []) };
    try {
        const participant = createCouchDBGCTransferParticipant(transport, undefined, vi.fn());
        await expect(participant.assertCanSendChunks(undefined, remote)).resolves.toBeUndefined();
        const storage: PouchDB.Database = remote;
        await storage.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0, members: [] });
        await expect(participant.assertCanSendChunks(undefined, remote)).rejects.toThrow("unavailable");
    } finally {
        await remote.destroy();
    }
});

it("observes the control record before a received batch settles", async () => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        await remote.put({ _id: MILESTONE_DOCID, created: 1 });
        const remoteId = (await readCouchDBGCRemoteId(remote))!;
        const member = { deviceId: "device", databaseId: await physicalDatabaseId(local) };
        await local.put({ _id: LOCAL_GC_POSITION_ID, ...member, remoteId, lastAppliedGC: 0 });
        await remote.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0, members: [member] });

        const participant = createCouchDBGCTransferParticipant(
            { suspendPeerTransport: vi.fn(async () => []) },
            undefined,
            vi.fn()
        );
        const connection = { db: remote, info: await remote.info(), close: async () => {} };
        const settings = { useCoordinatedGC: true, encrypt: false } as RemoteDBSettings;
        const policy = await participant.prepareConnection(connection, settings, local, member.deviceId);
        await policy.prepareForReplication();
        const session = await policy.prepareTransfer({
            localOwner: {
                localDatabase: local,
                closeSignal: new AbortController().signal,
                withExclusiveDatabaseWrite: async (work) => await work(local),
            } as never,
            settings,
            mode: "pullOnly",
            continuous: false,
            getSecuritySeed: async () => new Uint8Array(16),
            log: vi.fn(),
        });

        const sameGeneration = { _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0 } as EntryDoc;
        const newerGeneration = { _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 1 } as EntryDoc;
        const locked = { _id: COUCHDB_GC_CONTROL_ID, state: "preparing", completedGeneration: 0 } as EntryDoc;
        const deleted = { ...newerGeneration, _deleted: true } as EntryDoc;

        await expect(session.observeReceivedBatch([sameGeneration])).resolves.toBeUndefined();
        await expect(session.observeReceivedBatch([deleted])).resolves.toBeUndefined();
        await expect(session.observeReceivedBatch([{ _id: "ordinary.md" } as EntryDoc, locked])).resolves.toEqual({ kind: "stop" });
        await expect(session.observeReceivedBatch([{ _id: "ordinary.md" } as EntryDoc, newerGeneration])).resolves.toMatchObject({
            kind: "reject",
            error: expect.any(GCCatchUpRequiredError),
        });
        const decision = await session.observeReceivedBatch([newerGeneration]);
        expect(decision).toMatchObject({ kind: "reject", error: { message: GC_CATCH_UP_REQUIRED_MESSAGE } });
        await session.close();
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it("blocks a Chunk tombstone which arrives after a Pull started before enrolment", async () => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        const participant = createCouchDBGCTransferParticipant(
            { suspendPeerTransport: vi.fn(async () => []) },
            undefined,
            vi.fn()
        );
        const settings = { useCoordinatedGC: true, encrypt: false } as RemoteDBSettings;
        const connection = { db: remote, info: await remote.info(), close: async () => {} };
        const policy = await participant.prepareConnection(connection, settings, local, "device");
        const session = await policy.prepareTransfer({
            localOwner: { localDatabase: local } as LiveSyncLocalDB,
            settings,
            mode: "pullOnly",
            continuous: true,
            getSecuritySeed: async () => new Uint8Array(16),
            log: vi.fn(),
        });
        const pull = local.replicate.from(remote, { live: true, retry: false });
        try {
            session.started(pull);
            await new Promise<void>((resolve) => pull.on("paused", () => resolve()));
            const localWrites = vi.spyOn(local, "bulkDocs");
            const outcome = new Promise<unknown>((resolve) => {
                pull.once("requestError", resolve);
                pull.on("error", resolve);
                pull.on("change", resolve);
            });
            const tombstone = { _id: "h:+collected", _rev: "1-deleted", _deleted: true, gcGeneration: 1 };
            const storage: PouchDB.Database = remote;
            await storage.bulkDocs([tombstone], { new_edits: false });
            expect(await outcome).toBeInstanceOf(GCCatchUpRequiredError);
            expect(localWrites).not.toHaveBeenCalled();
        } finally {
            pull.cancel();
            await pull.catch(() => {});
            await session.close();
        }
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it.each([true, false])("retains the admitted Push checkpoint when the control changes (initially present: %s)", async (hasControl) => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        await remote.put({ _id: MILESTONE_DOCID, created: 1 });
        const remoteId = (await readCouchDBGCRemoteId(remote))!;
        const member = { deviceId: "device", databaseId: await physicalDatabaseId(local) };
        await local.put({ _id: LOCAL_GC_POSITION_ID, ...member, remoteId, lastAppliedGC: 0 });
        if (hasControl) {
            await remote.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0, members: [member] });
        }
        await local.put({ _id: "ordinary.md", type: "plain", children: [] });

        const participant = createCouchDBGCTransferParticipant(
            { suspendPeerTransport: vi.fn(async () => []) },
            undefined,
            vi.fn()
        );
        const settings = { useCoordinatedGC: true, encrypt: false } as RemoteDBSettings;
        const connection = { db: remote, info: await remote.info(), close: async () => {} };
        const policy = await participant.prepareConnection(connection, settings, local, member.deviceId);
        await policy.prepareForReplication();

        const readControl = readCouchDBGCControl;
        const advanceAfterAdmissionRead = vi.spyOn(controlDocument, "readCouchDBGCControl").mockImplementationOnce(
            async (db) => {
                const admitted = await readControl(db);
                await remote.put({
                    _id: COUCHDB_GC_CONTROL_ID,
                    _rev: admitted?._rev,
                    state: "open",
                    completedGeneration: hasControl ? 1 : 0,
                    members: [member],
                });
                return admitted;
            }
        );
        const session = await policy.prepareTransfer({
            localOwner: { localDatabase: local } as LiveSyncLocalDB,
            settings,
            mode: "pushOnly",
            continuous: false,
            getSecuritySeed: async () => new Uint8Array(16),
            log: vi.fn(),
        }).finally(() => advanceAfterAdmissionRead.mockRestore());
        try {
            const push = local.replicate.to(remote, policy.pushOptions);
            session.started(push);
            await expect(push).resolves.toMatchObject({ ok: true, status: "complete", docs_written: 1 });
            await session.completed(push);

            await expect(remote.get("ordinary.md")).resolves.toMatchObject({ type: "plain" });
            expect((await readLocalGCPosition(local))?.lastConfirmedPushSeq).toBeUndefined();
        } finally {
            await session.close();
        }
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it("requires PouchDB receive-transform capability when installing a GC deletion gate", () => {
    expect(() => installChunkDeletionGate({} as PouchDB.Database)).toThrow("cannot restrict Chunk deletions during Coordinated GC");
});

it.each([false, true])("checks admission immediately before the Catch-up Pull (owner replaced: %s)", async (replaceOwner) => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        await remote.put({ _id: MILESTONE_DOCID, created: 1 });
        const remoteId = (await readCouchDBGCRemoteId(remote))!;
        const member = { deviceId: "device", databaseId: await physicalDatabaseId(local) };
        await local.put({ _id: LOCAL_GC_POSITION_ID, ...member, remoteId, lastAppliedGC: 0 });
        await remote.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 1, members: [member] });
        const control = await readCouchDBGCControl(remote);
        if (!control) throw new Error("The test control record was not written.");

        const owner = {
            localDatabase: local,
            closeSignal: new AbortController().signal,
            managers: { chunkManager: { clearCaches: vi.fn() } },
        } as unknown as LiveSyncLocalDB;
        const from = vi.spyOn(local.replicate, "from");
        if (replaceOwner) {
            const put = local.put.bind(local);
            vi.spyOn(local, "put").mockImplementation(async (doc, options) => {
                const result = await put(doc, options);
                if ("applyingGeneration" in doc) {
                    owner.localDatabase = remote;
                }
                return result;
            });
        }
        const participant = createCouchDBGCTransferParticipant(
            { suspendPeerTransport: vi.fn(async () => []) },
            undefined,
            vi.fn()
        );
        let decisionForReservedTarget: unknown;
        let decisionForNewGeneration: unknown;
        const processPull = async (
            _pull: PouchDB.Replication.Replication<EntryDoc>,
            observer: { observeReceivedBatch(docs: readonly EntryDoc[]): Promise<unknown> }
        ) => {
            decisionForReservedTarget = await observer.observeReceivedBatch([
                { _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 1 } as EntryDoc,
            ]);
            const newer = await observer.observeReceivedBatch([
                { _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 2 } as EntryDoc,
            ]);
            decisionForNewGeneration = newer;
            if (typeof newer === "object" && newer !== null && "kind" in newer && newer.kind === "reject") {
                throw newer.error;
            }
        };

        const applied = applyCouchDBGCCatchUp(
            { couchDBTransferParticipant: participant },
            {
                localOwner: owner,
                connection: { db: remote, info: await remote.info(), close: async () => {} },
                remoteId,
                member,
                expectedControlRev: control._rev,
                settings: { useCoordinatedGC: true, encrypt: false } as RemoteDBSettings,
                processPull,
                getSecuritySeed: async () => new Uint8Array(16),
            }
        );
        if (replaceOwner) {
            await expect(applied).rejects.toThrow("Coordinated GC Catch-up was interrupted.");
            expect(from).not.toHaveBeenCalled();
            return;
        }

        await expect(applied).rejects.toBeInstanceOf(GCCatchUpRequiredError);
        expect(decisionForReservedTarget).toBeUndefined();
        expect(decisionForNewGeneration).toMatchObject({
            kind: "reject",
            error: { message: GC_CATCH_UP_REQUIRED_MESSAGE },
        });
        expect(await local.get(LOCAL_GC_POSITION_ID)).toMatchObject({ lastAppliedGC: 0, applyingGeneration: 1 });
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it("returns the applied Catch-up result when Pin publication and its logger both fail", async () => {
    const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    try {
        await remote.put({ _id: MILESTONE_DOCID, created: 1 });
        const remoteId = (await readCouchDBGCRemoteId(remote))!;
        const member = { deviceId: "device", databaseId: await physicalDatabaseId(local) };
        await local.put({ _id: LOCAL_GC_POSITION_ID, ...member, remoteId, lastAppliedGC: 0 });
        const control = await remote.put({
            _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 1, members: [member],
        });
        const pinError = new Error("Cannot load Security Seed for Pins");
        const getSecuritySeed = vi.fn().mockRejectedValue(pinError);
        const log = vi.fn(() => {
            throw new Error("Logger failed");
        });
        const participant = createCouchDBGCTransferParticipant(
            { suspendPeerTransport: vi.fn(async () => []) },
            undefined,
            log
        );
        const localOwner = {
            localDatabase: local,
            closeSignal: new AbortController().signal,
            managers: { chunkManager: { clearCaches: vi.fn() } },
        } as unknown as LiveSyncLocalDB;

        const applied = applyCouchDBGCCatchUp({ couchDBTransferParticipant: participant }, {
            localOwner,
            connection: { db: remote, info: await remote.info(), close: async () => {} },
            remoteId,
            member,
            expectedControlRev: control.rev,
            settings: { useCoordinatedGC: true, encrypt: true, passphrase: "test" },
            processPull: async (pull) => { await pull; },
            getSecuritySeed,
        });

        await expect(applied).resolves.toBe(true);
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 1 });
        expect(getSecuritySeed).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledExactlyOnceWith(pinError);
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});
