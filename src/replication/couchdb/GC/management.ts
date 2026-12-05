import type { GcLocalBinding } from "../../GC/localBinding.ts";
import { GC_RUN_DOCUMENT_BYTES } from "../../GC/collectionLimits.ts";
import type PouchDB from "pouchdb-core";
import { EntryTypes, type DatabaseEntry, type DocumentID, type EntryDoc } from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { declareRemoteFeatures } from "@lib/pouchdb/negotiation.ts";
import { COUCHDB_GC_GENERATION_LOCKS_FEATURE } from "@lib/pouchdb/remoteFeatureCompatibility.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    decodeAgreementMembers,
    type DeviceAgreementAuthority,
    type DeviceAgreementMember,
} from "./deviceAgreementAuthority.ts";
import { removeGcDevice, rejoinGcDevice, type GcMembershipIO } from "./membership.ts";
import { readDeviceSyncSummaries, type DeviceSyncSummaryStore } from "./deviceSyncSummary.ts";
import { enrolGcGenerationZero, type GcInitialEnrolmentResult } from "./initialEnrolment.ts";
import { cancelGcBatch, collectGcBatch, readGcCollectionPlan, resumeGcBatch, type GcCollectorIO } from "./collector.ts";
import { createGcCollectorRecoveryStore } from "./collectorRecovery.ts";
import {
    matchesGcRecoveryOwner,
    readPublishedGcRecovery,
    readRetiredGcRecovery,
    stageGcRecoveryCompletion,
    type GcRecoveryIO,
} from "./recoveryCompletion.ts";
import { publishGcRepairRequest, serviceGcRepairRequests } from "./repairRequests.ts";
import { settleRetiredGcMetadataReferences } from "./liveMetadataReferences.ts";
import { isGcRecoveryReleased, pruneGcReleasedLocalRecovery, releaseGcRecovery } from "./recoveryRelease.ts";
import { closeLosingChunkRevisions } from "./chunkConflicts.ts";
import { reconcileGcChunks } from "./chunkRepair.ts";
import { isGcChunkId, type GcDeletion, type GcGenerationControl } from "./generation.ts";
import type { createVaultRemoteLocalDocuments } from "../remoteLocalDocument.ts";
import type {
    CouchDBGcCollectionRequest,
    CouchDBGcChunkRestoreRequest,
    CouchDBGcResumeRequest,
    CouchDBGcCancelRequest,
    CouchDBGcReleaseRequest,
    CouchDBGcRemoveDeviceRequest,
    CouchDBGcRejoinDeviceRequest,
} from "../../GC/management.types.ts";

export type {
    CouchDBGcCollectionRequest,
    CouchDBGcChunkRestoreRequest,
    CouchDBGcResumeRequest,
    CouchDBGcCancelRequest,
    CouchDBGcReleaseRequest,
    CouchDBGcEnrolmentRequest,
    CouchDBGcEnrolmentResult,
    CouchDBGcMembershipSnapshot,
    CouchDBGcRemoveDeviceRequest,
    CouchDBGcRejoinDeviceRequest,
    CouchDBGcManagement,
    CouchDBGCCollectionManagement,
    CouchDBGCDeviceManagement,
    CouchDBGCFreshFetchManagement,
    CouchDBGCDeviceSyncSummaryManagement,
    CouchDBGCProviderCapabilities,
} from "../../GC/management.types.ts";

type GcDatabase = PouchDB.Database<DatabaseEntry>;
type GcRemote = PouchDB.Database<EntryDoc>;

export type CouchDBGcContext = {
    binding: GcLocalBinding;
    remote: GcRemote;
    local: GcRemote;
    documents: ReturnType<typeof createVaultRemoteLocalDocuments>;
    summaries: DeviceSyncSummaryStore;
    readAuthority(): Promise<DeviceAgreementAuthority>;
    verifyChunk(id: DocumentID, data: string): Promise<boolean>;
    checkActive(): void;
};

export type CouchDBGcMembershipContext = CouchDBGcContext &
    Pick<GcMembershipIO, "readAppliedPosition" | "ensureOwnMilestoneRecord">;

