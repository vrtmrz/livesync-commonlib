import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    projectDeviceAgreementAuthority,
    type DeviceAgreementAuthority,
} from "./deviceAgreementAuthority.ts";
import { completeGcFreshFetch, getGcFreshFetchState } from "./gcFreshFetch.ts";
import {
    initialiseGcFreshFetchPosition,
    planGcGeneration,
    readGcLocalState,
    writeGcLocalState,
    type GcLocalBinding,
} from "./gcGenerationState.ts";

PouchDB.plugin(MemoryAdapter);
const databases: PouchDB.Database[] = [];
afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

async function fixture() {
    const local = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    databases.push(local);
    const binding = { remoteId: "a".repeat(64), deviceId: "new-node", databaseId: await local.id() };
    const old = { deviceId: "old-node", databaseId: "old-db" };
    const peer = { deviceId: "peer-node", databaseId: "peer-db" };
    const scope = { binding, completedGeneration: 9 };
    const authority: DeviceAgreementAuthority = {
        revision: "3-control",
        deviceIds: [peer.deviceId],
        members: [peer],
        excluded: [old],
        gc: { state: "open", completedGeneration: 9 },
    };
    const readAuthority = vi.fn(async () => authority);
    const io: Parameters<typeof completeGcFreshFetch>[0] = {
        binding,
        readAuthority,
        initialiseFreshPosition: (generation, allowCreate) =>
            initialiseGcFreshFetchPosition(local, binding, generation, allowCreate),
        ensureOwnMilestoneRecord: vi.fn(async () => {}),
        compareAndSwap: vi.fn(async (revision, members) => {
            expect(await readGcLocalState(local, binding)).toMatchObject({ lastAppliedGC: 9 });
            expect(() => planGcGeneration(authority, binding, undefined)).toThrow("enrolment");
            expect(revision).toBe(authority.revision);
            authority.revision = "4-control";
            authority.members = members;
            authority.deviceIds = members.map(({ deviceId }) => deviceId);
            return authority.revision;
        }),
    };
    return { local, scope, old, peer, authority, io, readAuthority };
}

