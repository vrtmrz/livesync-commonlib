import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryFingerprint, DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import type { GcOpenGenerationControl } from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";

export type GcMembershipSnapshot = {
    binding: GcLocalBinding;
    authority: DeviceAgreementAuthority;
    lastAppliedGC: number | null;
};

export type GcMembershipRequest = GcLocalBinding & {
    completedGeneration: number;
    expectedRevision: string;
    signal?: AbortSignal;
};

export type GcReadmissionRequest = GcMembershipRequest & {
    publishForReadmission(
        applied: GcLocalBinding & { lastAppliedGC: number },
        previous?: DeviceSyncSummaryFingerprint,
        check?: () => void
    ): Promise<DeviceSyncSummaryFingerprint | undefined>;
};

export type GcMembershipIO = {
    binding: GcLocalBinding;
    readAuthority(): Promise<DeviceAgreementAuthority>;
    readAppliedPosition(): Promise<number | null>;
    readHead(deviceId: string): Promise<DeviceSyncSummaryParticipant | undefined>;
    ensureOwnMilestoneRecord(): Promise<void>;
    checkActive(): void;
    compareAndSwap(
        revision: string,
        members: readonly DeviceAgreementMember[],
        excluded: readonly DeviceAgreementMember[],
        gc: GcOpenGenerationControl
    ): Promise<string>;
};

function sameBinding(left: Pick<GcLocalBinding, "deviceId" | "databaseId">, right: DeviceAgreementMember) {
    return left.deviceId === right.deviceId && left.databaseId === right.databaseId;
}

async function readMembership(io: GcMembershipIO, request: GcMembershipRequest) {
    io.checkActive();
    const { members, excluded, gc, revision } = await io.readAuthority();
    if (
        io.binding.remoteId !== request.remoteId ||
        !members ||
        !revision ||
        !gc ||
        gc.completedGeneration < request.completedGeneration
    ) {
        throw new Error("The confirmed CouchDB garbage collection membership is unavailable.");
    }
    return { members, excluded: excluded ?? [], gc, revision };
}

async function readOpenMembership(io: GcMembershipIO, request: GcMembershipRequest) {
    const { gc, ...membership } = await readMembership(io, request);
    if (gc.state !== "open" || gc.completedGeneration !== request.completedGeneration) {
        throw new Error("The confirmed CouchDB garbage collection membership is no longer open.");
    }
    return { ...membership, gc };
}

type Membership = Awaited<ReturnType<typeof readMembership>>;
type OpenMembership = Awaited<ReturnType<typeof readOpenMembership>>;

async function writeMembership(
    io: GcMembershipIO,
    request: GcMembershipRequest,
    { revision, gc }: OpenMembership,
    members: readonly DeviceAgreementMember[],
    excluded: readonly DeviceAgreementMember[],
    verify: (current: Membership) => Promise<boolean>
): Promise<void> {
    io.checkActive();
    const generation = parseRevisionIdentifier(revision)?.generation;
    let expectedRevision: string | undefined;
    let uncertainty: unknown;
    try {
        const written = await io.compareAndSwap(revision, members, excluded, gc);
        if (generation !== undefined && parseRevisionIdentifier(written)?.generation === generation + 1) {
            expectedRevision = written;
        }
    } catch (error) {
        uncertainty = error;
    }
    const current = await readMembership(io, request);
    const currentRevision = parseRevisionIdentifier(current.revision)?.generation;
    if (
        generation === undefined ||
        currentRevision === undefined ||
        currentRevision <= generation ||
        (expectedRevision !== undefined &&
            currentRevision === generation + 1 &&
            current.revision !== expectedRevision) ||
        !(await verify(current))
    ) {
        throw new Error("Could not verify the CouchDB garbage collection membership change.", { cause: uncertainty });
    }
    io.checkActive();
}

