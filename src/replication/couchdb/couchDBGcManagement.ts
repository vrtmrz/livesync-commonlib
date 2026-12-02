import type PouchDB from "pouchdb-core";
import {
    EntryTypes,
    type DatabaseEntry,
    type DocumentID,
    type EntryDoc,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { declareRemoteFeatures } from "@lib/pouchdb/negotiation.ts";
import { COUCHDB_GC_GENERATION_LOCKS_FEATURE } from "@lib/pouchdb/remoteFeatureCompatibility.ts";
import { DEVICE_AGREEMENT_CONTROL_ID, type DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { readDeviceSyncSummaries, type DeviceSyncSummaryStore } from "./deviceSyncSummary.ts";
import { enrolGcGenerationZero, type GcInitialEnrolmentResult } from "./gcInitialEnrolment.ts";
import {
    cancelGcBatch,
    collectGcBatch,
    readGcCollectionPlan,
    resumeGcBatch,
    type GcCollectorIO,
    type GcCollectionOutcome,
    type GcCollectionPlan,
} from "./gcCollector.ts";
import { createGcCollectorRecoveryStore } from "./gcCollectorRecovery.ts";
import {
    matchesGcRecoveryOwner,
    readPublishedGcRecovery,
    readRetiredGcRecovery,
    stageGcRecoveryCompletion,
    type GcRecoveryIO,
} from "./gcRecoveryCompletion.ts";
import { publishGcRepairRequest, serviceGcRepairRequests } from "./gcRepairRequests.ts";
import { settleRetiredGcMetadataReferences } from "./gcLiveMetadataReferences.ts";
import {
    isGcRecoveryReleased,
    pruneGcReleasedLocalRecovery,
    releaseGcRecovery,
    type GcRecoverySettlement,
} from "./gcRecoveryRelease.ts";
import { reconcileGcChunks } from "./gcChunkRepair.ts";
import { isGcChunkId, type GcDeletion } from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";
import type { createVaultRemoteLocalDocuments } from "./remoteLocalDocument.ts";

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

export interface CouchDBGcManagement {
    enrolCouchDBGc(setting: RemoteDBSettings, request?: CouchDBGcEnrolmentRequest): Promise<CouchDBGcEnrolmentResult>;
    collectCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCollectionRequest): Promise<GcCollectionOutcome>;
    resumeCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcResumeRequest): ReturnType<typeof resumeGcBatch>;
    cancelCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCancelRequest): ReturnType<typeof cancelGcBatch>;
    restoreCouchDBGcChunk(setting: RemoteDBSettings, request: CouchDBGcChunkRestoreRequest): Promise<void>;
    serviceCouchDBGcRepairs(setting: RemoteDBSettings, signal?: AbortSignal): ReturnType<typeof serviceGcRepairRequests>;
    releaseCouchDBGcRecovery(
        setting: RemoteDBSettings,
        request?: CouchDBGcReleaseRequest
    ): ReturnType<typeof releaseGcRecovery>;
}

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

function createGcRecoveryIO(context: CouchDBGcContext) {
    const { binding, remote, local, documents, summaries, readAuthority, verifyChunk, checkActive } = context;
    const { remoteId, deviceId } = binding;
    const controlDb = remote as GcDatabase;
    const compareAndSwapControl: GcCollectorIO["compareAndSwapControl"] = async (expectedRevision, members, gc) => {
        const current = await readAuthority();
        const id = DEVICE_AGREEMENT_CONTROL_ID as DocumentID;
        if (current.revision !== expectedRevision) {
            throw new Error("The CouchDB garbage collection control changed before the write.");
        }
        checkActive();
        const write = await controlDb.put({
            _id: id,
            _rev: expectedRevision,
            version: 1,
            remoteId,
            members,
            gc,
        });
        if (!write.ok || write.id !== id || !parseRevisionIdentifier(write.rev)) {
            throw new Error("Could not verify the CouchDB garbage collection control write.");
        }
        return write.rev;
    };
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
        deleteChunks: async (sources, controlRevision) => {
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
    const chunk = retained?.chunks.find((candidate) => candidate.id === id);
    const planned = plan.candidates.find((candidate) => candidate.id === id);
    const chunkId = id as DocumentID;
    if (
        completion.runId !== runId ||
        !matchesGcRecoveryOwner(completion.owner, binding) ||
        !retained ||
        retained.runId !== runId ||
        retained.generation !== generation ||
        retained.resultDigest !== completion.resultDigest ||
        !chunk ||
        planned?.rev !== chunk.rev ||
        !(await verifyChunk(chunkId, chunk.data))
    ) {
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
                data: chunk.data,
            }),
        verifyChunk: (candidate, data) =>
            candidate === chunkId && data === chunk.data ? verifyChunk(candidate, data) : Promise.resolve(false),
        checkActive,
    });
}
