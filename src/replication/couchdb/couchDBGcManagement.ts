import type PouchDB from "pouchdb-core";
import {
    EntryTypes,
    type DatabaseEntry,
    type DocumentID,
    type EntryDoc,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { DEVICE_AGREEMENT_CONTROL_ID, type DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { readDeviceSyncSummaries, type DeviceSyncSummaryStore } from "./deviceSyncSummary.ts";
import {
    collectGcBatch,
    readGcCollectionPlan,
    type GcCollectionOutcome,
    type GcCollectionPlan,
} from "./gcCollector.ts";
import { createGcCollectorRecoveryStore } from "./gcCollectorRecovery.ts";
import { reconcileGcChunks } from "./gcChunkRepair.ts";
import { isGcChunkId, readGcGenerationResult, type GcDeletion } from "./gcGeneration.ts";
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

export interface CouchDBGcManagement {
    collectCouchDBGcBatch(setting: RemoteDBSettings, request: CouchDBGcCollectionRequest): Promise<GcCollectionOutcome>;
    restoreCouchDBGcChunk(setting: RemoteDBSettings, request: CouchDBGcChunkRestoreRequest): Promise<void>;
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

export async function collectCouchDBGcBatch(
    { binding, remote, local, documents, summaries, readAuthority, verifyChunk, checkActive }: CouchDBGcContext,
    request: CouchDBGcCollectionRequest
): Promise<GcCollectionOutcome> {
    const { remoteId, deviceId, databaseId } = binding;
    const { runId, started, candidates } = request;
    const controlDb = remote as GcDatabase;
    const recovery = createGcCollectorRecoveryStore(local, binding, verifyChunk);
    return await collectGcBatch(
        {
            remoteId,
            owner: { deviceId, databaseId },
            runId,
            started,
            candidates,
        },
        {
            readAuthority,
            readHeads: ({ deviceIds }) =>
                readDeviceSyncSummaries({
                    remoteId,
                    deviceId,
                    deviceIds,
                    store: summaries,
                }),
            // A prior run needs explicit release, including when its holder was on a different device.
            checkPreviousRun: async ({ gc }) => (gc?.completedGeneration ?? 0) === 0 && !(await recovery.read()),
            compareAndSwapControl: async (expectedRevision, members, gc) => {
                const current = await readAuthority();
                const id = DEVICE_AGREEMENT_CONTROL_ID as DocumentID;
                if (current.revision !== expectedRevision) {
                    throw new Error("The CouchDB garbage collection control changed before the write.");
                }
                if (gc.state === "open" && gc.result && gc.result.deletionCount > 0) {
                    checkActive();
                    await recovery.bindResult(runId, gc.completedGeneration, gc.result.digest);
                }
                const control = {
                    _id: id,
                    _rev: expectedRevision,
                    version: 1,
                    remoteId,
                    members,
                    gc,
                };
                checkActive();
                const write = await controlDb.put(control);
                if (!write.ok || write.id !== id || !parseRevisionIdentifier(write.rev)) {
                    throw new Error("Could not verify the CouchDB garbage collection control write.");
                }
                return write.rev;
            },
            readDocument: (id) => documents.read(id),
            writeDocument: async (doc) => {
                const prepared = await documents.prepare({
                    ...doc,
                    _id: doc._id as DocumentID,
                });
                checkActive();
                const write = await prepared.write();
                if (!write.ok || write.id !== doc._id || !write.rev) {
                    throw new Error("Could not verify the CouchDB garbage collection document write.");
                }
            },
            recheckCandidates: (plan) => request.recheckCandidates(structuredClone(plan)),
            readChunkRows: async (ids) => {
                const { rows } = await remote.allDocs({
                    keys: [...ids],
                    include_docs: true,
                    conflicts: true,
                });
                return rows;
            },
            retainChunks: (plan, chunks) => recovery.retain(plan, chunks),
            verifyChunk: (id, data) => verifyChunk(id as DocumentID, data),
            deleteChunks: async (sources) => {
                const { gc } = await readAuthority();
                if (gc?.state !== "deleting" || gc.runId !== runId || gc.owner !== deviceId) {
                    throw new Error("The CouchDB garbage collection run changed before its Chunk deletion.");
                }
                checkActive();
                return controlDb.bulkDocs(
                    sources.map(({ id, rev }) => ({
                        _id: id as DocumentID,
                        _rev: rev,
                        _deleted: true,
                    })),
                    { new_edits: true }
                );
            },
            checkActive,
        }
    );
}

/** Repair one requested deletion from a verified copy on the original collector. */
export async function restoreCouchDBGcChunk(
    { binding, remote, local, documents, readAuthority, verifyChunk, checkActive }: CouchDBGcContext,
    request: CouchDBGcChunkRestoreRequest
): Promise<void> {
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
        !control.result ||
        !authority.members?.some(
            ({ deviceId, databaseId }) => deviceId === binding.deviceId && databaseId === binding.databaseId
        )
    ) {
        throw new Error("The requested CouchDB garbage collection result is unavailable.");
    }
    const result = await readGcGenerationResult(documents.read, binding.remoteId, control);
    if (!result.some((deletion) => deletion.id === id && deletion.rev === rev)) {
        throw new Error("The requested Chunk deletion does not belong to the retained result.");
    }
    const [plan, retained] = await Promise.all([
        readGcCollectionPlan(documents.read, binding.remoteId, runId),
        createGcCollectorRecoveryStore(local, binding, verifyChunk).read(),
    ]);
    const chunk = retained?.chunks.find((candidate) => candidate.id === id);
    const planned = plan.candidates.find((candidate) => candidate.id === id);
    const chunkId = id as DocumentID;
    if (
        !retained ||
        retained.runId !== runId ||
        retained.generation !== generation ||
        retained.resultDigest !== control.result.digest ||
        plan.owner.deviceId !== binding.deviceId ||
        plan.owner.databaseId !== binding.databaseId ||
        plan.precedingGeneration + 1 !== generation ||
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
