import type PouchDB from "pouchdb-core";
import type { PeerCompatibilityPolicy } from "@lib/replication/trystero/peerCompatibility.ts";
import { GCStateError } from "./errors.ts";
import { isGCGeneration, readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";

/** The GC generation and remote identity exchanged during peer compatibility checks. */
export type PeerGCPosition = {
    readonly remoteId: string;
    readonly lastAppliedGC: number;
};

const GC_POSITION_REFUSAL =
    "Please synchronise with the configured CouchDB remote before using P2P synchronisation so that Chunk safety can be verified.";

function isSettledPosition(position: unknown): position is PeerGCPosition | null {
    return (
        position === null ||
        (typeof position === "object" &&
            !Array.isArray(position) &&
            "remoteId" in position &&
            typeof position.remoteId === "string" &&
            position.remoteId !== "" &&
            "lastAppliedGC" in position &&
            isGCGeneration(position.lastAppliedGC) &&
            position.lastAppliedGC > 0 &&
            !("applyingGeneration" in position))
    );
}

function assertPeerGCPositionsMatch(local: PeerGCPosition | null, peer: unknown): void {
    if (!isSettledPosition(peer)) {
        throw new GCStateError(GC_POSITION_REFUSAL);
    }
    if (local?.remoteId !== peer?.remoteId || local?.lastAppliedGC !== peer?.lastAppliedGC) {
        throw new GCStateError(GC_POSITION_REFUSAL);
    }
}

/** Read the settled position of the physical database, or null when it has no checkpoint. */
async function readPeerGCPosition(database: Pick<PouchDB.Database, "get">): Promise<PeerGCPosition | null> {
    const position = await readLocalGCPosition(database);
    if (!position) {
        return null;
    }
    const { remoteId, lastAppliedGC, applyingGeneration } = position;
    if (applyingGeneration !== undefined) {
        throw new GCStateError(GC_POSITION_REFUSAL);
    }
    return lastAppliedGC === 0 ? null : { remoteId, lastAppliedGC };
}

/** Verify Coordinated GC compatibility using the caller's current database. */
export const GC_PEER_COMPATIBILITY_POLICY: PeerCompatibilityPolicy = {
    readToken: readPeerGCPosition,
    async verifyCompatibility(database, peerToken) {
        const local = await readPeerGCPosition(database);
        assertPeerGCPositionsMatch(local, peerToken);
        return local;
    },
};