export async function writeCouchDBGcControl(
    context: CouchDBGcContext,
    expectedRevision: string | null,
    members: readonly DeviceAgreementMember[],
    gc: GcGenerationControl,
    excluded?: readonly DeviceAgreementMember[]
): Promise<string> {
    const { remote, binding, readAuthority, checkActive } = context;
    const current = await readAuthority();
    if (current.revision !== expectedRevision) {
        throw new Error("The CouchDB garbage collection control changed before the write.");
    }
    checkActive();
    const persistedExclusions = excluded ?? current.excluded;
    decodeAgreementMembers(members);
    const id = DEVICE_AGREEMENT_CONTROL_ID as DocumentID;
    const write = await (remote as GcDatabase).put({
        _id: id,
        ...(expectedRevision === null ? {} : { _rev: expectedRevision }),
        ...(persistedExclusions === undefined ? { version: 1 } : { version: 2, excluded: persistedExclusions }),
        remoteId: binding.remoteId,
        members,
        gc,
    });
    if (!write.ok || write.id !== id || !parseRevisionIdentifier(write.rev)) {
        throw new Error("Could not verify the CouchDB garbage collection control write.");
    }
    return write.rev;
}

function membershipIO(context: CouchDBGcMembershipContext): GcMembershipIO {
    const { binding, summaries } = context;
    return {
        ...context,
        readHead: async (deviceId) => {
            const [head] = await readDeviceSyncSummaries({
                remoteId: binding.remoteId,
                deviceId,
                deviceIds: [deviceId],
                store: summaries,
            });
            return head;
        },
        compareAndSwap: (revision, members, excluded, gc) =>
            writeCouchDBGcControl(context, revision, members, gc, excluded),
    };
}

export function removeCouchDBGcDevice(context: CouchDBGcMembershipContext, request: CouchDBGcRemoveDeviceRequest) {
    return removeGcDevice(membershipIO(context), request);
}

export function rejoinCouchDBGcDevice(context: CouchDBGcMembershipContext, request: CouchDBGcRejoinDeviceRequest) {
    return rejoinGcDevice(membershipIO(context), request);
}

function createGcRecoveryIO(context: CouchDBGcContext) {
    const { binding, remote, local, documents, summaries, readAuthority, verifyChunk, checkActive } = context;
    const { remoteId, deviceId } = binding;
    const compareAndSwapControl: GcCollectorIO["compareAndSwapControl"] = (expectedRevision, members, gc) =>
        writeCouchDBGcControl(context, expectedRevision, members, gc);
    return {
        binding,
        documents,
        readAuthority,
        readHeads: ({ deviceIds }: DeviceAgreementAuthority) =>
            readDeviceSyncSummaries({ remoteId, deviceId, deviceIds, store: summaries }),
        compareAndSwapControl,
        verifyLive: (deletions: readonly GcDeletion[]) =>
            reconcileGcChunks(
                remote,
                new Map(deletions.map(({ id, rev }) => [id, rev])),
                deletions.map(({ id }) => id),
                { readLocalChunk: async () => undefined, verifyChunk, checkActive }
            ),
        restoreRepairRequest: (request: CouchDBGcChunkRestoreRequest) => restoreGcRepairRequest(context, request, true),
        recovery: createGcCollectorRecoveryStore(local, binding, verifyChunk),
        verifyRetiredLiveMetadataReferences: (completion, deletions) =>
            settleRetiredGcMetadataReferences(
                remote,
                deletions,
                verifyChunk,
                (deletion) =>
                    restoreGcRepairRequest(
                        context,
                        {
                            ...deletion,
                            runId: completion.runId,
                            generation: completion.generation,
                        },
                        true
                    ),
                checkActive
            ),
        checkActive,
    } satisfies GcRecoveryIO;
}

