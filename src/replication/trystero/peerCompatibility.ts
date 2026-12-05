import type PouchDB from "pouchdb-core";
import type { JsonLike } from "@lib/rpc";

/** Opaque JSON data exchanged before a peer is admitted for replication. */
export type PeerCompatibilityToken = JsonLike;

/** Check peer compatibility against the physical database used for the transfer. */
export interface PeerCompatibilityPolicy {
    /**
     * Read the token that represents the database before attempting a transfer.
     * @param database - The database supplying the transfer's current state.
     * @returns The compatibility token, with explicit null for a neutral database.
     */
    readToken(database: Pick<PouchDB.Database, "get">): Promise<PeerCompatibilityToken>;
    /**
     * Check a peer's wire value against the database's state at verification time.
     * @param database - The database to verify.
     * @param peerToken - The untrusted wire value, including a potentially omitted argument.
     * @returns The local token that was used for the comparison.
     * @throws If the peer token is invalid or incompatible.
     */
    verifyCompatibility(
        database: Pick<PouchDB.Database, "get">,
        peerToken: unknown
    ): Promise<PeerCompatibilityToken>;
}

/** The default policy uses the neutral token when no compatibility feature is configured. */
export const NOOP_PEER_COMPATIBILITY_POLICY: PeerCompatibilityPolicy = {
    readToken: async () => null,
    verifyCompatibility: async (_database, peerToken) => {
        if (peerToken !== null) {
            throw new Error("The peer did not return a neutral compatibility token.");
        }
        return null;
    },
};
