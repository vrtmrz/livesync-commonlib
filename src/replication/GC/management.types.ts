import type { RemoteDBSettings } from "@lib/common/types.ts";
import type { GcCollectionOutcome, GcCollectionPlan, GcCancellationOutcome } from "./collection.types.ts";
import type { GcDeletion } from "./generation.types.ts";
import type { GcLocalBinding } from "./localBinding.ts";
import type { DeviceAgreementAuthority } from "./membership.types.ts";
import type {
    DeviceSyncSummarySession,
    DeviceSyncSummaryParticipant,
    DeviceSyncSummaryFingerprint,
} from "./deviceSummary.types.ts";

export type GcMembershipSnapshot = {
    binding: GcLocalBinding;
    authority: DeviceAgreementAuthority;
    lastAppliedGC: number | null;
};

export type GcMembershipRequest = GcLocalBinding & {
    completedGeneration: number;
    expectedRevision: string;
    signal?: AbortSignal;
};

export type GcReadmissionRequest = GcMembershipRequest & {
    publishForReadmission(
        applied: GcLocalBinding & { lastAppliedGC: number },
        previous?: DeviceSyncSummaryFingerprint,
        check?: () => void
    ): Promise<DeviceSyncSummaryFingerprint | undefined>;
};

export type CouchDBGcFreshFetchScope = {
    binding: GcLocalBinding;
    completedGeneration: number;
};
export type CouchDBGcFreshFetchState = CouchDBGcFreshFetchScope & {
    membership: "active" | "excluded" | "new" | "unverified";
};

export type GcInitialEnrolmentResult =
    | { kind: "enrolled"; revision: string }
    | { kind: "already-enrolled"; revision: string };

export type GcRecoverySettlement = (evidence: {
    authority: DeviceAgreementAuthority;
    plan: GcCollectionPlan;
    deletions: readonly GcDeletion[];
    heads: readonly DeviceSyncSummaryParticipant[];
}) => Promise<boolean>;

export interface CouchDBGcCollectionRequest {
    readonly runId: string;
    readonly started: number;
    readonly candidates: readonly GcDeletion[];
    /** Recheck the confirmed plan's candidates against current protection and coverage under the collection lock. */
    recheckCandidates(plan: GcCollectionPlan): Promise<ReadonlySet<string>>;
    readonly signal?: AbortSignal;
}

export type CouchDBGcChunkRestoreRequest = GcDeletion & {
    readonly runId: string;
    readonly generation: number;
};

export type CouchDBGcResumeRequest = Pick<CouchDBGcCollectionRequest, "runId" | "recheckCandidates" | "signal">;
export type CouchDBGcCancelRequest = Pick<CouchDBGcCollectionRequest, "runId" | "signal">;
export type CouchDBGcReleaseRequest = { readonly settlement?: GcRecoverySettlement; readonly signal?: AbortSignal };
export type CouchDBGcEnrolmentRequest = { readonly signal?: AbortSignal };
export type CouchDBGcEnrolmentResult = GcInitialEnrolmentResult;
export type CouchDBGcMembershipSnapshot = GcMembershipSnapshot;
export type CouchDBGcRemoveDeviceRequest = GcMembershipRequest;
export type CouchDBGcRejoinDeviceRequest = GcReadmissionRequest;

/** Public CouchDB operations for enrolment, collection, Catch-up repairs, and release. */
export interface CouchDBGcManagement {
    enrolCouchDBGc(setting: RemoteDBSettings, request?: CouchDBGcEnrolmentRequest): Promise<CouchDBGcEnrolmentResult>;
    getCouchDBGcMembership(setting: RemoteDBSettings, signal?: AbortSignal): Promise<CouchDBGcMembershipSnapshot>;
    getCouchDBGcFreshFetchState(setting: RemoteDBSettings): Promise<CouchDBGcFreshFetchState | undefined>;
    reserveCouchDBGcFreshPull(scope: CouchDBGcFreshFetchScope): Promise<void>;
    pullCouchDBGcFreshFetch(setting: RemoteDBSettings, scope: CouchDBGcFreshFetchScope): Promise<boolean>;
    completeCouchDBGcFreshFetch(setting: RemoteDBSettings, scope: CouchDBGcFreshFetchScope): Promise<void>;
    removeCouchDBGcDevice(setting: RemoteDBSettings, request: CouchDBGcRemoveDeviceRequest): Promise<void>;
    rejoinCouchDBGcDevice(setting: RemoteDBSettings, request: CouchDBGcRejoinDeviceRequest): Promise<void>;
    collectCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCollectionRequest): Promise<GcCollectionOutcome>;
    resumeCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcResumeRequest): Promise<GcCollectionOutcome>;
    cancelCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCancelRequest): Promise<GcCancellationOutcome>;
    restoreCouchDBGcChunk(setting: RemoteDBSettings, request: CouchDBGcChunkRestoreRequest): Promise<void>;
    serviceCouchDBGcRepairs(setting: RemoteDBSettings, signal?: AbortSignal): Promise<void>;
    releaseCouchDBGcRecovery(setting: RemoteDBSettings, request?: CouchDBGcReleaseRequest): Promise<boolean>;
}

/** Operations used by the application GC dialogue and its collection lifecycle. */
export type CouchDBGCCollectionManagement = Pick<
    CouchDBGcManagement,
    | "enrolCouchDBGc"
    | "collectCouchDBGcBatch"
    | "resumeCouchDBGcBatch"
    | "cancelCouchDBGcBatch"
    | "releaseCouchDBGcRecovery"
>;

/** Device Review operations, independent of collection and Fetch support. */
export type CouchDBGCDeviceManagement = Pick<
    CouchDBGcManagement,
    "getCouchDBGcMembership" | "removeCouchDBGcDevice" | "rejoinCouchDBGcDevice"
>;

/** Fresh Fetch operations bound to the active CouchDB Replicator instance. */
export type CouchDBGCFreshFetchManagement = Pick<
    CouchDBGcManagement,
    | "getCouchDBGcFreshFetchState"
    | "reserveCouchDBGcFreshPull"
    | "pullCouchDBGcFreshFetch"
    | "completeCouchDBGcFreshFetch"
>;

/** Device Sync Summary session operations bound to the active CouchDB Replicator instance. */
export interface CouchDBGCDeviceSyncSummaryManagement {
    withDeviceSyncSummaryStore<T>(
        setting: RemoteDBSettings,
        use: (session: DeviceSyncSummarySession) => Promise<T>
    ): Promise<T>;
}

/** Optional GC capability facets declared by a provider instance. */
export interface CouchDBGCProviderCapabilities {
    readonly management?: CouchDBGCCollectionManagement;
    readonly deviceManagement?: CouchDBGCDeviceManagement;
    readonly deviceSyncSummary?: CouchDBGCDeviceSyncSummaryManagement;
    readonly freshFetch?: CouchDBGCFreshFetchManagement;
}