async function discardCancelledStaging(io: GcRecoveryIO, authority: DeviceAgreementAuthority): Promise<void> {
    if (authority.gc?.state !== "open") {
        return;
    }
    const staged = await io.recovery.read();
    if (!staged || staged.resultDigest || staged.generation > authority.gc.completedGeneration + 1) {
        return;
    }
    // Each run binds its retained copy before reopening after deletion, including an empty result.
    const plan = await readGcCollectionPlan(io.documents.read, io.binding.remoteId, staged.runId);
    if (staged.generation !== plan.precedingGeneration + 1 || !matchesGcRecoveryOwner(plan.owner, io.binding)) {
        throw new Error("The cancelled CouchDB garbage collection staging could not be verified.");
    }
    if ((await io.readAuthority()).revision === authority.revision) {
        io.checkActive?.();
        await io.recovery.releaseUnbound(staged);
    }
}

function createGcCollectorIO(
    context: CouchDBGcContext,
    runId: string,
    recheckCandidates: CouchDBGcCollectionRequest["recheckCandidates"]
): GcCollectorIO {
    const { binding, documents, remote, readAuthority, verifyChunk, checkActive } = context;
    const recoveryIO = createGcRecoveryIO(context);
    const checkDeletionAuthority = async (controlRevision: string) => {
        checkActive();
        const { revision, gc, members } = await readAuthority();
        if (
            revision !== controlRevision ||
            (gc?.state !== "deleting" && gc?.state !== "reconciling") ||
            gc.runId !== runId ||
            gc.owner !== binding.deviceId ||
            !members?.some((member) => matchesGcRecoveryOwner(member, binding))
        ) {
            throw new Error("The CouchDB garbage collection run changed before its Chunk deletion.");
        }
        checkActive();
    };
    return {
        readAuthority,
        readHeads: recoveryIO.readHeads,
        checkPreviousRun: async (authority) => {
            await pruneGcReleasedLocalRecovery(recoveryIO, authority);
            await discardCancelledStaging(recoveryIO, authority);
            return await isGcRecoveryReleased(recoveryIO, authority);
        },
        compareAndSwapControl: recoveryIO.compareAndSwapControl,
        readDocument: documents.read,
        writeDocument: async (doc) => {
            const prepared = await documents.prepare({ ...doc, _id: doc._id as DocumentID });
            if (prepared.bytes > GC_RUN_DOCUMENT_BYTES) {
                throw new Error("The CouchDB garbage collection run document is too large.");
            }
            checkActive();
            const write = await prepared.write();
            if (!write.ok || write.id !== doc._id || !write.rev) {
                throw new Error("Could not verify the CouchDB garbage collection document write.");
            }
        },
        stageCompletion: async (plan, control) => {
            if (!control.result) {
                throw new Error("The CouchDB garbage collection result is unavailable for publication.");
            }
            const retained = await recoveryIO.recovery.read();
            if (retained || control.result.deletionCount > 0) {
                checkActive();
                await recoveryIO.recovery.bindResult(plan.runId, control.completedGeneration, control.result.digest);
            }
            await stageGcRecoveryCompletion(documents, plan, control, checkActive);
        },
        recheckCandidates: (plan) => recheckCandidates(structuredClone(plan)),
        readChunkRows: async (ids) => {
            const { rows } = await remote.allDocs({ keys: [...ids], include_docs: true, conflicts: true });
            return rows;
        },
        retainChunks: async (plan, chunks) => {
            const { gc, revision } = await readAuthority();
            if (gc?.state !== "preparing" || gc.runId !== runId || gc.owner !== binding.deviceId) {
                throw new Error("The CouchDB garbage collection run changed before retaining its Chunk bodies.");
            }
            checkActive();
            const retained = await recoveryIO.recovery.retain(plan, chunks);
            const current = await readAuthority();
            if (current.revision !== revision) {
                await discardCancelledStaging(recoveryIO, current);
                throw new Error("The CouchDB garbage collection run changed while retaining its Chunk bodies.");
            }
            return retained;
        },
        readRetainedChunks: (plan, sources) => recoveryIO.recovery.readRetainedChunks(plan, sources),
        verifyChunk: (id, data) => verifyChunk(id as DocumentID, data),
        readTombstone: async (id, rev) => {
            checkActive();
            try {
                return await remote.get(id, { rev, revs: true });
            } catch (error) {
                if (!isErrorOfMissingDoc(error)) {
                    throw error;
                }
                return undefined;
            }
        },
        readDeletedLeafRevisions: async (id, deletedWinner) => {
            checkActive();
            const { results } = await remote.changes({ doc_ids: [id], limit: 1, style: "all_docs" });
            checkActive();
            const [row] = results;
            if (results.length !== 1 || row.id !== id || row.deleted !== true || !Array.isArray(row.changes)) {
                throw new Error("The CouchDB garbage collection deleted Chunk leaves could not be verified.");
            }
            const revisions = row.changes.map((change) => change?.rev);
            if (
                revisions.some((rev) => !parseRevisionIdentifier(rev)) ||
                new Set(revisions).size !== revisions.length ||
                !revisions.includes(deletedWinner)
            ) {
                throw new Error("The CouchDB garbage collection deleted Chunk revisions could not be verified.");
            }
            return revisions;
        },
        closeLosingChunks: async (losing, controlRevision) => {
            await checkDeletionAuthority(controlRevision);
            await closeLosingChunkRevisions(remote, losing, checkActive);
        },
        deleteChunks: async (sources, controlRevision) => {
            await checkDeletionAuthority(controlRevision);
            return (remote as GcDatabase).bulkDocs(
                sources.map(({ id, rev, marker }) => ({
                    _id: id as DocumentID,
                    _rev: rev,
                    _deleted: true,
                    type: EntryTypes.CHUNK,
                    data: marker,
                })),
                { new_edits: true }
            );
        },
        checkActive,
    };
}

