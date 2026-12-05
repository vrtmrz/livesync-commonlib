import type { IReplicationService } from "../../services/base/IService.ts";

/** Run local GC work after this device's P2P room has finished retiring. */
export async function withP2PPausedForGC<T>(
    replication: Pick<IReplicationService, "pauseP2PForCouchDBGC"> | undefined,
    operation: () => Promise<T>
): Promise<T> {
    const release = await replication?.pauseP2PForCouchDBGC?.();
    try {
        return await operation();
    } finally {
        release?.();
    }
}
