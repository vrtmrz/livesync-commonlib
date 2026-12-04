import type { GcDeletion, GcGenerationControl, GcOpenGenerationControl } from "../../GC/generation.types.ts";
import type { DeviceSyncSummaryParticipant } from "../../GC/deviceSummary.types.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "../../GC/membership.types.ts";
import type { GcCollectionPlan, GcSourceChunk } from "../../GC/collection.types.ts";

type GcStoredDocument = { _id: string; [field: string]: unknown };

/** CouchDB operations used to run and reconcile a single collection. */
export interface GcCollectorIO {
    readAuthority(): Promise<DeviceAgreementAuthority>;
    readHeads(authority: DeviceAgreementAuthority): Promise<readonly DeviceSyncSummaryParticipant[]>;
    checkPreviousRun(authority: DeviceAgreementAuthority): Promise<boolean>;
    compareAndSwapControl(
        expectedRevision: string,
        members: readonly DeviceAgreementMember[],
        gc: GcGenerationControl
    ): Promise<string>;
    readDocument(id: string): Promise<unknown>;
    writeDocument(doc: GcStoredDocument): Promise<void>;
    /**
     * Return only IDs whose mandatory reference evidence is complete and whose available evidence
     * establishes no protection. A possibly unpublished or late save still requires retained bytes.
     */
    recheckCandidates(plan: GcCollectionPlan): Promise<ReadonlySet<string>>;
    readChunkRows(ids: readonly string[]): Promise<readonly unknown[]>;
    /** Reserve capacity, persist independent exact source bytes, and return their verified readback by ID. */
    retainChunks(plan: GcCollectionPlan, chunks: readonly GcSourceChunk[]): Promise<ReadonlyMap<string, string>>;
    readRetainedChunks(plan: GcCollectionPlan, sources: readonly GcDeletion[]): Promise<ReadonlyMap<string, string>>;
    verifyChunk(id: string, data: string): Promise<boolean>;
    readTombstone(id: string, rev: string): Promise<unknown>;
    /** Read leaf revision IDs while the expected deleted revision still witnesses an all-deleted tree. */
    readDeletedLeafRevisions(id: string, deletedWinner: string): Promise<readonly string[]>;
    closeLosingChunks(losing: readonly GcDeletion[], controlRevision: string): Promise<void>;
    deleteChunks(sources: readonly GcDeletionIntentEntry[], controlRevision: string): Promise<readonly unknown[]>;
    stageCompletion?(plan: GcCollectionPlan, control: GcOpenGenerationControl): Promise<void>;
    checkActive?(): void;
}

export type GcDeletionIntentEntry = GcDeletion & {
    marker: string;
    bodyDigest: string;
    /** Exact losing leaves authorised for closure. Legacy intents did not record them. */
    losing?: readonly string[];
};
