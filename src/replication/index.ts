export {
    CAPABILITY_NOT_APPLICABLE,
    CAPABILITY_NOT_IMPLEMENTED,
    CENTRAL_REMOTE_REPLICATION_READINESS,
    NO_INTERACTION,
    PEER_REPLICATION_READINESS,
    PROVIDER_OWNED_CENTRAL_REMOTE_REPLICATION_READINESS,
    REPLICATION_CANCELLED,
    REPLICATION_COMPLETED,
    REPLICATION_PROGRESS_PRESENTATIONS,
    USER_INITIATED_REPLICATION_AUTHORITY,
    defineReplicatorProviderDefinitions,
    isActiveReplicatorContextBoundToSetting,
    isReplicationCompleted,
    observedOfflineReplicationFailure,
    outcomeFromContinuousOpenReplication,
    outcomeFromFiniteOpenReplication,
    replicationBlocked,
    replicationFailed,
    supportedOpenReplicationContinuous,
    supportedOpenReplicationOneShot,
    supportedOpenReplicationUnattended,
    supportedStopActiveTransfer,
    supportedCapability,
} from "./ReplicatorProvider.ts";
export { EVENT_REPLICATION_ABORT_REQUESTED } from "@lib/events/coreEvents.ts";
export { getReplicationNetworkFailure } from "./remoteTransportFailure.ts";
export type { ReplicatorInstance } from "./ReplicatorInstance.ts";
export { ContentReadError } from "./contentRead.ts";
export type { ContentReadFailure, ContentReadResource } from "./contentRead.ts";
export {
    FILE_REFLECTION_COMPLETED,
    FILE_REFLECTION_POLICY,
    FILE_REFLECTION_CANCELLED,
    isReflectionCompleted,
    isReflectionCancelled,
} from "@lib/interfaces/FileHandler.ts";
export type {
    FileReflectionResult,
    ReflectionTarget,
    ReflectionOperationContext,
} from "@lib/interfaces/FileHandler.ts";
export {
    isUnencryptedContentRejectedError,
    UnencryptedContentRejectedError,
} from "./UnencryptedContentRejectedError.ts";
export type { UnencryptedContentKind } from "./UnencryptedContentRejectedError.ts";
export { UnsupportedEncryptedDocumentFormatError } from "./UnsupportedEncryptedDocumentFormatError.ts";
export type {
    ActiveReplicatorContext,
    CapabilitySupport,
    ContinuousReplicationNetworkFailure,
    ReplicationPreparationResult,
    ContinuousReplicationRequest,
    ContinuousReplicationStartResult,
    ContinuousReplicationTrigger,
    ContinuousRunner,
    InteractionAuthority,
    InteractionPermissions,
    NotApplicableCapability,
    NotImplementedCapability,
    NoInteraction,
    PermittedInteractionPermissions,
    ReplicationBlockReason,
    ReplicationAttemptFailure,
    ReplicationCancelled,
    ReplicationCompleted,
    ReplicationFailed,
    ReplicationInteraction,
    ReplicationOutcome,
    ReplicationProgressPresentation,
    ReplicationReadinessRequirements,
    ReplicationPartial,
    ReplicationFailureRequest,
    ReplicatorConfigurationIdentity,
    ReplicatorProviderDefinition,
    ReplicatorProviderDefinitionMap,
    StopActiveTransferRunner,
    SupportedCapability,
    UnattendedOneShotRequest,
    UnattendedReplicationTrigger,
    UnattendedOneShotRunner,
    UserInitiatedOneShotRequest,
    UserInitiatedReplicationAuthority,
    UserInitiatedOneShotRunner,
} from "./ReplicatorProvider.ts";
export { CAPABILITY_SUPPORT_KINDS, CAPABILITY_UNAVAILABLE_REASONS } from "./ProviderCapability.ts";
export { NO_REMOTE_RESOURCE_CAPABILITIES, REMOTE_RESOURCE_KINDS } from "./RemoteResource.ts";
export type {
    DeviceSyncSummaryResource,
    InitialFetchFastForwardResource,
    InitialFetchFastForwardResourceFactory,
    ConnectionProbeFactory,
    JoinedDevicesResource,
    JoinedDevicesResourceFactory,
    PreferredTweakProbe,
    PreferredTweakProbeFactory,
    RemoteConnectionProbe,
    RemoteConnectionProbeOptions,
    RemoteConnectionProbeResult,
    RemoteResourceCapabilities,
    RemoteResourceFactoryMap,
    RemoteResourceKind,
    RemoteResourceMap,
    SecuritySeedResource,
    SecuritySeedResourceFactory,
    SynchronisationInformationResource,
    SynchronisationInformationResourceFactory,
} from "./RemoteResource.ts";
export type { InitialFetchFastForward } from "./couchdb/fastForward.ts";
export {
    CENTRAL_REMOTE_ADMINISTRATION_ACTIONS,
    CENTRAL_REMOTE_ADMINISTRATION_FAILURE_REASONS,
    CENTRAL_REMOTE_ADMINISTRATION_OBSERVATION_KINDS,
    CENTRAL_REMOTE_ADMINISTRATION_RESULT_STATUSES,
    applyCentralRemoteAdministrationMutation,
    isCentralRemoteAdministrationVerified,
    milestoneSatisfiesCentralRemoteAdministration,
    centralRemoteAdministrationVerificationFailed,
    centralRemoteAdministrationVerified,
} from "./CentralRemoteAdministration.ts";
export type {
    MilestoneCentralRemoteAdministrationObservation,
    CentralRemoteAdministrationAction,
    CentralRemoteAdministrationFailureReason,
    CentralRemoteAdministrationObservation,
    CentralRemoteAdministrationRequest,
    CentralRemoteAdministrationReplicator,
    CentralRemoteAdministrationResult,
    CentralRemoteAdministrationRunner,
    CentralRemoteAdministrationVerificationFailed,
    CentralRemoteAdministrationVerified,
} from "./CentralRemoteAdministration.ts";
export { CENTRAL_COMPATIBILITY_REJECTION_REASONS } from "./CentralCompatibility.ts";
export type { CentralCompatibilityRecoveryHint, CentralCompatibilityRejectionReason } from "./CentralCompatibility.ts";
export {
    assessRemoteFeatureDocument,
    describeRemoteFeatureRejection,
    COUCHDB_GC_GENERATION_LOCKS_FEATURE,
    ENCRYPTED_INTERNAL_METADATA_FEATURE,
    NFC_PATH_IDENTITY_FEATURE,
    REMOTE_FEATURE_GENERATION,
    usesEncryptedInternalMetadata,
} from "../pouchdb/remoteFeatureCompatibility.ts";
export type { RemoteFeatureAssessment } from "../pouchdb/remoteFeatureCompatibility.ts";