export async function removeGcDevice(io: GcMembershipIO, request: GcMembershipRequest): Promise<void> {
    const initial = await readOpenMembership(io, request);
    if (initial.revision !== request.expectedRevision) {
        throw new Error("The confirmed CouchDB garbage collection membership has changed.");
    }
    const target = initial.members.find((member) => sameBinding(request, member));
    if (
        request.deviceId === io.binding.deviceId ||
        !initial.members.some((member) => sameBinding(io.binding, member)) ||
        !target
    ) {
        throw new Error("The confirmed remote CouchDB device cannot be removed.");
    }
    await writeMembership(
        io,
        request,
        initial,
        initial.members.filter((member) => member.deviceId !== target.deviceId),
        [...initial.excluded, target],
        async ({ members, excluded }) =>
            !members.some((member) => member.deviceId === target.deviceId) &&
            excluded.some((member) => sameBinding(target, member))
    );
}

function meetsPublicationFloor(
    head: { publication: number; fingerprint: string },
    floor: { publication: number; fingerprint: string }
): boolean {
    return (
        head.publication > floor.publication ||
        (head.publication === floor.publication && head.fingerprint === floor.fingerprint)
    );
}

async function requireCurrentPosition(io: GcMembershipIO, generation: number): Promise<void> {
    if ((await io.readAppliedPosition()) !== generation) {
        throw new Error("The local CouchDB garbage collection position does not permit rejoining.");
    }
}

export async function rejoinGcDevice(io: GcMembershipIO, request: GcReadmissionRequest): Promise<void> {
    const initial = await readOpenMembership(io, request);
    if (initial.revision !== request.expectedRevision) {
        throw new Error("The confirmed CouchDB garbage collection membership has changed.");
    }
    const { binding } = io;
    const { deviceId, databaseId } = binding;
    const target = initial.excluded.find((member) => sameBinding(request, member));
    if (!target || !sameBinding(binding, target)) {
        throw new Error("The original CouchDB garbage collection enrolment could not be verified.");
    }
    const { completedGeneration } = request;
    await requireCurrentPosition(io, completedGeneration);
    const previous = await io.readHead(deviceId);
    if (
        previous?.status !== "verified" ||
        previous.databaseId !== databaseId ||
        (target.floor !== undefined && !meetsPublicationFloor(previous, target.floor))
    ) {
        throw new Error("The previous Device Sync Summary Head could not be verified.");
    }
    await io.ensureOwnMilestoneRecord();
    const receipt = await request.publishForReadmission(
        { ...binding, lastAppliedGC: completedGeneration },
        { databaseId, publication: previous.publication, fingerprint: previous.fingerprint },
        io.checkActive
    );
    const head = await io.readHead(deviceId);
    if (
        !receipt ||
        receipt.databaseId !== databaseId ||
        head?.status !== "verified" ||
        head.databaseId !== databaseId ||
        head.publication <= previous.publication ||
        head.publication !== receipt.publication ||
        head.fingerprint !== receipt.fingerprint ||
        head.evidence.lastAppliedGC !== completedGeneration
    ) {
        throw new Error("The new Device Sync Summary Head could not be verified for rejoining.");
    }
    const floor = { publication: head.publication, fingerprint: head.fingerprint, lastAppliedGC: completedGeneration };
    await requireCurrentPosition(io, completedGeneration);
    if ((await readOpenMembership(io, request)).revision !== initial.revision) {
        throw new Error("The CouchDB garbage collection membership changed while rejoining.");
    }
    await writeMembership(
        io,
        request,
        initial,
        [...initial.members, { deviceId, databaseId, floor }],
        initial.excluded.filter((member) => member.deviceId !== deviceId),
        async ({ members }) => {
            const admitted = members.find((member) => sameBinding(binding, member));
            if (
                admitted?.floor?.publication !== floor.publication ||
                admitted.floor.fingerprint !== floor.fingerprint ||
                admitted.floor.lastAppliedGC !== completedGeneration
            ) {
                return false;
            }
            const current = await io.readHead(deviceId);
            return (
                current?.status === "verified" &&
                current.databaseId === databaseId &&
                current.evidence.lastAppliedGC !== null &&
                current.evidence.lastAppliedGC >= completedGeneration &&
                meetsPublicationFloor(current, floor)
            );
        }
    );
}
