import type { DeviceAgreementAuthority } from "./membership.types.ts";
import type { GcOpenGenerationControl } from "./generation.types.ts";
import type { GcLocalBinding } from "./localBinding.ts";

type GcGenerationPlan =
    | { kind: "unconfigured" }
    | { kind: "baseline" }
    | { kind: "current" }
    | { kind: "catch-up"; control: GcOpenGenerationControl };

type AppliedPosition = { lastAppliedGC: number; matchesBinding: boolean };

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
    if (gc && gc.state !== "open") {
        throw new Error(`CouchDB garbage collection is locked by ${gc.owner} (started at ${gc.started}).`);
    }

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
    requireGCPosition(gc?.state === "open" && gc.result && local.lastAppliedGC + 1 === completedGeneration);
    return { kind: "catch-up", control: gc };
}

export function requireGCPosition(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The local CouchDB garbage collection position could not be verified.");
    }
}