export type { JoinedDevice, JoinedDevicesSnapshot, ForgetJoinedDeviceResult } from "./joinedDevices.ts";

export type {
    ReplicationStatics,
    CouchDBReplicationPhase,
    CouchDBReplicationProgress,
    ReplicationCheckpointProgress,
} from "../common/models/shared.definition.ts";

export { inspectDatabasePathIdentity } from "../pouchdb/pathIdentityCompatibility.ts";
export type { PathIdentityInspection } from "../pouchdb/pathIdentityCompatibility.ts";
export { createReplicationResultQueueStore } from "./replicationResultQueueStore.ts";
export type {
    ReplicationResultQueueBacking,
    ReplicationResultQueueDelta,
    ReplicationResultQueueRow,
    ReplicationResultQueueStore,
    ReplicationResultQueueWrite,
} from "./replicationResultQueueStore.ts";

// Load CouchDB's summary codec when an exchange starts. Other providers and host lifecycle
// consumers can use the replication contracts before the host environment is initialised.
type DeviceSyncSummaryProtocol = typeof import("./couchdb/GC/deviceSyncSummary.ts");
export const publishDeviceSyncSummary: DeviceSyncSummaryProtocol["publishDeviceSyncSummary"] = async (...args) => {
    const protocol = await import("./couchdb/GC/deviceSyncSummary.ts");
    return protocol.publishDeviceSyncSummary(...args);
};
export const publishAppliedDeviceSyncSummary: DeviceSyncSummaryProtocol["publishAppliedDeviceSyncSummary"] = async (
    ...args
) => {
    const protocol = await import("./couchdb/GC/deviceSyncSummary.ts");
    return protocol.publishAppliedDeviceSyncSummary(...args);
};
export const publishDeviceSyncSummaryForReadmission: DeviceSyncSummaryProtocol["publishDeviceSyncSummaryForReadmission"] =
    async (...args) => {
        const protocol = await import("./couchdb/GC/deviceSyncSummary.ts");
        return protocol.publishDeviceSyncSummaryForReadmission(...args);
    };
