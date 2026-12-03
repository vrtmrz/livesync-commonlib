import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { GcOpenGenerationControl } from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";

export type CouchDBGcFreshFetchScope = {
    binding: GcLocalBinding;
    completedGeneration: number;
};
export type CouchDBGcFreshFetchState = CouchDBGcFreshFetchScope & {
    membership: "active" | "excluded" | "new" | "unverified";
};

type FreshFetchIO = {
    binding: GcLocalBinding;
    readAuthority(): Promise<DeviceAgreementAuthority>;
    initialiseFreshPosition(generation: number, allowCreate: boolean): Promise<void>;
    ensureOwnMilestoneRecord(): Promise<void>;
    compareAndSwap(
        revision: string,
        members: readonly DeviceAgreementMember[],
        gc: GcOpenGenerationControl
    ): Promise<string>;
};

export function getGcFreshFetchState(
    binding: GcLocalBinding,
    authority: DeviceAgreementAuthority
): CouchDBGcFreshFetchState | undefined {
    const { revision, gc, members, excluded } = authority;
    if (!gc) {
        return undefined;
    }
    if (gc.state !== "open" || !revision || !members) {
        throw new Error("The CouchDB garbage collection membership is not open for Fetch.");
    }
    const { deviceId, databaseId } = binding;
    const active = members.find((member) => member.deviceId === deviceId || member.databaseId === databaseId);
    const removed = excluded?.some((member) => member.deviceId === deviceId || member.databaseId === databaseId);
    let membership: CouchDBGcFreshFetchState["membership"] = removed ? "excluded" : "new";
    if (active) {
        const verified = active.databaseId === databaseId && active.deviceId === deviceId && !removed;
        membership = verified ? "active" : "unverified";
    }
    return { binding, completedGeneration: gc.completedGeneration, membership };
}

export function checkGcFreshFetchScope(
    state: CouchDBGcFreshFetchState | undefined,
    scope: CouchDBGcFreshFetchScope
): CouchDBGcFreshFetchState {
    if (
        !state ||
        state.membership === "excluded" ||
        state.membership === "unverified" ||
        state.binding.remoteId !== scope.binding.remoteId ||
        state.binding.deviceId !== scope.binding.deviceId ||
        state.binding.databaseId !== scope.binding.databaseId ||
        state.completedGeneration !== scope.completedGeneration
    ) {
        throw new Error("The CouchDB garbage collection Fetch binding or generation has changed.");
    }
    return state;
}

export async function completeGcFreshFetch(io: FreshFetchIO, scope: CouchDBGcFreshFetchScope): Promise<void> {
    const { binding } = io;
    const initial = await io.readAuthority();
    const state = checkGcFreshFetchScope(getGcFreshFetchState(binding, initial), scope);
    const { completedGeneration } = scope;
    await io.initialiseFreshPosition(completedGeneration, state.membership === "new");
    if (state.membership === "new") {
        const { revision, gc, members } = initial;
        if (!revision || gc?.state !== "open" || !members) {
            throw new Error("The CouchDB garbage collection control is not open for Fetch completion.");
        }
        const { deviceId, databaseId } = binding;
        let uncertainty: unknown;
        try {
            await io.compareAndSwap(revision, [...members, { deviceId, databaseId }], gc);
        } catch (error) {
            uncertainty = error;
        }
        const current = checkGcFreshFetchScope(getGcFreshFetchState(binding, await io.readAuthority()), scope);
        if (current.membership !== "active") {
            throw new Error("Could not verify the new CouchDB garbage collection enrolment.", { cause: uncertainty });
        }
    }
    await io.ensureOwnMilestoneRecord();
    const admitted = checkGcFreshFetchScope(getGcFreshFetchState(binding, await io.readAuthority()), scope);
    if (admitted.membership !== "active") {
        throw new Error("Could not verify the new CouchDB garbage collection enrolment.");
    }
}
