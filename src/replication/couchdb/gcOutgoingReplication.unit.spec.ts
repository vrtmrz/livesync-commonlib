import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, type EntryDoc } from "@lib/common/types.ts";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { describe, expect, it, vi } from "vitest";
import { prepareGcTransfer } from "./gcOutgoingReplication.ts";
import { DEVICE_AGREEMENT_CONTROL_ID, type DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";

PouchDB.plugin(MemoryAdapter);

async function prepare(binding: GcLocalBinding, authority: DeviceAgreementAuthority, local: PouchDB.Database<EntryDoc>) {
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

    it("checks the control once before each push-only Metadata batch and stops after a lock", async () => {
        const local = new PouchDB<EntryDoc>(randomUUID(), { adapter: "memory" });
        const binding = { remoteId: "c".repeat(64), deviceId: "device-c", databaseId: await local.id() };
        const authority: DeviceAgreementAuthority = {
            revision: "1-control",
            deviceIds: [binding.deviceId],
            members: [{ deviceId: binding.deviceId, databaseId: binding.databaseId }],
            gc: { state: "open", completedGeneration: 0 },
        };
        let control = {
            _id: DEVICE_AGREEMENT_CONTROL_ID,
            _rev: "1-control",
            version: 1,
            remoteId: binding.remoteId,
            members: authority.members,
            gc: authority.gc,
        };
        const remote = {
            allDocs: vi.fn(async () => ({
                rows: [{ key: control._id, id: control._id, value: { rev: control._rev }, doc: control }],
            })),
            bulkDocs: vi.fn().mockResolvedValue([]),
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
                    readAdmission: async () => ({ binding, authority, deviceIds: [binding.deviceId] }),
                    resultPages: { read: async () => undefined },
                    serviceRepairs: async () => false,
                    requestRepair: async () => {},
                    checkActive: () => {},
                    getTransferSignal: () => undefined,
                    checkControlPerBatch: true,
                }
            );

            await prepared.target.bulkDocs([outgoingMetadata("before-lock.md") as never], { new_edits: false });
            expect(remote.allDocs).toHaveBeenCalledOnce();
            expect(remote.bulkDocs).toHaveBeenCalledOnce();

            control = {
                ...control,
                _rev: "2-control",
                gc: { state: "preparing", completedGeneration: 0, runId: "run", owner: binding.deviceId, started: 1 },
            };
            await expect(
                prepared.target.bulkDocs([outgoingMetadata("after-lock.md") as never], { new_edits: false })
            ).rejects.toThrow("admission has changed");
            expect(remote.allDocs).toHaveBeenCalledTimes(2);
            expect(remote.bulkDocs).toHaveBeenCalledOnce();
        } finally {
            await local.destroy();
        }
    });
});
