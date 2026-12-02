import { describe, expect, it, vi } from "vitest";
import { VERSIONING_DOCID } from "@lib/common/types.ts";
import { declareRemoteFeatures } from "@lib/pouchdb/negotiation.ts";
import {
    assessRemoteFeatureDocument,
    COUCHDB_GC_GENERATION_LOCKS_FEATURE,
} from "@lib/pouchdb/remoteFeatureCompatibility.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import type { GcOpenGenerationControl } from "./gcGeneration.ts";
import type { GcInitialEnrolmentIO } from "./gcInitialEnrolment.ts";
import { enrolGcGenerationZero } from "./gcInitialEnrolment.ts";

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const binding = { remoteId: digestA, deviceId: "device-a", databaseId: "database-a" };
const deviceIds = ["device-a", "device-b"];

type MutableIO = GcInitialEnrolmentIO & {
    authority: DeviceAgreementAuthority;
    heads: readonly DeviceSyncSummaryParticipant[];
    declarationCount: number;
    casCalls: Array<{
        expectedRevision: string | null;
        members: readonly DeviceAgreementMember[];
        gc: GcOpenGenerationControl;
    }>;
    setAuthority(authority: DeviceAgreementAuthority): void;
};

function head(
    deviceId: string,
    databaseId: string,
    lastAppliedGC: number | null = null,
    publication = 1,
    fingerprint = digestA
): DeviceSyncSummaryParticipant {
    return {
        deviceId,
        status: "verified",
        databaseId,
        publication,
        fingerprint,
        evidence: {
            databaseId,
            through: 17,
            anchors: [],
            lastAppliedGC,
        },
    };
}

function member(deviceId: string, databaseId: string, floor?: DeviceAgreementMember["floor"]): DeviceAgreementMember {
    return { deviceId, databaseId, ...(floor ? { floor } : {}) };
}

function createIO(
    initialAuthority: DeviceAgreementAuthority | undefined = { revision: null, deviceIds },
    initialHeads: readonly DeviceSyncSummaryParticipant[] = [
        head("device-a", "database-a"),
        head("device-b", "database-b", null, 1, digestB),
    ]
): MutableIO {
    let authority = structuredClone(initialAuthority ?? { revision: null, deviceIds });
    let heads = structuredClone(initialHeads);
    const casCalls: MutableIO["casCalls"] = [];
    let declarationCount = 0;
    return {
        binding,
        get authority() {
            return structuredClone(authority);
        },
        set authority(value: DeviceAgreementAuthority) {
            authority = structuredClone(value);
        },
        get heads() {
            return structuredClone(heads);
        },
        set heads(value: readonly DeviceSyncSummaryParticipant[]) {
            heads = structuredClone(value);
        },
        get declarationCount() {
            return declarationCount;
        },
        casCalls,
        setAuthority(value) {
            authority = structuredClone(value);
        },
        async readAuthority() {
            return structuredClone(authority);
        },
        async readHeads() {
            return structuredClone(heads);
        },
        async declareGcCapability() {
            declarationCount += 1;
            return true;
        },
        async compareAndSwapControl(expectedRevision, members, gc) {
            casCalls.push({ expectedRevision, members: structuredClone(members), gc: structuredClone(gc) });
            if (authority.revision !== expectedRevision) {
                return undefined;
            }
            const revision = expectedRevision === null ? "1-control" : "2-control";
            authority = { ...authority, revision, members: structuredClone(members), gc: structuredClone(gc) };
            return revision;
        },
    };
}

