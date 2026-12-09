import { throwIfAborted } from "@lib/common/cancellation.ts";
import { iterateAllDocsRows } from "@lib/pouchdb/batchedReads.ts";
import type { TextCodec } from "@lib/common/TextCodec.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { withScope } from "octagonal-wheels/resource/scope";
import { uuid } from "pouchdb-utils";
import { LOG_LEVEL_NOTICE } from "@lib/common/logger.ts";
import { EntryTypes, type DocumentID } from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { isChunkDocumentId, isConflictError, isSuccessfulBulkDocResult } from "@lib/common/utils.doc.ts";
import { GCLockConflictError, GCRemoteMismatchError, GCStateError } from "@lib/replication/GC/errors.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import {
    isGCGeneration,
    positionForGCRemote,
    readLocalGCPosition,
    type GCDeviceIdentity,
    type LocalGCPosition,
} from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import {
    collectGCProtectedChunks,
    isGCMetadataRef,
    type GCMetadataRef,
    type GCRetainedRefCollector,
} from "@lib/replication/GC/retainedRefs.ts";
import { assertCouchDBGCRemoteAccepted, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import { isEnrolledMember, readCouchDBGCControl, isSameGCMember, type CouchDBGCControl, type GCControlExpectation } from "./controlDocument.ts";
import { scanLiveGCMetadata } from "./liveMetadata.ts";
import { clearLocalGCPlan, planId, readPlanHeader, writePlanDocument, type PlanPage, type PlanHeader } from "./deletionPlanStore.ts";

/** The verified member, databases, and host operations required to collect unused Chunks. */
export interface GCCollectorContext extends CouchDBGCSettings, GCRetainedRefCollector {
    local: PouchDB.Database;
    remote: PouchDB.Database;
    remoteId: string;
    member: GCDeviceIdentity;
    encrypted: boolean;
    pinCodec: TextCodec;
    log?: LogFunction;
    /** Open revision for a new collection, or the specific unfinished run to resume. */
    expectedControl?: GCControlExpectation;
    /** Stop local replication before taking the physical database's exclusive write turn. */
    stopLocalTransfers(): Promise<void>;
    /** Suspend peer transport before collection and return its release callback when applicable. */
    pauseP2P(): Promise<(() => Promise<void>) | undefined>;
}

type OpenControl = Extract<CouchDBGCControl, { state: "open" }>;
type PreparingControl = Extract<CouchDBGCControl, { state: "preparing" }>;
type DeletingControl = Extract<CouchDBGCControl, { state: "deleting" }>;

/** The newly collected generation or confirmation that the remote changed during preparation. */
export type GCCollectionResult = { status: "completed"; generation: number } | { status: "skipped" };
const PAGE_SIZE = 100;
const CHUNK_SCAN_BATCH_SIZE = 200;

/** Reject damaged pages before a document ID can be used as a deletion target. */
function hasValidPageRefs(refs: GCMetadataRef[]): boolean {
    return Array.isArray(refs) && refs.every((ref) => isGCMetadataRef(ref) && isChunk(ref.id));
}

/** Only delete the source revision recorded in the local plan. */
function buildChunkTombstone({ id, rev }: GCMetadataRef, generation: number) {
    return { _id: id, _rev: rev, _deleted: true, gcGeneration: generation };
}

/** An open control can be claimed for a new plan. */
function isControlOpenForCollection(control: CouchDBGCControl): control is OpenControl {
    return control.state === "open";
}

/** Release ownership fields while keeping the authoritative registered members. */
function openControl({ _id, _rev, members, completedGeneration }: CouchDBGCControl): OpenControl {
    return { _id, _rev, members, completedGeneration, state: "open" };
}

/** Store a bounded page before accepting more candidates. */
async function flushPlanPage(
    local: PouchDB.Database,
    runId: string,
    page: number,
    candidates: GCMetadataRef[]
): Promise<void> {
    await writePlanDocument(local, planId(runId, page), { candidates: candidates.splice(0) });
}

/** Keep live and contributed references separate while collecting the protected Chunks. */
async function collectProtectedChunkSets(context: GCCollectorContext, control: PreparingControl, signal: AbortSignal) {
    const { local, remote, remoteId, encrypted, pinCodec } = context;
    const { chunks, resolved, conflictIds } = await scanLiveGCMetadata(remote);
    throwIfAborted(signal);
    const retained = await collectGCProtectedChunks(
        context,
        {
            local,
            remote,
            remoteId,
            encrypted,
            pinCodec,
            members: control.members,
            remoteConflictIds: conflictIds,
        },
        resolved
    );
    return { chunks, retained };
}

type ProtectedChunkSets = Awaited<ReturnType<typeof collectProtectedChunkSets>>;
type ChunkCandidate = { type?: string; _conflicts?: string[] };

function isCollectibleChunk(id: string, doc: ChunkCandidate | null | undefined): id is DocumentID {
    return isChunkDocumentId(id) && doc?.type === EntryTypes.CHUNK && !doc._conflicts?.length;
}

/** Write each page of unprotected Chunks before exposing the deletion plan. */
async function writeCandidatePlanPages(
    { local, remote }: GCCollectorContext,
    runId: string,
    { chunks, retained }: ProtectedChunkSets,
    signal: AbortSignal
): Promise<number> {
    let pages = 0;
    const candidates: GCMetadataRef[] = [];
    const chunkRows = iterateAllDocsRows<ChunkCandidate>(remote, {
        startkey: "h:",
        skip: 0,
        endkey: "h;",
        inclusive_end: false,
        include_docs: true,
        conflicts: true,
        limit: CHUNK_SCAN_BATCH_SIZE,
    }, signal);
    for await (const { id, doc, value } of chunkRows) {
        if (!isCollectibleChunk(id, doc) || chunks.has(id) || retained.has(id)) {
            continue;
        }
        candidates.push({ id, rev: value.rev });
        if (candidates.length === PAGE_SIZE) {
            throwIfAborted(signal);
            await flushPlanPage(local, runId, pages, candidates);
            pages++;
        }
    }
    if (candidates.length) {
        throwIfAborted(signal);
        await flushPlanPage(local, runId, pages, candidates);
        pages++;
    }
    return pages;
}

/** Persist the quiet snapshot's candidates locally before exposing a deletion run. */
async function createPlan(context: GCCollectorContext, control: PreparingControl, signal: AbortSignal) {
    const { local, remote } = context;
    throwIfAborted(signal);
    const { update_seq: sequence } = await remote.info();
    throwIfAborted(signal);
    const protectedChunks = await collectProtectedChunkSets(context, control, signal);
    const pages = await writeCandidatePlanPages(context, control.runId, protectedChunks, signal);
    throwIfAborted(signal);
    const header = { pages, sequence };
    await writePlanDocument(local, planId(control.runId, "head"), header);
    return header;
}

/** Delete the planned revisions and accept conflicts as already handled or superseded. */
async function deletePlannedChunks(remote: PouchDB.Database, candidates: GCMetadataRef[], generation: number) {
    const results = await remote.bulkDocs(candidates.map((candidate) => buildChunkTombstone(candidate, generation)));
    for (const { id } of candidates) {
        const result = results.find((candidate) => candidate.id === id);
        const success = isSuccessfulBulkDocResult(result);
        if (!success && !(result && isConflictError(result))) {
            throw new GCStateError("A Coordinated GC deletion batch failed.", { cause: result });
        }
    }
}

/** Replay each candidate page before marking it durably complete. */
async function finishDeletion(context: GCCollectorContext, control: DeletingControl, signal: AbortSignal) {
    const { local, remote } = context;
    for (let index = 0; index < control.pages; index++) {
        throwIfAborted(signal);
        if ((await readCouchDBGCControl(remote))?._rev !== control._rev) {
            throw new GCLockConflictError("The Coordinated GC deletion lock changed during collection.");
        }
        const page = await local.get<PlanPage>(planId(control.runId, index));
        if (!hasValidPageRefs(page.candidates) || (page.done !== undefined && page.done !== true)) {
            throw new GCStateError("The Coordinated GC deletion plan page is invalid.");
        }
        if (page.done) {
            continue;
        }
        throwIfAborted(signal);
        await deletePlannedChunks(remote, page.candidates, control.targetGeneration);
        await local.put({ ...page, candidates: [], done: true });
    }
    throwIfAborted(signal);
}

/** A resume may follow the same run from preparing into deleting, but cannot start a new run. */
function matchesExpectedCollection(control: CouchDBGCControl | undefined, expected: GCControlExpectation): boolean {
    if (!expected.exists || !control) {
        return false;
    }
    if (expected.runId !== undefined) {
        return control.state !== "open" && control.runId === expected.runId;
    }
    return control.state === "open" && control._rev === expected.rev;
}

/** Check both remote database identity and run ownership before writing. */
async function verifyCollectionAdmission({ remote, remoteId, member, expectedControl, ...settings }: GCCollectorContext) {
    await assertCouchDBGCRemoteAccepted(remote, remoteId, settings);
    const control = await readCouchDBGCControl(remote);
    if (expectedControl && !matchesExpectedCollection(control, expectedControl)) {
        throw new GCLockConflictError("The Coordinated GC status changed. Please refresh and try again.");
    }
    if (!control || !isEnrolledMember(control, member)) {
        throw new GCStateError("This database is not enrolled in Coordinated GC.");
    }
    if (!isControlOpenForCollection(control) && !isSameGCMember(member, control.owner)) {
        throw new GCLockConflictError("Another device owns the Coordinated GC run.");
    }
    return control;
}

/** Bind a run to the enrolled incarnation of the local database. */
async function readCollectorPosition({ local, remoteId, member }: GCCollectorContext) {
    const position = positionForGCRemote(await readLocalGCPosition(local), remoteId, member);
    if (!isSameGCMember(position, member)) {
        throw new GCRemoteMismatchError("The Coordinated GC collector checkpoint belongs to another member.");
    }
    return position;
}

/** Commit the open control and remove the local reservation before reclaiming its plan. */
async function releaseCollection(
    { local, remote, log }: GCCollectorContext,
    control: CouchDBGCControl,
    position: LocalGCPosition,
    completedGeneration = control.completedGeneration,
    pages = control.state === "deleting" ? control.pages : undefined
) {
    await remote.put({ ...openControl(control), completedGeneration });
    await local.put({ ...position, activeRun: undefined });
    if (control.state !== "open") {
        await clearLocalGCPlan(local, control.runId, pages, log);
    }
}

/** Reserve the owner locally before claiming the preparing revision on CouchDB. */
async function acquirePreparingRun(
    context: GCCollectorContext,
    control: OpenControl,
    position: LocalGCPosition,
    signal: AbortSignal
) {
    const { local, remote, remoteId, member } = context;
    const runId = uuid();
    const targetGeneration = control.completedGeneration + 1;
    if (!isGCGeneration(targetGeneration)) {
        throw new GCStateError("The Coordinated GC generation limit was reached.");
    }
    const reserved = { ...position, activeRun: { remoteId, runId } };
    throwIfAborted(signal);
    reserved._rev = (await local.put(reserved)).rev;
    const clearReservation = () => local.put({ ...reserved, activeRun: undefined });
    const preparing: PreparingControl = { ...control, state: "preparing", owner: member, runId, targetGeneration };
    if (signal.aborted) {
        await clearReservation();
        throwIfAborted(signal);
    }
    try {
        preparing._rev = (await remote.put(preparing)).rev;
    } catch (error) {
        if (error && typeof error === "object" && isConflictError(error)) {
            await clearReservation();
            throw new GCLockConflictError("Another device changed the Coordinated GC control document.", {
                cause: error,
            });
        }
        // CouchDB may have accepted the claim before the connection failed. Keep the reservation for recovery.
        throw error;
    }
    return { preparing, reserved };
}

/** Reserve the owner and read a snapshot while transfers are stopped. */
async function beginCollection(
    context: GCCollectorContext,
    control: OpenControl,
    position: LocalGCPosition,
    signal: AbortSignal
) {
    const { preparing, reserved } = await acquirePreparingRun(context, control, position, signal);
    try {
        const plan = await createPlan(context, preparing, signal);
        return { control: preparing, position: reserved, plan };
    } catch (error) {
        if (!signal.aborted) {
            await releaseCollection(context, preparing, reserved);
        }
        throw error;
    }
}

/** Only expose candidate deletion after the quiet check succeeds. */
async function prepareDeletion(
    context: GCCollectorContext,
    control: PreparingControl,
    position: LocalGCPosition,
    plan: PlanHeader | undefined,
    signal: AbortSignal
): Promise<DeletingControl | undefined> {
    const { local, remote } = context;
    // A restarted owner reads its durable plan before exposing any deletion.
    plan ??= await readPlanHeader(local, control.runId);
    const unchanged = plan !== undefined && (await remote.info()).update_seq === plan.sequence;
    throwIfAborted(signal);
    if (!plan || !unchanged) {
        await releaseCollection(context, control, position, control.completedGeneration, plan?.pages);
        return undefined;
    }
    const deleting: DeletingControl = { ...control, state: "deleting", pages: plan.pages };
    return { ...deleting, _rev: (await remote.put(deleting)).rev };
}

/** Carry out recovery or a new collection with exclusive database write access. */
async function collectUnderWriteLock(context: GCCollectorContext, signal: AbortSignal): Promise<GCCollectionResult> {
    const { local, remoteId } = context;
    throwIfAborted(signal);
    let control = await verifyCollectionAdmission(context);
    let position = await readCollectorPosition(context);
    let plan: PlanHeader | undefined;
    throwIfAborted(signal);
    const active = position.activeRun;
    if (active?.remoteId === remoteId && isControlOpenForCollection(control)) {
        const cleared: LocalGCPosition = { ...position, activeRun: undefined };
        position = { ...cleared, _rev: (await local.put(cleared)).rev };
        await clearLocalGCPlan(local, active.runId, undefined, context.log);
    }
    if (position.applyingGeneration !== undefined || position.lastAppliedGC !== control.completedGeneration) {
        throw new GCStateError("Please synchronise with CouchDB before collecting Chunks.");
    }
    if (isControlOpenForCollection(control)) {
        ({ control, position, plan } = await beginCollection(context, control, position, signal));
    } else if (active?.runId !== control.runId) {
        throw new GCLockConflictError("The local database does not own this Coordinated GC run.");
    }

    if (control.state === "preparing") {
        const deleting = await prepareDeletion(context, control, position, plan, signal);
        if (!deleting) {
            return { status: "skipped" };
        }
        control = deleting;
    }
    await finishDeletion(context, control, signal);
    const generation = control.targetGeneration;
    throwIfAborted(signal);
    await releaseCollection(context, control, position, generation);
    return { status: "completed", generation };
}

/** The host inputs to collection, with retention contributors supplied by the collection owner. */
export type GCCollectionRequest = Omit<GCCollectorContext, keyof GCRetainedRefCollector> & {
    /** The host lifetime, combined with the local database lifetime by the collection owner. */
    signal?: AbortSignal;
};

/** Report a transport restart error without changing the already published generation. */
function reportReleaseFailure(log: LogFunction | undefined, error: unknown): void {
    try {
        log?.(new GCStateError(
            "Coordinated GC completed. Could not resume peer transports.", { cause: error }
        ), LOG_LEVEL_NOTICE);
    } catch {
        // A warning cannot undo a published generation.
    }
}

/** Resume peer transports after releasing the exclusive database write turn. */
async function releaseCollectionTransports(
    release: (() => Promise<void>) | undefined,
    completed: boolean,
    log: LogFunction | undefined
): Promise<void> {
    try {
        await release?.();
    } catch (error) {
        if (!completed) {
            throw error;
        }
        reportReleaseFailure(log, error);
    }
}

/**
 * Execute one collection. The host owns cancellation and prevents overlapping runs.
 * @param context - The verified member, database handles, and host operations.
 * @param signal - Stops collection at a recoverable boundary.
 * @returns The durable completion or skip result.
 */
export async function runCouchDBGCCollection(
    context: GCCollectorContext,
    signal: AbortSignal
): Promise<GCCollectionResult> {
    throwIfAborted(signal);
    const { local, member } = context;
    if (member.databaseId !== (await physicalDatabaseId(local))) {
        throw new GCRemoteMismatchError("The Coordinated GC collector database changed.");
    }
    await verifyCollectionAdmission(context);
    await readCollectorPosition(context);
    throwIfAborted(signal);
    await context.stopLocalTransfers();
    throwIfAborted(signal);
    return await withScope(context, async (scope) => {
        const releaseP2P = await context.pauseP2P();
        let completed = false;
        scope.defer(() => releaseCollectionTransports(releaseP2P, completed, context.log));
        throwIfAborted(signal);
        const result = await withExclusivePhysicalDatabaseWrite(local, () => collectUnderWriteLock(context, signal));
        completed = result.status === "completed";
        return result;
    });
}