function gcRunIdentity({ remoteId, deviceId, databaseId }: GcLocalBinding, runId: string) {
    return { remoteId, owner: { deviceId, databaseId }, runId };
}

export function enrolCouchDBGc(context: CouchDBGcContext): Promise<GcInitialEnrolmentResult> {
    const { binding, remote, summaries, readAuthority, checkActive } = context;
    const controlDb = remote as GcDatabase;
    return enrolGcGenerationZero({
        binding,
        readAuthority,
        readHeads: ({ deviceIds }) =>
            readDeviceSyncSummaries({
                remoteId: binding.remoteId,
                deviceId: binding.deviceId,
                deviceIds,
                store: summaries,
            }),
        declareGcCapability: () => declareRemoteFeatures(controlDb, [COUCHDB_GC_GENERATION_LOCKS_FEATURE]),
        compareAndSwapControl: async (expectedRevision, members, gc) => {
            const current = await readAuthority();
            const expectedDeviceIds = members.map(({ deviceId }) => deviceId).sort();
            const currentDeviceIds = [...current.deviceIds].sort();
            if (
                current.revision !== expectedRevision ||
                JSON.stringify(currentDeviceIds) !== JSON.stringify(expectedDeviceIds) ||
                (expectedRevision !== null && JSON.stringify(current.members) !== JSON.stringify(members))
            ) {
                return undefined;
            }
            checkActive();
            const id = DEVICE_AGREEMENT_CONTROL_ID as DocumentID;
            const writeDocument = {
                _id: id,
                ...(expectedRevision === null ? {} : { _rev: expectedRevision }),
                version: 1,
                remoteId: binding.remoteId,
                members,
                gc,
            };
            try {
                const write = await controlDb.put(writeDocument);
                if (!write.ok || write.id !== id || !parseRevisionIdentifier(write.rev)) {
                    throw new Error("Could not verify the CouchDB garbage collection initial control write.");
                }
                return write.rev;
            } catch (error) {
                if (
                    typeof error === "object" &&
                    error !== null &&
                    "status" in error &&
                    (error as { status?: unknown }).status === 409
                ) {
                    return undefined;
                }
                throw error;
            }
        },
        checkActive,
    });
}

export function collectCouchDBGcBatch(context: CouchDBGcContext, request: CouchDBGcCollectionRequest) {
    const { runId, started, candidates, recheckCandidates } = request;
    return collectGcBatch(
        { ...gcRunIdentity(context.binding, runId), started, candidates },
        createGcCollectorIO(context, runId, recheckCandidates)
    );
}