describe("initial CouchDB garbage collection enrolment", () => {
    it("declares a feature understood by current ordinary clients", async () => {
        let versionDocument = {
            _id: VERSIONING_DOCID,
            type: "versioninfo",
            version: 13,
            used_features: [] as string[],
        };
        const database = {
            get: vi.fn(async () => structuredClone(versionDocument)),
            put: vi.fn(async (document: typeof versionDocument) => {
                versionDocument = structuredClone(document);
                return { ok: true };
            }),
        } as unknown as PouchDB.Database;

        await expect(declareRemoteFeatures(database, [COUCHDB_GC_GENERATION_LOCKS_FEATURE])).resolves.toBe(true);
        expect(versionDocument.used_features).toContain(COUCHDB_GC_GENERATION_LOCKS_FEATURE);
        expect(assessRemoteFeatureDocument(versionDocument)).toEqual({
            status: "supported",
            usedFeatures: [COUCHDB_GC_GENERATION_LOCKS_FEATURE],
        });
    });

    it("creates one regular G0 control from verified pre-GC Heads", async () => {
        const io = createIO();

        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "enrolled", revision: "1-control" });

        expect(io.authority).toMatchObject({
            revision: "1-control",
            members: [member("device-a", "database-a"), member("device-b", "database-b")],
            gc: { state: "open", completedGeneration: 0 },
        });
        expect(io.casCalls).toHaveLength(1);
        expect(io.casCalls[0]?.expectedRevision).toBeNull();
        expect(io.declarationCount).toBe(1);
    });

    it("does not enrol an unverified, incomplete, or duplicate physical roster", async () => {
        const incomplete = createIO({ revision: null, deviceIds }, [head("device-a", "database-a")]);
        await expect(enrolGcGenerationZero(incomplete)).rejects.toThrow("could not be verified");
        expect(incomplete.declarationCount).toBe(0);
        expect(incomplete.casCalls).toHaveLength(0);

        const unknown = createIO({ revision: null, deviceIds }, [
            head("device-a", "database-a"),
            { deviceId: "device-b", status: "unknown" },
        ]);
        await expect(enrolGcGenerationZero(unknown)).rejects.toThrow("could not be verified");
        expect(unknown.casCalls).toHaveLength(0);

        const duplicatePhysical = createIO({ revision: null, deviceIds }, [
            head("device-a", "database-a"),
            head("device-b", "database-a", null, 1, digestB),
        ]);
        await expect(enrolGcGenerationZero(duplicatePhysical)).rejects.toThrow("could not be verified");
        expect(duplicatePhysical.casCalls).toHaveLength(0);
    });

    it("does not treat a non-null pre-GC Head as an acknowledgement for a new G0", async () => {
        const io = createIO({ revision: null, deviceIds }, [
            head("device-a", "database-a", 0),
            head("device-b", "database-b", null, 1, digestB),
        ]);

        await expect(enrolGcGenerationZero(io)).rejects.toThrow("could not be verified");
        expect(io.declarationCount).toBe(0);
        expect(io.casCalls).toHaveLength(0);
    });

    it("returns the existing same-scope G0 without resetting it", async () => {
        const io = createIO(
            {
                revision: "1-control",
                deviceIds,
                members: [member("device-a", "database-a"), member("device-b", "database-b")],
                gc: { state: "open", completedGeneration: 0 },
            },
            [head("device-a", "database-a", 0), head("device-b", "database-b", 0, 2, digestB)]
        );

        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "already-enrolled", revision: "1-control" });
        expect(io.casCalls).toHaveLength(0);
        expect(io.authority.gc).toEqual({ state: "open", completedGeneration: 0 });
    });

    it("returns an existing same-scope later generation without resetting it", async () => {
        const io = createIO(
            {
                revision: "3-control",
                deviceIds,
                members: [
                    member("device-a", "database-a", { publication: 1, fingerprint: digestA, lastAppliedGC: 0 }),
                    member("device-b", "database-b"),
                ],
                gc: { state: "open", completedGeneration: 1 },
            },
            [head("device-a", "database-a", 1, 3, digestA), head("device-b", "database-b", null, 1, digestB)]
        );

        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "already-enrolled", revision: "3-control" });
        expect(io.casCalls).toHaveLength(0);
        expect(io.authority.gc).toEqual({ state: "open", completedGeneration: 1 });
    });

    it("CAS-adds G0 to a live same-scope pre-GC authority while preserving verified floors", async () => {
        const floor = { publication: 1, fingerprint: digestA, lastAppliedGC: 0 } as const;
        const members = [member("device-a", "database-a", floor), member("device-b", "database-b")];
        const io = createIO({ revision: "1-control", deviceIds, members }, [
            head("device-a", "database-a", 0, 2, digestB),
            head("device-b", "database-b", null, 1, digestA),
        ]);

        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "enrolled", revision: "2-control" });
        expect(io.casCalls[0]).toMatchObject({
            expectedRevision: "1-control",
            members,
            gc: { state: "open", completedGeneration: 0 },
        });
        expect(io.authority.members?.[0]).toEqual(members[0]);
    });

    it("refuses a live authority whose floor proves an earlier completed generation", async () => {
        const io = createIO(
            {
                revision: "1-control",
                deviceIds,
                members: [
                    member("device-a", "database-a", { publication: 1, fingerprint: digestA, lastAppliedGC: 1 }),
                    member("device-b", "database-b"),
                ],
            },
            [head("device-a", "database-a", 1, 2, digestB), head("device-b", "database-b", null, 1, digestA)]
        );

        await expect(enrolGcGenerationZero(io)).rejects.toThrow("could not be verified");
        expect(io.casCalls).toHaveLength(0);
    });

    it("keeps a feature declaration retryable after the control CAS fails", async () => {
        const io = createIO();
        const compareAndSwap = io.compareAndSwapControl;
        io.compareAndSwapControl = vi.fn(async () => undefined);

        await expect(enrolGcGenerationZero(io)).rejects.toThrow("control changed");
        expect(io.declarationCount).toBe(1);
        expect(io.authority.revision).toBeNull();

        io.compareAndSwapControl = compareAndSwap.bind(io);
        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "enrolled", revision: "1-control" });
        expect(io.declarationCount).toBe(2);
    });

    it("accepts a concurrent same-scope G0 CAS winner as already enrolled", async () => {
        const io = createIO();
        io.compareAndSwapControl = vi.fn(async (_expectedRevision, members, gc) => {
            io.setAuthority({ revision: "1-control", deviceIds, members: structuredClone(members), gc });
            return undefined;
        });

        await expect(enrolGcGenerationZero(io)).resolves.toEqual({ kind: "already-enrolled", revision: "1-control" });
        expect(io.authority.gc).toEqual({ state: "open", completedGeneration: 0 });
    });
});
