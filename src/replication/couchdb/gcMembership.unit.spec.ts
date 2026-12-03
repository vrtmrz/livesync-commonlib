import { describe, expect, it, vi } from "vitest";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    projectDeviceAgreementAuthority,
    type DeviceAgreementMember,
} from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import { gcMembersWithoutAcknowledgement } from "./gcCollector.ts";
import { buildGcGenerationResult, type GcGenerationControl } from "./gcGeneration.ts";
import { planGcGeneration } from "./gcGenerationState.ts";
import { rejoinGcDevice, removeGcDevice, type GcMembershipIO, type GcReadmissionRequest } from "./gcMembership.ts";

const remoteId = "a".repeat(64);
const a = { deviceId: "a", databaseId: "db-a" };
const d = { deviceId: "d", databaseId: "db-d" };
const bindingA = { remoteId, ...a };
const bindingD = { remoteId, ...d };
const { control: open } = buildGcGenerationResult(remoteId, 9, []);

function head(publication: number): Extract<DeviceSyncSummaryParticipant, { status: "verified" }> {
    return {
        ...d,
        status: "verified",
        publication,
        fingerprint: String(publication).repeat(64),
        evidence: { databaseId: d.databaseId, through: 1, lastAppliedGC: 9, anchors: [] },
    };
}

function fixture({ removed = false, applied = 9 as number | null } = {}) {
    let version = removed ? 2 : 1;
    let revisionNumber = 3;
    let roster = [a.deviceId, d.deviceId];
    let members: readonly DeviceAgreementMember[] = removed ? [a] : [a, d];
    let excluded: readonly DeviceAgreementMember[] | undefined = removed ? [d] : undefined;
    let gc: GcGenerationControl = open;
    let latest = head(1);
    const io: GcMembershipIO = {
        binding: { ...(removed ? bindingD : bindingA) },
        async readAuthority() {
            const id = DEVICE_AGREEMENT_CONTROL_ID;
            const _rev = `${revisionNumber}-control`;
            const doc = {
                _id: id,
                _rev,
                version,
                remoteId,
                members,
                gc,
                ...(excluded !== undefined ? { excluded } : {}),
            };
            return projectDeviceAgreementAuthority(
                [{ id, key: id, value: { rev: _rev }, doc }],
                remoteId,
                roster,
                io.binding
            );
        },
        readAppliedPosition: vi.fn(async () => applied),
        readHead: vi.fn(async () => latest),
        ensureOwnMilestoneRecord: vi.fn(async () => {
            if (!roster.includes(io.binding.deviceId)) {
                roster = [...roster, io.binding.deviceId];
            }
        }),
        checkActive() {},
        compareAndSwap: vi.fn(async (revision, nextMembers, nextExcluded, nextGc) => {
            if (revision !== `${revisionNumber}-control`) throw new Error("control conflict");
            revisionNumber++;
            version = 2;
            members = nextMembers;
            excluded = nextExcluded;
            gc = nextGc;
            return `${revisionNumber}-control`;
        }),
    };
    const request = { ...bindingD, expectedRevision: "3-control", completedGeneration: 9 };
    const publishForReadmission = vi.fn<GcReadmissionRequest["publishForReadmission"]>(async () => {
        latest = head(2);
        return latest;
    });
    return {
        io,
        request,
        readmit: () => rejoinGcDevice(io, { ...request, publishForReadmission }),
        publishForReadmission,
        forget: () => {
            roster = [a.deviceId];
        },
        roster: (ids: string[]) => {
            roster = ids;
        },
        stripExclusions: () => {
            excluded = undefined;
        },
        lock: () => {
            revisionNumber++;
            gc = { state: "preparing", runId: "another-run", owner: a.deviceId, started: 1, completedGeneration: 9 };
        },
    };
}