export function resumeCouchDBGcBatch(context: CouchDBGcContext, request: CouchDBGcResumeRequest) {
    return resumeGcBatch(
        gcRunIdentity(context.binding, request.runId),
        createGcCollectorIO(context, request.runId, request.recheckCandidates)
    );
}

export function cancelCouchDBGcBatch(context: CouchDBGcContext, request: CouchDBGcCancelRequest) {
    return cancelGcBatch(
        gcRunIdentity(context.binding, request.runId),
        createGcCollectorIO(context, request.runId, async () => new Set())
    );
}

export function requestCouchDBGcChunkRepair(context: CouchDBGcContext, deletion: GcDeletion) {
    return publishGcRepairRequest(createGcRecoveryIO(context), deletion);
}

export async function serviceCouchDBGcRepairs(context: CouchDBGcContext) {
    const io = createGcRecoveryIO(context);
    const authority = await io.readAuthority();
    await pruneGcReleasedLocalRecovery(io, authority);
    await discardCancelledStaging(io, authority);
    return serviceGcRepairRequests(io, (request) => restoreGcRepairRequest(context, request, true), authority);
}

export function releaseCouchDBGcRecovery(context: CouchDBGcContext, request: CouchDBGcReleaseRequest) {
    return releaseGcRecovery(createGcRecoveryIO(context), request.settlement);
}

/** Repair one requested deletion from a verified copy on the original collector. */
export async function restoreCouchDBGcChunk(
    context: CouchDBGcContext,
    request: CouchDBGcChunkRestoreRequest
): Promise<void> {
    return restoreGcRepairRequest(context, request, false);
}

async function restoreGcRepairRequest(
    context: CouchDBGcContext,
    request: CouchDBGcChunkRestoreRequest,
    allowRetired: boolean
): Promise<void> {
    const { binding, remote, readAuthority, verifyChunk, checkActive } = context;
    const { id, rev, runId, generation } = request;
    if (!isGcChunkId(id) || !parseRevisionIdentifier(rev)) {
        throw new Error("The requested CouchDB garbage collection deletion is invalid.");
    }
    checkActive();
    const authority = await readAuthority();
    const control = authority.gc;
    if (
        control?.state !== "open" ||
        control.completedGeneration !== generation ||
        (!control.result && !allowRetired) ||
        !authority.members?.some((member) => matchesGcRecoveryOwner(member, binding))
    ) {
        throw new Error("The requested CouchDB garbage collection result is unavailable.");
    }
    const io = createGcRecoveryIO(context);
    const { completion, plan, deletions } = control.result
        ? await readPublishedGcRecovery(io, control)
        : await readRetiredGcRecovery(io, binding.remoteId, generation);
    if (!deletions.some((deletion) => deletion.id === id && deletion.rev === rev)) {
        throw new Error("The requested Chunk deletion does not belong to the retained result.");
    }
    const retained = await io.recovery.read();
    const planned = plan.candidates.find((candidate) => candidate.id === id);
    const chunkId = id as DocumentID;
    if (
        completion.runId !== runId ||
        !matchesGcRecoveryOwner(completion.owner, binding) ||
        !retained ||
        retained.runId !== runId ||
        retained.generation !== generation ||
        retained.resultDigest !== completion.resultDigest ||
        !planned
    ) {
        throw new Error("The requested Chunk body is unavailable from the collector.");
    }
    const retainedBody = (await io.recovery.readRetainedChunks(plan, [planned])).get(id);
    if (retainedBody === undefined) {
        throw new Error("The requested Chunk body is unavailable from the collector.");
    }
    if ((await readAuthority()).revision !== authority.revision) {
        throw new Error("The CouchDB garbage collection control changed before Chunk restoration.");
    }
    await reconcileGcChunks(remote, new Map([[id, rev]]), [id], {
        readLocalChunk: () =>
            Promise.resolve({
                _id: id as DocumentID,
                type: EntryTypes.CHUNK,
                data: retainedBody,
            }),
        verifyChunk: (candidate, data) =>
            candidate === chunkId && data === retainedBody ? verifyChunk(candidate, data) : Promise.resolve(false),
        checkActive,
    });
}
