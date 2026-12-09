import type { EntryDoc, RemoteDBSettings } from "@lib/common/types.ts";
import type { ReplicationReceivePolicyError } from "@lib/common/LSError.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import type { OwnedCouchDBConnection } from "@lib/services/base/RemoteConnection.ts";

/** The direction requested for a CouchDB replication transfer. */
export type CouchDBTransferMode = "sync" | "pullOnly" | "pushOnly";
/** The native handle for a one-way Pull and its lifecycle events. */
type CouchDBPull = PouchDB.Replication.Replication<EntryDoc>;
/** A native PouchDB transfer handle owned by an admitted session. */
export type CouchDBTransfer = PouchDB.Replication.Sync<EntryDoc> | CouchDBPull;

/** Stop a receive transfer after the current batch, optionally reporting a policy refusal. */
export type CouchDBTransferStopDecision =
    | { kind: "stop" }
    | { kind: "reject"; error: ReplicationReceivePolicyError };

/** Observe incoming batches before replication completion is processed. */
export interface CouchDBReceivedBatchObserver {
    observeReceivedBatch(docs: readonly EntryDoc[]): Promise<CouchDBTransferStopDecision | undefined>;
}

/** The local owner, settings, and services available when preparing a single CouchDB transfer. */
export interface CouchDBTransferPreparation {
    localOwner: LiveSyncLocalDB;
    settings: RemoteDBSettings;
    mode: CouchDBTransferMode;
    continuous: boolean;
    /** Read the connection's Security Seed for participant operations that require it. */
    getSecuritySeed(): Promise<Uint8Array<ArrayBuffer>>;
    /** Record a participant failure using the transfer's logger. */
    log(error: unknown): void;
}

/** A transfer's participant resources have the same lifetime as its owned connection. */
export interface CouchDBTransferSession extends CouchDBReceivedBatchObserver {
    /** Attach observation after the native transfer has been created. */
    started(transfer: CouchDBTransfer): void;
    /** Settle participant work using the completed native transfer. */
    completed(transfer: CouchDBTransfer): Promise<void>;
    /** Release resources and observers associated with the session. */
    close(): void | Promise<void>;
}

/** Admission, options, and per-transfer policy bound to one owned connection. */
export interface CouchDBConnectionPolicy {
    /** Finish connection-level preparation before starting an ordinary transfer. */
    prepareForReplication(): Promise<void>;
    readonly pushOptions?: PouchDB.Replication.ReplicateOptions;
    /** Admit the requested transfer and create its participant session. */
    prepareTransfer(context: CouchDBTransferPreparation): Promise<CouchDBTransferSession>;
}

/** Optional host policy for opening and using CouchDB connections. */
export interface CouchDBTransferParticipant {
    /** Admit the remote and optional cursor before Fetch reads from it. */
    prepareFetchConnection(
        connection: OwnedCouchDBConnection<EntryDoc>,
        settings: RemoteDBSettings,
        local?: PouchDB.Database<EntryDoc>,
        cursor?: { remoteId: string | undefined }
    ): Promise<void>;
    /** Check local collection ownership and remote binding before a Fast Fetch attempt. */
    assertFetchDatabase(local: PouchDB.Database<EntryDoc>, remoteId: string | undefined): Promise<void>;
    /**
     * Validate the remote and provide a policy bound to this connection.
     * @param connection - The opened connection, irrespective of its caller's document type.
     * @param settings - The settings for the connection.
     * @param local - The local database used for admission, if available.
     * @param deviceId - The local enrolment identity.
     * @returns The policy for the admitted connection.
     */
    prepareConnection(
        connection: OwnedCouchDBConnection<object>,
        settings: RemoteDBSettings,
        local: PouchDB.Database<EntryDoc> | undefined,
        deviceId: string
    ): Promise<CouchDBConnectionPolicy>;
    /** Reject direct Chunk sends if the host policy requires ordinary replication. */
    assertCanSendChunks(local?: PouchDB.Database, remote?: PouchDB.Database): Promise<void>;
}

/** An owned CouchDB connection carrying the transfer policy selected at admission. */
export type CouchDBConnection<T extends object> = OwnedCouchDBConnection<T> & {
    readonly transferPolicy: CouchDBConnectionPolicy;
};

/** Default transfer session without observers or resources to release. */
export const NOOP_COUCHDB_TRANSFER_SESSION: CouchDBTransferSession = {
    started: () => {},
    observeReceivedBatch: async () => undefined,
    completed: async () => {},
    close: () => {},
};

/** Default connection policy that admits transfers without extra preparation. */
export const NOOP_COUCHDB_CONNECTION_POLICY: CouchDBConnectionPolicy = {
    prepareForReplication: async () => {},
    prepareTransfer: async () => NOOP_COUCHDB_TRANSFER_SESSION,
};

/** Default participant for hosts without additional CouchDB transfer policy. */
export const NOOP_COUCHDB_TRANSFER_PARTICIPANT: CouchDBTransferParticipant = {
    prepareConnection: async () => NOOP_COUCHDB_CONNECTION_POLICY,
    prepareFetchConnection: async () => {},
    assertFetchDatabase: async () => {},
    assertCanSendChunks: async () => {},
};