describe("CouchDB garbage collection membership", () => {
    it("excludes only the confirmed enrolment, even after Forget and a Milestone re-listing", async () => {
        const f = fixture();
        await removeGcDevice(f.io, f.request);
        for (const ids of [["a", "d"], ["a"], ["a", "d"]]) {
            f.roster(ids);
            const authority = await f.io.readAuthority();
            expect(authority).toMatchObject({ deviceIds: ["a"], members: [a], excluded: [d], gc: open });
            expect(() => planGcGeneration(authority, bindingD, undefined)).toThrow("enrolment could not be verified");
        }
        f.roster(["a", "d", "unexpected"]);
        await expect(f.io.readAuthority()).rejects.toThrow("membership is unavailable");
        f.forget();
        f.stripExclusions();
        await expect(f.io.readAuthority()).rejects.toThrow("membership is unavailable");
    });

    it.each([
        { deviceId: a.deviceId, databaseId: a.databaseId },
        { databaseId: "other-db" },
        { expectedRevision: "2-stale" },
        { completedGeneration: 8 },
    ])("rejects stale or self removal %j before writing", async (changes) => {
        const f = fixture();
        await expect(removeGcDevice(f.io, { ...f.request, ...changes })).rejects.toThrow();
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it("requires the original database and its exact durable position before publication", async () => {
        for (const applied of [null, 8, 10]) {
            const f = fixture({ removed: true, applied });
            await expect(f.readmit()).rejects.toThrow("position");
            expect(f.publishForReadmission).not.toHaveBeenCalled();
        }
        const f = fixture({ removed: true });
        f.io.binding.databaseId = "different-database";
        try {
            await expect(f.readmit()).rejects.toThrow("enrolment");
            expect(f.publishForReadmission).not.toHaveBeenCalled();
        } finally {
            f.io.binding.databaseId = d.databaseId;
        }
    });

    it("admits the same ID with the verified fresh Head and fences a collection's earlier revision", async () => {
        const f = fixture({ removed: true });
        f.forget();
        await f.readmit();
        const authority = await f.io.readAuthority();
        expect(authority).toMatchObject({
            revision: "4-control",
            deviceIds: ["a", "d"],
            members: [a, { ...d, floor: { publication: 2, fingerprint: head(2).fingerprint, lastAppliedGC: 9 } }],
            excluded: [],
        });
        const heads = [{ ...head(1), ...a, evidence: { ...head(1).evidence, databaseId: a.databaseId } }, head(1)];
        expect(gcMembersWithoutAcknowledgement(heads, authority.members!, 9)).toEqual([d.deviceId]);
        expect(gcMembersWithoutAcknowledgement([heads[0], head(2)], authority.members!, 9)).toEqual([]);
        expect(gcMembersWithoutAcknowledgement([heads[0], head(3)], authority.members!, 9)).toEqual([]);
        expect(f.publishForReadmission).toHaveBeenCalledWith(
            { ...bindingD, lastAppliedGC: 9 },
            { databaseId: d.databaseId, publication: 1, fingerprint: head(1).fingerprint },
            expect.any(Function)
        );
        await expect(f.io.compareAndSwap("3-control", [a], [d], open)).rejects.toThrow("control conflict");
    });

    it("keeps the device excluded when a collector locks while the new Head is being published", async () => {
        const f = fixture({ removed: true });
        const publish = f.publishForReadmission.getMockImplementation()!;
        f.publishForReadmission.mockImplementation(async () => {
            const result = await publish();
            f.lock();
            return result;
        });
        await expect(f.readmit()).rejects.toThrow("no longer open");
        await expect(f.io.readAuthority()).resolves.toMatchObject({
            deviceIds: ["a"],
            excluded: [d],
            gc: { state: "preparing" },
        });
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it.each(["lost HEAD response", "unverified Head"] as const)("leaves the device excluded on %s", async (fault) => {
        const f = fixture({ removed: true });
        const publish = f.publishForReadmission.getMockImplementation()!;
        f.publishForReadmission.mockImplementation(async () => {
            if (fault === "lost HEAD response") {
                await publish();
                return undefined;
            }
            return head(2);
        });
        await expect(f.readmit()).rejects.toThrow("new Device Sync Summary Head");
        expect(f.io.compareAndSwap).not.toHaveBeenCalled();
    });

    it.each(["remove", "rejoin"] as const)(
        "verifies the committed %s after a lost control response",
        async (operation) => {
            const f = fixture({ removed: operation === "rejoin" });
            const write = f.io.compareAndSwap;
            f.io.compareAndSwap = vi.fn(async (...args) => {
                await write(...args);
                throw new Error("response lost");
            });
            if (operation === "rejoin") {
                await expect(f.readmit()).resolves.toBeUndefined();
                await expect(f.io.readAuthority()).resolves.toMatchObject({ deviceIds: ["a", "d"] });
            } else {
                await expect(removeGcDevice(f.io, f.request)).resolves.toBeUndefined();
                await expect(f.io.readAuthority()).resolves.toMatchObject({ deviceIds: ["a"] });
            }
        }
    );

    it("verifies lost readmission after the next collector has acquired the lock", async () => {
        const f = fixture({ removed: true });
        const write = f.io.compareAndSwap;
        f.io.compareAndSwap = vi.fn(async (...args) => {
            await write(...args);
            f.lock();
            throw new Error("response lost");
        });
        await expect(f.readmit()).resolves.toBeUndefined();
        await expect(f.io.readAuthority()).resolves.toMatchObject({
            members: [a, { ...d, floor: { publication: 2, lastAppliedGC: 9 } }],
            excluded: [],
            gc: { state: "preparing" },
        });
    });

    it("does not report success if an uncertain rejoin control write never committed", async () => {
        const f = fixture({ removed: true });
        f.io.compareAndSwap = vi.fn(async () => {
            throw new Error("outcome unknown");
        });
        await expect(f.readmit()).rejects.toThrow("Could not verify");
        await expect(f.io.readAuthority()).resolves.toMatchObject({ deviceIds: ["a"], excluded: [d] });
    });
});