describe("CouchDB fresh Fetch completion", () => {
    it("preserves old active and excluded bindings and changes only the verified new membership", async () => {
        const f = await fixture();
        const active = { deviceId: "another-active-node", databaseId: "another-active-db" };
        f.authority.members = [...f.authority.members!, active];
        f.authority.deviceIds = [...f.authority.deviceIds, active.deviceId];
        await completeGcFreshFetch(f.io, f.scope);
        expect(f.authority.members).toEqual([
            f.peer,
            active,
            {
                deviceId: f.scope.binding.deviceId,
                databaseId: f.scope.binding.databaseId,
            },
        ]);
        expect(f.authority.excluded).toEqual([f.old]);
        expect(
            planGcGeneration(f.authority, f.scope.binding, await readGcLocalState(f.local, f.scope.binding))
        ).toEqual({
            kind: "current",
        });
    });

    it.each([
        { remoteId: "e".repeat(64) },
        { deviceId: "another-device" },
        { databaseId: "another-database" },
    ] satisfies Partial<GcLocalBinding>[])("rejects changed receipt binding %j before writing", async (different) => {
        const f = await fixture();
        await expect(
            completeGcFreshFetch(f.io, { ...f.scope, binding: { ...f.scope.binding, ...different } })
        ).rejects.toThrow("binding or generation");
        await expect(readGcLocalState(f.local, f.scope.binding)).resolves.toBeUndefined();
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("rejects a crossed generation and a locked control", async () => {
        const f = await fixture();
        await expect(completeGcFreshFetch(f.io, { ...f.scope, completedGeneration: 8 })).rejects.toThrow("generation");
        f.authority.gc = {
            state: "preparing",
            completedGeneration: 9,
            runId: "ring",
            owner: f.peer.deviceId,
            started: 1,
        };
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("not open for Fetch");
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("reconciles only the fresh owner's missing Milestone record after the control has committed", async () => {
        const f = await fixture();
        const { binding } = f.scope;
        const _id = DEVICE_AGREEMENT_CONTROL_ID;
        const _rev = "4-control";
        const doc = {
            _id,
            _rev,
            remoteId: binding.remoteId,
            version: 2,
            gc: f.authority.gc,
            members: [f.peer, { deviceId: binding.deviceId, databaseId: binding.databaseId }],
            excluded: [f.old],
        };
        const rows = [{ id: _id, key: _id, value: { rev: _rev }, doc }];
        const roster = [f.peer.deviceId];
        expect(() => projectDeviceAgreementAuthority(rows, binding.remoteId, roster, binding)).toThrow("membership");
        expect(
            projectDeviceAgreementAuthority(rows, binding.remoteId, roster, f.peer, "knownEnrolments")
        ).toMatchObject({
            deviceIds: roster,
            members: expect.arrayContaining(doc.members),
        });
        expect(
            projectDeviceAgreementAuthority(rows, binding.remoteId, roster, binding, "freshFetch").deviceIds
        ).toEqual([binding.deviceId, f.peer.deviceId]);
        expect(() =>
            projectDeviceAgreementAuthority(rows, binding.remoteId, [...roster, "unexpected"], binding, "freshFetch")
        ).toThrow("membership");
    });

    it("allows pre-reset discovery of an unverified physical binding without opening Fetch", async () => {
        const f = await fixture();
        const { binding } = f.scope;
        const _id = DEVICE_AGREEMENT_CONTROL_ID;
        const _rev = "4-control";
        const member = { deviceId: binding.deviceId, databaseId: "other-original-db" };
        const doc = {
            _id,
            _rev,
            remoteId: binding.remoteId,
            version: 2,
            gc: f.authority.gc,
            members: [f.peer, member],
            excluded: [f.old],
        };
        const rows = [{ id: _id, key: _id, value: { rev: _rev }, doc }];
        const roster = [f.peer.deviceId, binding.deviceId];
        expect(() => projectDeviceAgreementAuthority(rows, binding.remoteId, roster, binding)).toThrow("membership");
        expect(() => projectDeviceAgreementAuthority(rows, binding.remoteId, roster, binding, "freshFetch")).toThrow(
            "membership"
        );
        const authority = projectDeviceAgreementAuthority(
            rows,
            binding.remoteId,
            roster,
            binding,
            "freshFetchDiscovery"
        );
        const discovered = getGcFreshFetchState(binding, authority);
        expect(discovered).toEqual({ ...f.scope, membership: "unverified" });
        f.readAuthority.mockResolvedValue(authority);
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("binding");
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("does not grant another identity on a physical database from an excluded enrolment", async () => {
        const f = await fixture();
        f.authority.excluded = [{ ...f.old, databaseId: f.scope.binding.databaseId }];
        expect(getGcFreshFetchState(f.scope.binding, f.authority)?.membership).toBe("excluded");
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("binding");
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("does not initialise a missing position for an active device, or weaken the ordinary G0 baseline", async () => {
        const f = await fixture();
        f.authority.members = [...f.authority.members!, f.scope.binding];
        f.authority.deviceIds = [...f.authority.deviceIds, f.scope.binding.deviceId];
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("position could not be verified");
        await expect(
            writeGcLocalState(f.local, f.scope.binding, undefined, { lastAppliedGC: 9, rechecks: new Map() })
        ).rejects.toThrow("position could not be verified");
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("retries Milestone registration after the membership reply and registration both fail", async () => {
        const f = await fixture();
        const commit = f.io.compareAndSwap;
        f.io.compareAndSwap = vi.fn(async (...args) => {
            await commit(...args);
            throw new Error("reply lost");
        });
        vi.mocked(f.io.ensureOwnMilestoneRecord).mockRejectedValueOnce(new Error("Milestone unavailable"));
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("Milestone unavailable");
        await expect(completeGcFreshFetch(f.io, f.scope)).resolves.toBeUndefined();
        expect(f.io.compareAndSwap).toHaveBeenCalledOnce();
        expect(f.io.ensureOwnMilestoneRecord).toHaveBeenCalledTimes(2);
    });

    it("leaves a Fetch position durably prepared and ordinary transfers closed after a lost CAS race", async () => {
        const f = await fixture();
        f.io.compareAndSwap = vi.fn(async () => {
            throw new Error("conflict");
        });
        await expect(completeGcFreshFetch(f.io, f.scope)).rejects.toThrow("Could not verify");
        const local = await readGcLocalState(f.local, f.scope.binding);
        expect(local?.lastAppliedGC).toBe(9);
        expect(() => planGcGeneration(f.authority, f.scope.binding, local)).toThrow("enrolment");
        expect(f.io.ensureOwnMilestoneRecord).not.toHaveBeenCalled();
    });
});
