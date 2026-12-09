import { GC_PEER_COMPATIBILITY_POLICY } from "@lib/replication/GC/peerGenerationCompatibility.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";
import { createCouchDBGCTransferParticipant } from "@lib/replication/couchdb/GC/transferCoordinator.ts";
import { runCouchDBGCCollection } from "@lib/replication/couchdb/GC/collector.ts";
import { createGCCollectionOwner } from "./gcCollectionOwner.ts";
import { assertLocalGCResetAllowed } from "@lib/replication/GC/localGenerationState.ts";
import { createInstanceLogFunction, type LogFunction } from "@lib/services/lib/logUtils.ts";
import { useGCChunkConflictCleanup } from "@lib/serviceFeatures/gcChunkConflicts.ts";
import { useGCPins } from "@lib/serviceFeatures/gcPins.ts";
import { useGCUnsentChunkRefs } from "@lib/serviceFeatures/gcUnsentChunkRefs.ts";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule.ts";

type GCHost = NecessaryServices<
    "API" | "database" | "databaseEvents" | "remote" | "replication" | "appLifecycle",
    never
>;

/** The host owns logging and the resources on which this feature registers policy. */
interface GCContext {
    log: LogFunction;
    services: Omit<GCHost["services"], "API" | "context">;
}

/**
 * Compose Coordinated GC for the host's database and replication lifecycle.
 * @param host - The services that own the databases, remote connections, and peer policies.
 */
export function useCoordinatedGCFeature(host: GCHost): void {
    const { API, database, databaseEvents, remote, replication, appLifecycle } = host.services;
    const context: GCContext = {
        log: createInstanceLogFunction("SF:CoordinatedGC", API),
        services: { database, databaseEvents, remote, replication, appLifecycle },
    };
    registerGCContext(context);
}

/** Register admission, retained references, and teardown against the same host. */
function registerGCContext({ log, services }: GCContext): void {
    const { database, databaseEvents, remote, replication, appLifecycle } = services;
    const currentDatabase = () => database.localDatabaseDirect?.localDatabase;
    const contributors = createGCRetainedRefContributors();
    useGCPins(contributors);
    useGCUnsentChunkRefs(contributors);
    const collection = createGCCollectionOwner(
        currentDatabase,
        (request, signal) => runCouchDBGCCollection({ ...request, ...contributors, log: request.log ?? log }, signal),
        () => database.localDatabaseDirect?.closeSignal
    );
    async function stopCollection(local = currentDatabase()) {
        await collection.stopCollection(local);
        return true;
    }
    databaseEvents.onBeforeDatabaseRecovery.addHandler(() => stopCollection());
    databaseEvents.onCloseDatabase.addHandler((owner) => stopCollection(owner.localDatabase));
    appLifecycle.onBeforeUnload.addHandler(async () => {
        await collection.stopForUnload();
        return true;
    });
    databaseEvents.onBeforeResetDatabase.addHandler(async ({ database }) => {
        await assertLocalGCResetAllowed(database);
        return true;
    });

    const tidyChunks = useGCChunkConflictCleanup(replication, databaseEvents, currentDatabase, log);
    remote.setCouchDBTransferParticipant(createCouchDBGCTransferParticipant(replication, tidyChunks, log, collection));
    replication.setPeerCompatibility(GC_PEER_COMPATIBILITY_POLICY);
}