export const readDeviceSyncSummaries: DeviceSyncSummaryProtocol["readDeviceSyncSummaries"] = async (...args) => {
    const protocol = await import("./couchdb/GC/deviceSyncSummary.ts");
    return protocol.readDeviceSyncSummaries(...args);
};
export type {
    DeviceSyncSummaryEvidence,
    DeviceSyncSummaryFingerprint,
    DeviceSyncSummaryParticipant,
    DeviceSyncSummaryReadmissionEvidence,
    DeviceSyncSummarySession,
    DeviceSyncSummaryStore,
} from "./couchdb/GC/deviceSyncSummary.ts";

type DeviceAgreementReportProtocol = typeof import("./couchdb/GC/deviceAgreementReport.ts");
export const publishDeviceAgreementReport: DeviceAgreementReportProtocol["publishDeviceAgreementReport"] = async (
    ...args
) => {
    const protocol = await import("./couchdb/GC/deviceAgreementReport.ts");
    return protocol.publishDeviceAgreementReport(...args);
};
export const readDeviceAgreementReports: DeviceAgreementReportProtocol["readDeviceAgreementReports"] = async (
    ...args
) => {
    const protocol = await import("./couchdb/GC/deviceAgreementReport.ts");
    return protocol.readDeviceAgreementReports(...args);
};
export type {
    DeviceAgreementFile,
    DeviceAgreementMember,
    DeviceAgreementReport,
    DeviceAgreementReportParticipant,
} from "./couchdb/GC/deviceAgreementReport.ts";

export {
    DEVICE_AGREEMENT_CONTROL_ID,
    isDeviceAgreementControlDocument,
    type DeviceAgreementAuthority,
} from "./couchdb/GC/deviceAgreementAuthority.ts";
export type { CouchDBGcFreshFetchScope, CouchDBGcFreshFetchState } from "./couchdb/GC/freshFetch.ts";
export { CouchDBGCTransferBlockedError } from "./couchdb/GC/transferAdmission.ts";
export type { GcGenerationControl } from "./couchdb/GC/generation.ts";
export type {
    CouchDBGcCancelRequest,
    CouchDBGcChunkRestoreRequest,
    CouchDBGcCollectionRequest,
    CouchDBGcEnrolmentRequest,
    CouchDBGcEnrolmentResult,
    CouchDBGCDeviceManagement,
    CouchDBGCDeviceSyncSummaryManagement,
    CouchDBGCFreshFetchManagement,
    CouchDBGCCollectionManagement,
    CouchDBGCProviderCapabilities,
    CouchDBGcManagement,
    CouchDBGcMembershipSnapshot,
    CouchDBGcRejoinDeviceRequest,
    CouchDBGcReleaseRequest,
    CouchDBGcRemoveDeviceRequest,
    CouchDBGcResumeRequest,
} from "./couchdb/GC/management.ts";
export { GC_COLLECTION_BATCH_SIZE, GC_MAX_COLLECTION_CANDIDATES } from "./GC/collectionLimits.ts";
export type { GcCancellationOutcome, GcCollectionOutcome, GcCollectionPlan } from "./couchdb/GC/collector.ts";
export type { GcRecoverySettlement } from "./couchdb/GC/recoveryRelease.ts";
