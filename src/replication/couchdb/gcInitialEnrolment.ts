import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import type { GcOpenGenerationControl } from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";
import { isDigest, isNonEmptyString, isNonNegativeSafeInteger, isPublication } from "./deviceSummaryValidation.ts";

export type GcInitialEnrolmentResult =
    | { kind: "enrolled"; revision: string }
    | { kind: "already-enrolled"; revision: string };

export interface GcInitialEnrolmentIO {
    binding: GcLocalBinding;
    readAuthority(): Promise<DeviceAgreementAuthority>;
    readHeads(authority: DeviceAgreementAuthority): Promise<readonly DeviceSyncSummaryParticipant[]>;
    declareGcCapability(): Promise<boolean>;
    compareAndSwapControl(
        expectedRevision: string | null,
        members: readonly DeviceAgreementMember[],
        gc: GcOpenGenerationControl
    ): Promise<string | undefined>;
    checkActive?(): void;
}

type VerifiedSnapshot = {
    authority: DeviceAgreementAuthority;
    heads: readonly DeviceSyncSummaryParticipant[];
    members: readonly DeviceAgreementMember[];
};

function requireEnrolment(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection initial enrolment could not be verified.");
    }
}

function compareIds(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function sameAuthority(left: DeviceAgreementAuthority, right: DeviceAgreementAuthority): boolean {
    return (
        left.revision === right.revision &&
        JSON.stringify([...left.deviceIds].sort(compareIds)) ===
            JSON.stringify([...right.deviceIds].sort(compareIds)) &&
        JSON.stringify(left.members ?? null) === JSON.stringify(right.members ?? null) &&
        JSON.stringify(left.gc ?? null) === JSON.stringify(right.gc ?? null)
    );
}

function sameHeads(
    left: readonly DeviceSyncSummaryParticipant[],
    right: readonly DeviceSyncSummaryParticipant[]
): boolean {
    const canonical = (heads: readonly DeviceSyncSummaryParticipant[]) =>
        heads.map((head) => JSON.stringify(head)).sort(compareIds);
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function sameMemberIdentities(
    left: readonly DeviceAgreementMember[],
    right: readonly DeviceAgreementMember[]
): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const rightByDevice = new Map(right.map(({ deviceId, databaseId }) => [deviceId, databaseId]));
    return (
        rightByDevice.size === right.length &&
        left.every(({ deviceId, databaseId }) => rightByDevice.get(deviceId) === databaseId)
    );
}

function satisfiesExistingFloor(
    head: Extract<DeviceSyncSummaryParticipant, { status: "verified" }>,
    member: DeviceAgreementMember
): boolean {
    const floor = member.floor;
    if (!floor) {
        return head.evidence.lastAppliedGC === null;
    }
    return (
        floor.lastAppliedGC === 0 &&
        head.evidence.lastAppliedGC === 0 &&
        (head.publication > floor.publication ||
            (head.publication === floor.publication && head.fingerprint === floor.fingerprint))
    );
}

function verifyMembers(
    authority: DeviceAgreementAuthority,
    binding: GcLocalBinding,
    heads: readonly DeviceSyncSummaryParticipant[]
): readonly DeviceAgreementMember[] {
    const deviceIds = authority.deviceIds;
    requireEnrolment(
        Array.isArray(deviceIds) &&
            deviceIds.length > 0 &&
            deviceIds.every((deviceId) => isNonEmptyString(deviceId)) &&
            new Set(deviceIds).size === deviceIds.length &&
            heads.length === deviceIds.length
    );
    requireEnrolment(
        authority.revision === null ||
            (isNonEmptyString(authority.revision) && parseRevisionIdentifier(authority.revision) !== undefined)
    );
    if (authority.revision === null) {
        requireEnrolment(authority.members === undefined && authority.gc === undefined);
    } else {
        requireEnrolment(Array.isArray(authority.members) && authority.members.length === deviceIds.length);
    }

    const expectedIds = new Set(deviceIds);
    const headsByDevice = new Map<string, Extract<DeviceSyncSummaryParticipant, { status: "verified" }>>();
    const physicalIds = new Set<string>();
    for (const head of heads) {
        requireEnrolment(
            head.status === "verified" &&
                expectedIds.has(head.deviceId) &&
                !headsByDevice.has(head.deviceId) &&
                isNonEmptyString(head.databaseId) &&
                head.databaseId === head.evidence.databaseId &&
                isPublication(head.publication) &&
                isDigest(head.fingerprint) &&
                (head.evidence.lastAppliedGC === null || isNonNegativeSafeInteger(head.evidence.lastAppliedGC)) &&
                !physicalIds.has(head.databaseId)
        );
        headsByDevice.set(head.deviceId, head);
        physicalIds.add(head.databaseId);
    }
    requireEnrolment(headsByDevice.size === expectedIds.size && headsByDevice.has(binding.deviceId));
    requireEnrolment(headsByDevice.get(binding.deviceId)?.databaseId === binding.databaseId);

    const identities = [...headsByDevice]
        .map(([deviceId, head]) => ({ deviceId, databaseId: head.databaseId }))
        .sort((left, right) => compareIds(left.deviceId, right.deviceId));
    if (authority.revision === null) {
        requireEnrolment([...headsByDevice.values()].every((head) => head.evidence.lastAppliedGC === null));
        return identities;
    }

    const members = authority.members!;
    requireEnrolment(sameMemberIdentities(members, identities));
    const headsByMember = headsByDevice;
    if (authority.gc === undefined) {
        requireEnrolment(
            members.every((member) => {
                const head = headsByMember.get(member.deviceId);
                return head !== undefined && satisfiesExistingFloor(head, member);
            })
        );
    } else {
        requireEnrolment(
            members.every(
                ({ floor }) => floor === undefined || floor.lastAppliedGC <= authority.gc!.completedGeneration
            )
        );
    }
    return members;
}

async function readStableSnapshot(io: GcInitialEnrolmentIO): Promise<VerifiedSnapshot> {
    io.checkActive?.();
    const authority = await io.readAuthority();
    const heads = await io.readHeads(authority);
    const members = verifyMembers(authority, io.binding, heads);
    io.checkActive?.();

    const currentAuthority = await io.readAuthority();
    requireEnrolment(sameAuthority(authority, currentAuthority));
    const currentHeads = await io.readHeads(currentAuthority);
    verifyMembers(currentAuthority, io.binding, currentHeads);
    requireEnrolment(sameHeads(heads, currentHeads));
    io.checkActive?.();
    return { authority, heads, members };
}

function isSameEnrolmentScope(snapshot: VerifiedSnapshot, members: readonly DeviceAgreementMember[]): boolean {
    return snapshot.authority.revision !== null && sameMemberIdentities(snapshot.members, members);
}

/** Explicitly enrol an existing remote at G0, or report the already-enrolled scope without resetting it. */
export async function enrolGcGenerationZero(io: GcInitialEnrolmentIO): Promise<GcInitialEnrolmentResult> {
    const baseline = await readStableSnapshot(io);
    io.checkActive?.();
    if (!(await io.declareGcCapability())) {
        throw new Error("The remote database cannot declare CouchDB garbage collection support.");
    }

    // Declaring the feature is monotonic. Re-reading the same authority and Heads makes a failed
    // attempt safe to retry while preventing a stale baseline from creating the control.
    const verified = await readStableSnapshot(io);
    requireEnrolment(
        sameAuthority(baseline.authority, verified.authority) && sameHeads(baseline.heads, verified.heads)
    );

    if (verified.authority.gc !== undefined) {
        requireEnrolment(isSameEnrolmentScope(verified, baseline.members));
        return { kind: "already-enrolled", revision: verified.authority.revision! };
    }

    io.checkActive?.();
    const revision = await io.compareAndSwapControl(verified.authority.revision, verified.members, {
        state: "open",
        completedGeneration: 0,
    });
    if (revision === undefined) {
        const winner = await readStableSnapshot(io);
        if (winner.authority.gc !== undefined && isSameEnrolmentScope(winner, verified.members)) {
            return { kind: "already-enrolled", revision: winner.authority.revision! };
        }
        throw new Error("The CouchDB garbage collection control changed during initial enrolment.");
    }
    requireEnrolment(parseRevisionIdentifier(revision) !== undefined);

    const current = await readStableSnapshot(io);
    requireEnrolment(isSameEnrolmentScope(current, verified.members) && current.authority.gc !== undefined);
    return current.authority.revision === revision &&
        current.authority.gc.state === "open" &&
        current.authority.gc.completedGeneration === 0
        ? { kind: "enrolled", revision }
        : { kind: "already-enrolled", revision: current.authority.revision! };
}
