import type { CouchDBGcFreshFetchScope, CouchDBGcFreshFetchState, CouchDBGcManagement } from "@lib/replication";
import { isActiveReplicatorContextBoundToSetting } from "@lib/replication/ReplicatorProvider";
import type { ReplicatorService } from "@lib/services/base/ReplicatorService";
import type { SettingService } from "@lib/services/base/SettingService";

type Settings = ReturnType<SettingService["currentSettings"]>;
type FreshFetchProvider = Pick<
    CouchDBGcManagement,
    "getCouchDBGcFreshFetchState" | "pullCouchDBGcFreshFetch" | "completeCouchDBGcFreshFetch"
>;

export async function withGcFreshFetchProvider<T>(
    replicator: ReplicatorService,
    settings: Settings,
    perform: (provider: FreshFetchProvider) => Promise<T>
): Promise<T> {
    const result = await replicator.runWithActiveReplicatorContext(async (context) => {
        if (!isActiveReplicatorContextBoundToSetting(context, settings)) {
            throw new Error("The selected CouchDB connection changed during Fetch.");
        }
        const provider = context.replicator as Partial<FreshFetchProvider>;
        if (
            typeof provider.getCouchDBGcFreshFetchState !== "function" ||
            typeof provider.pullCouchDBGcFreshFetch !== "function" ||
            typeof provider.completeCouchDBGcFreshFetch !== "function"
        ) {
            throw new Error("The selected CouchDB connection cannot join Coordinated GC after Fetch.");
        }
        return { value: await perform(provider as FreshFetchProvider) };
    });
    if (!result) {
        throw new Error("The selected CouchDB connection is unavailable for Fetch.");
    }
    return result.value;
}

export function sameGcFetchBinding(left: CouchDBGcFreshFetchScope, right: CouchDBGcFreshFetchScope): boolean {
    return (
        left.binding.remoteId === right.binding.remoteId &&
        left.binding.deviceId === right.binding.deviceId &&
        left.binding.databaseId === right.binding.databaseId
    );
}

export function canResumeGcFetch(state: CouchDBGcFreshFetchState, checkpoint: CouchDBGcFreshFetchScope): boolean {
    return (
        (state.membership === "new" || state.membership === "active") &&
        state.completedGeneration === checkpoint.completedGeneration &&
        sameGcFetchBinding(state, checkpoint)
    );
}

export function requireFreshGcFetchScope(
    before: CouchDBGcFreshFetchState,
    after: CouchDBGcFreshFetchState
): CouchDBGcFreshFetchScope {
    const { binding, completedGeneration } = after;
    if (
        after.membership !== "new" ||
        binding.remoteId !== before.binding.remoteId ||
        binding.databaseId === before.binding.databaseId ||
        binding.deviceId === before.binding.deviceId ||
        completedGeneration !== before.completedGeneration
    ) {
        throw new Error("The new local database could not be bound to the starting Coordinated GC generation.");
    }
    return { binding, completedGeneration };
}

export function isGcFetchScope(scope: unknown): scope is CouchDBGcFreshFetchScope {
    if (typeof scope !== "object" || scope === null || !("binding" in scope) || !("completedGeneration" in scope)) {
        return false;
    }
    const { binding, completedGeneration } = scope;
    return (
        typeof completedGeneration === "number" &&
        Number.isSafeInteger(completedGeneration) &&
        completedGeneration >= 0 &&
        typeof binding === "object" &&
        binding !== null &&
        (["remoteId", "deviceId", "databaseId"] as const).every((key) => {
            const value = (binding as Record<string, unknown>)[key];
            return typeof value === "string" && value.length > 0;
        })
    );
}
