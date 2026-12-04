import type { DeviceAgreementAuthority } from "./membership.types.ts";
import type { GcGenerationControl, GcOpenGenerationControl } from "./generation.types.ts";
import type { GcLocalBinding } from "./localBinding.ts";

type GcGenerationPlan =
    | { kind: "unconfigured" }
    | { kind: "baseline" }
    | { kind: "current" }
    | { kind: "catch-up"; control: GcOpenGenerationControl };

type AppliedPosition = { lastAppliedGC: number; matchesBinding: boolean };

/** Veto transfer using only the observed remote GC control. */
export function assertGCTransferUnlocked(
    control: GcGenerationControl | undefined
): asserts control is GcOpenGenerationControl | undefined {
    if (control && control.state !== "open") {
        throw new Error(`CouchDB garbage collection is locked by ${control.owner} (started at ${control.started}).`);
    }
}

/** Select the next transfer action from verified membership and the device's applied position. */
export function planGCAdmission(
    authority: DeviceAgreementAuthority,
    binding: GcLocalBinding,
    local: AppliedPosition | undefined
): GcGenerationPlan {
    if (authority.revision === null && !local) {
        return { kind: "unconfigured" };
    }
    const gc = authority.gc;
    assertGCTransferUnlocked(gc);

    const member = authority.members?.find(({ deviceId }) => deviceId === binding.deviceId);
    if (authority.revision === null || member?.databaseId !== binding.databaseId) {
        throw new Error("The local CouchDB garbage collection enrolment could not be verified.");
    }

    const completedGeneration = gc?.completedGeneration ?? 0;
    const floor = member.floor?.lastAppliedGC ?? 0;
    if (!local) {
        requireGCPosition(completedGeneration === 0 && floor === 0);
        return { kind: "baseline" };
    }
    requireGCPosition(
        local.matchesBinding && local.lastAppliedGC >= floor && local.lastAppliedGC <= completedGeneration
    );
    if (local.lastAppliedGC === completedGeneration) {
        return { kind: "current" };
    }
    requireGCPosition(gc?.result && local.lastAppliedGC + 1 === completedGeneration);
    return { kind: "catch-up", control: gc };
}

export function requireGCPosition(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The local CouchDB garbage collection position could not be verified.");
    }
}
