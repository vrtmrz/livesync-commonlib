import type { DeviceAgreementMember } from "./membership.types.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSummary.types.ts";
import { isDigest, isPublication } from "./publication.predicates.ts";

function matchesMemberHead(
    head: DeviceSyncSummaryParticipant | undefined,
    member: DeviceAgreementMember,
    generation: number
): boolean {
    if (
        head?.status !== "verified" ||
        head.databaseId !== member.databaseId ||
        head.evidence.databaseId !== member.databaseId ||
        head.evidence.lastAppliedGC !== generation ||
        !isPublication(head.publication) ||
        !isDigest(head.fingerprint)
    ) {
        return false;
    }
    const floor = member.floor;
    return (
        !floor ||
        (generation >= floor.lastAppliedGC &&
            (head.publication > floor.publication ||
                (head.publication === floor.publication && head.fingerprint === floor.fingerprint)))
    );
}

/** List members without a unique, verified Head at the required generation and enrolment floor. */
export function gcMembersWithoutAcknowledgement(
    heads: readonly DeviceSyncSummaryParticipant[],
    members: readonly DeviceAgreementMember[],
    generation: number
): readonly string[] {
    const byDevice = new Map<string, DeviceSyncSummaryParticipant>();
    const duplicateIds = new Set<string>();
    for (const head of heads) {
        if (byDevice.has(head.deviceId)) {
            duplicateIds.add(head.deviceId);
        }
        byDevice.set(head.deviceId, head);
    }
    return members
        .filter(
            (member) =>
                duplicateIds.has(member.deviceId) ||
                !matchesMemberHead(byDevice.get(member.deviceId), member, generation)
        )
        .map(({ deviceId }) => deviceId);
}
