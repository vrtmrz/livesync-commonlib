import { EntryTypes } from "../../common/types.ts";
import {
    matchesRevisionIdentity,
    parseRevisionIdentifier,
    readRevisionAncestry,
} from "../../pouchdb/revisionIdentity.ts";
import {
    decodeAgreementMembers,
    type DeviceAgreementAuthority,
    type DeviceAgreementMember,
} from "./deviceAgreementAuthority.ts";
import {
    buildGcGenerationResult,
    isGcChunkId,
    readGcGenerationResult,
    type GcDeletion,
    type GcGenerationControl,
    type GcOpenGenerationControl,
} from "./gcGeneration.ts";
import {
    gcRunEvidenceIds,
    gcSourceBodyDigest,
    readGcDeletionIntent,
    readGcSettledDeletions,
    stageGcDeletionIntent,
    stageGcRunDocument,
    stageGcSettledDeletions,
    type GcDeletionIntent,
    type GcDeletionIntentEntry,
} from "./gcCollectorRun.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
} from "./deviceSummaryValidation.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";

const PLAN_PROTOCOL = "livesync-gc-plan-v1";
const MAX_PLAN_BYTES = 1_000_000;
export const GC_MAX_COLLECTION_CANDIDATES = 100;

type CollectorOwner = Pick<DeviceAgreementMember, "deviceId" | "databaseId">;
type GcStoredDocument = { _id: string; [field: string]: unknown };

export type GcRunRequest = {
    readonly remoteId: string;
    readonly owner: Readonly<CollectorOwner>;
    readonly runId: string;
};

export type GcCollectionRequest = GcRunRequest & {
    readonly started: number;
    readonly candidates: readonly Readonly<GcDeletion>[];
};

export type GcCollectionPlan = GcCollectionRequest & {
    readonly precedingGeneration: number;
    readonly controlRevision: string;
    readonly members: readonly DeviceAgreementMember[];
};

export type GcSourceChunk = Readonly<GcDeletion> & { readonly data: string };

export type GcCollectionOutcome =
    | {
          kind: "completed";
          generation: number;
          deletions: readonly GcDeletion[];
          skipped: readonly GcDeletion[];
      }
    | {
          kind: "blocked";
          reason: "empty" | "locked" | "membership" | "heads" | "previous-run" | "run-mismatch";
          deviceIds?: readonly string[];
      }
    | { kind: "interrupted"; runId: string; error: unknown };

export type GcCancellationOutcome =
    | { kind: "cancelled"; runId: string }
    | Exclude<GcCollectionOutcome, { kind: "completed" }>;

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
    deleteChunks(sources: readonly GcDeletionIntentEntry[], controlRevision: string): Promise<readonly unknown[]>;
    stageCompletion?(plan: GcCollectionPlan, control: GcOpenGenerationControl): Promise<void>;
    checkActive?(): void;
}

function requirePlan(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection plan could not be verified.");
    }
}

function decodeCollectionRequest(value: Record<string, unknown>): GcCollectionRequest {
    const { remoteId, runId, owner, started, candidates } = value;
    requirePlan(isDigest(remoteId) && isNonEmptyString(runId) && isPublication(started));
    requirePlan(
        isRecord(owner) &&
            hasOnlyKeys(owner, ["deviceId", "databaseId"]) &&
            isNonEmptyString(owner.deviceId) &&
            isNonEmptyString(owner.databaseId)
    );
    requirePlan(Array.isArray(candidates) && candidates.length <= GC_MAX_COLLECTION_CANDIDATES);
    const seen = new Set<string>();
    const sources = (candidates as unknown[]).map((candidate) => {
        requirePlan(isRecord(candidate) && hasOnlyKeys(candidate, ["id", "rev"]));
        const { id, rev } = candidate;
        requirePlan(isGcChunkId(id) && typeof rev === "string" && parseRevisionIdentifier(rev) && !seen.has(id));
        seen.add(id);
        return { id, rev };
    });
    return {
        remoteId,
        runId,
        owner: { deviceId: owner.deviceId, databaseId: owner.databaseId },
        started,
        candidates: sources,
    };
}

function planId(remoteId: string, runId: string): string {
    return `_local/${PLAN_PROTOCOL}-${digestEntries([PLAN_PROTOCOL, remoteId, runId], [])}`;
}

export function gcCollectionRunDocumentIds(remoteId: string, runId: string): readonly string[] {
    return [planId(remoteId, runId), ...gcRunEvidenceIds(remoteId, runId)];
}

function planDigest(plan: GcCollectionPlan): string {
    const { candidates, ...binding } = plan;
    return digestEntries([PLAN_PROTOCOL, binding], candidates);
}

export async function readGcCollectionPlan(
    readDocument: GcCollectorIO["readDocument"],
    remoteId: string,
    runId: string
): Promise<GcCollectionPlan> {
    const id = planId(remoteId, runId);
    const doc = await readDocument(id);
    requirePlan(
        isRecord(doc) &&
            hasOnlyKeys(doc, ["_id", "_rev", "version", "plan", "digest"]) &&
            doc._id === id &&
            isNonEmptyString(doc._rev) &&
            doc.version === 1 &&
            isRecord(doc.plan) &&
            hasOnlyKeys(doc.plan, [
                "remoteId",
                "runId",
                "owner",
                "started",
                "candidates",
                "precedingGeneration",
                "controlRevision",
                "members",
            ])
    );
    const plan = decodeCollectionRequest(doc.plan);
    const { precedingGeneration, controlRevision } = doc.plan;
    requirePlan(
        plan.remoteId === remoteId &&
            plan.runId === runId &&
            plan.candidates.length > 0 &&
            isNonNegativeSafeInteger(precedingGeneration) &&
            typeof controlRevision === "string" &&
            parseRevisionIdentifier(controlRevision)
    );
    const members = decodeAgreementMembers(doc.plan.members);
    requirePlan(
        members.some(
            ({ deviceId, databaseId }) => deviceId === plan.owner.deviceId && databaseId === plan.owner.databaseId
        )
    );
    const decoded = { ...plan, precedingGeneration, controlRevision, members };
    requirePlan(doc.digest === planDigest(decoded));
    return decoded;
}

function membersFor(authority: DeviceAgreementAuthority, owner: CollectorOwner): DeviceAgreementMember[] | undefined {
    if (!authority.revision || !parseRevisionIdentifier(authority.revision) || !authority.members) {
        return undefined;
    }
    const members = decodeAgreementMembers(authority.members);
    const ids = new Set(authority.deviceIds);
    if (
        ids.size !== authority.deviceIds.length ||
        ids.size !== members.length ||
        members.some(({ deviceId }) => !ids.has(deviceId)) ||
        !members.some(({ deviceId, databaseId }) => deviceId === owner.deviceId && databaseId === owner.databaseId)
    ) {
        return undefined;
    }
    return members;
}

function matchesMemberHead(
    head: DeviceSyncSummaryParticipant | undefined,
    member: DeviceAgreementMember,
    generation: number
): boolean {
    if (
        head?.status !== "verified" ||
        head.databaseId !== member.databaseId ||
        head.evidence.databaseId !== member.databaseId ||
        head.evidence.lastAppliedGC !== generation ||
        !isPublication(head.publication) ||
        !isDigest(head.fingerprint)
    ) {
        return false;
    }
    const floor = member.floor;
    return (
        !floor ||
        (generation >= floor.lastAppliedGC &&
            (head.publication > floor.publication ||
                (head.publication === floor.publication && head.fingerprint === floor.fingerprint)))
    );
}

export function gcMembersWithoutAcknowledgement(
    heads: readonly DeviceSyncSummaryParticipant[],
    members: readonly DeviceAgreementMember[],
    generation: number
): readonly string[] {
    const byDevice = new Map<string, DeviceSyncSummaryParticipant>();
    const duplicateIds = new Set<string>();
    for (const head of heads) {
        if (byDevice.has(head.deviceId)) {
            duplicateIds.add(head.deviceId);
        }
        byDevice.set(head.deviceId, head);
    }
    return members
        .filter(
            (member) =>
                duplicateIds.has(member.deviceId) ||
                !matchesMemberHead(byDevice.get(member.deviceId), member, generation)
        )
        .map(({ deviceId }) => deviceId);
}

async function stagePlan(io: GcCollectorIO, plan: GcCollectionPlan): Promise<void> {
    const digest = planDigest(plan);
    const doc = {
        _id: planId(plan.remoteId, plan.runId),
        version: 1,
        plan,
        digest,
    };
    requirePlan(new TextEncoder().encode(JSON.stringify(doc)).byteLength <= MAX_PLAN_BYTES);
    io.checkActive?.();
    await io.writeDocument(doc);
    requirePlan(planDigest(await readGcCollectionPlan(io.readDocument, plan.remoteId, plan.runId)) === digest);
}

function readRow(rows: ReadonlyMap<string, unknown>, { id, rev }: GcDeletion): Record<string, unknown> | undefined {
    const row = rows.get(id);
    if (isRecord(row) && row.id === id && row.error === undefined && isRecord(row.value) && row.value.rev === rev) {
        return row;
    }
}

async function chunkRows(
    io: GcCollectorIO,
    chunks: readonly Pick<GcDeletion, "id">[]
): Promise<ReadonlyMap<string, unknown>> {
    if (chunks.length === 0) {
        return new Map();
    }
    io.checkActive?.();
    const rows = await io.readChunkRows(chunks.map(({ id }) => id));
    io.checkActive?.();
    if (rows.length !== chunks.length) {
        throw new Error("The CouchDB garbage collection Chunk read was incomplete.");
    }
    const keyed = new Map<string, unknown>();
    for (const row of rows) {
        if (!isRecord(row) || typeof row.key !== "string" || keyed.has(row.key)) {
            throw new Error("The CouchDB garbage collection Chunk rows could not be verified.");
        }
        keyed.set(row.key, row);
    }
    if (chunks.some(({ id }) => !keyed.has(id))) {
        throw new Error("The CouchDB garbage collection Chunk IDs could not be verified.");
    }
    return keyed;
}

function currentChunkData(rows: ReadonlyMap<string, unknown>, source: GcDeletion): string | undefined {
    const row = readRow(rows, source);
    if (!row || !isRecord(row.value) || (row.value.deleted !== undefined && row.value.deleted !== false)) {
        return undefined;
    }
    const { doc } = row;
    if (
        matchesRevisionIdentity(doc, source) &&
        doc.type === EntryTypes.CHUNK &&
        typeof doc.data === "string" &&
        (doc._deleted === undefined || doc._deleted === false) &&
        (doc.isCorrupted === undefined || doc.isCorrupted === false) &&
        (doc._conflicts === undefined || (Array.isArray(doc._conflicts) && doc._conflicts.length === 0))
    ) {
        return doc.data;
    }
}

async function selectSources(io: GcCollectorIO, plan: GcCollectionPlan): Promise<GcSourceChunk[]> {
    io.checkActive?.();
    const eligible = await io.recheckCandidates(plan);
    const candidates = plan.candidates.filter(({ id }) => eligible.has(id));
    const rows = await chunkRows(io, candidates);
    const sources: GcSourceChunk[] = [];
    for (const source of candidates) {
        const data = currentChunkData(rows, source);
        if (data !== undefined && (await io.verifyChunk(source.id, data))) {
            sources.push({ ...source, data });
        }
    }
    if (sources.length === 0) {
        return [];
    }
    io.checkActive?.();
    const retained = await io.retainChunks(plan, sources);
    const recoverable = sources.filter(({ id, data }) => retained.get(id) === data);
    const current = await chunkRows(io, recoverable);
    return recoverable.filter((source) => currentChunkData(current, source) === source.data);
}

function requireDeleteOutcome(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The outcome of the CouchDB garbage collection deletion is uncertain.");
    }
}

function acceptedDeletions(sources: readonly GcDeletionIntentEntry[], rows: readonly unknown[]) {
    requireDeleteOutcome(Array.isArray(rows) && rows.length === sources.length);
    const expected = new Map(sources.map((source) => [source.id, source]));
    const deletions: GcDeletion[] = [];
    const conflicts: GcDeletionIntentEntry[] = [];
    for (const row of rows) {
        requireDeleteOutcome(isRecord(row) && typeof row.id === "string");
        const source = expected.get(row.id);
        requireDeleteOutcome(source);
        expected.delete(row.id);
        if (row.error === "conflict" && row.ok !== true && row.rev === undefined) {
            conflicts.push(source);
            continue;
        }
        const { rev } = row;
        requireDeleteOutcome(
            row.ok === true &&
                row.error === undefined &&
                typeof rev === "string" &&
                parseRevisionIdentifier(rev)?.generation === parseRevisionIdentifier(source.rev)!.generation + 1
        );
        deletions.push({ id: row.id, rev });
    }
    return { deletions, conflicts };
}

function currentRevision(rows: ReadonlyMap<string, unknown>, id: string): string | undefined {
    const row = rows.get(id);
    if (isRecord(row) && row.id === id && row.error === undefined && isRecord(row.value)) {
        const { rev } = row.value;
        if (typeof rev === "string" && parseRevisionIdentifier(rev)) {
            return rev;
        }
    }
}

function isCurrentDeletion(rows: ReadonlyMap<string, unknown>, deletion: GcDeletion): boolean {
    const row = readRow(rows, deletion);
    return !!row && isRecord(row.value) && row.value.deleted === true && row.doc == null;
}

async function confirmedMarkedDeletion(
    io: GcCollectorIO,
    rows: ReadonlyMap<string, unknown>,
    source: GcDeletionIntentEntry
): Promise<GcDeletion | undefined> {
    const rev = currentRevision(rows, source.id);
    const parsed = parseRevisionIdentifier(rev);
    const parent = parseRevisionIdentifier(source.rev);
    if (!rev || !parsed || !parent || parsed.generation !== parent.generation + 1) {
        return undefined;
    }
    const deletion = { id: source.id, rev };
    if (!isCurrentDeletion(rows, deletion)) {
        return undefined;
    }
    io.checkActive?.();
    const body = await io.readTombstone(source.id, rev);
    if (
        matchesRevisionIdentity(body, deletion) &&
        body._deleted === true &&
        body.type === EntryTypes.CHUNK &&
        body.data === source.marker &&
        readRevisionAncestry(body._revisions, parsed)?.[1] === parent.hash
    ) {
        return deletion;
    }
}

async function deleteAndVerify(
    io: GcCollectorIO,
    sources: readonly GcDeletionIntentEntry[],
    revision: string
): Promise<GcDeletion[]> {
    if (sources.length === 0) {
        return [];
    }
    io.checkActive?.();
    const { deletions, conflicts } = acceptedDeletions(sources, await io.deleteChunks(sources, revision));
    const current = await chunkRows(io, [...deletions, ...conflicts]);
    for (const deletion of deletions) {
        requireDeleteOutcome(isCurrentDeletion(current, deletion));
    }
    for (const source of conflicts) {
        const marked = await confirmedMarkedDeletion(io, current, source);
        if (marked) {
            deletions.push(marked);
            continue;
        }
        // A same-source conflict alone cannot settle an earlier outstanding conditional write.
        const rev = currentRevision(current, source.id);
        requireDeleteOutcome(rev && rev !== source.rev);
        const data = currentChunkData(current, { id: source.id, rev });
        requireDeleteOutcome(data !== undefined && (await io.verifyChunk(source.id, data)));
    }
    return deletions;
}

async function verifiedRecoveryCopies(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    sources: readonly GcDeletionIntentEntry[]
): Promise<ReadonlyMap<string, string>> {
    if (sources.length === 0) {
        return new Map();
    }
    io.checkActive?.();
    const copies = await io.readRetainedChunks(plan, sources);
    for (const { id, bodyDigest } of sources) {
        const data = copies.get(id);
        requireDeleteOutcome(
            data !== undefined && gcSourceBodyDigest(data) === bodyDigest && (await io.verifyChunk(id, data))
        );
    }
    return copies;
}

async function reconcileDeletions(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    revision: string
): Promise<GcDeletion[]> {
    const copies = await verifiedRecoveryCopies(io, plan, intent.entries);
    const rows = await chunkRows(io, intent.entries);
    const deletions: GcDeletion[] = [];
    const undecided: GcDeletionIntentEntry[] = [];
    for (const source of intent.entries) {
        const deletion = await confirmedMarkedDeletion(io, rows, source);
        if (deletion) {
            deletions.push(deletion);
        } else {
            requireDeleteOutcome(currentChunkData(rows, source) === copies.get(source.id));
            undecided.push(source);
        }
    }
    if (undecided.length === 0) {
        return deletions;
    }

    // An earlier request on an unchanged source could still arrive. Keep the lock if it is now protected.
    io.checkActive?.();
    const eligible = await io.recheckCandidates(plan);
    requireDeleteOutcome(undecided.every(({ id }) => eligible.has(id)));
    return deletions.concat(await deleteAndVerify(io, undecided, revision));
}

function checkNewControlRevision(previous: string, next: string): void {
    const generation = parseRevisionIdentifier(previous)?.generation;
    if (generation === undefined || parseRevisionIdentifier(next)?.generation !== generation + 1) {
        throw new Error("The CouchDB garbage collection control update could not be verified.");
    }
}

type LockedControl = Exclude<GcGenerationControl, GcOpenGenerationControl>;

function isOriginalRun(authority: DeviceAgreementAuthority, plan: GcCollectionPlan): boolean {
    const members = membersFor(authority, plan.owner);
    return !!members && JSON.stringify(members) === JSON.stringify(plan.members);
}

function sameLockedRun(control: LockedControl, plan: GcCollectionPlan): boolean {
    return (
        control.runId === plan.runId &&
        control.owner === plan.owner.deviceId &&
        control.started === plan.started &&
        control.completedGeneration === plan.precedingGeneration
    );
}

function ownsPlan(request: GcRunRequest, plan: GcCollectionPlan): boolean {
    return request.owner.deviceId === plan.owner.deviceId && request.owner.databaseId === plan.owner.databaseId;
}

function completedOutcome(plan: GcCollectionPlan, deletions: readonly GcDeletion[]): GcCollectionOutcome {
    const deletedIds = new Set(deletions.map(({ id }) => id));
    return {
        kind: "completed",
        generation: plan.precedingGeneration + 1,
        deletions,
        skipped: plan.candidates.filter(({ id }) => !deletedIds.has(id)),
    };
}

async function verifyOpenResult(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    current: DeviceAgreementAuthority,
    deletions: readonly GcDeletion[]
): Promise<GcCollectionOutcome> {
    const expected = buildGcGenerationResult(plan.remoteId, plan.precedingGeneration + 1, deletions).control;
    requireDeleteOutcome(
        isOriginalRun(current, plan) &&
            current.gc?.state === "open" &&
            current.gc.completedGeneration === expected.completedGeneration &&
            current.gc.result?.digest === expected.result?.digest &&
            current.gc.result?.deletionCount === expected.result?.deletionCount &&
            current.gc.result?.pageCount === expected.result?.pageCount
    );
    const verified = await readGcGenerationResult(io.readDocument, plan.remoteId, current.gc);
    return completedOutcome(plan, verified);
}

async function publishResult(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    revision: string,
    deletions: readonly GcDeletion[]
): Promise<GcCollectionOutcome> {
    const byId = new Map(deletions.map((deletion) => [deletion.id, deletion]));
    const ordered = intent.entries.flatMap(({ id }) => {
        const deletion = byId.get(id);
        return deletion ? [deletion] : [];
    });
    requireDeleteOutcome(ordered.length === deletions.length);
    await verifiedRecoveryCopies(
        io,
        plan,
        intent.entries.filter(({ id }) => byId.has(id))
    );
    const settled = await stageGcSettledDeletions(io, plan, intent, ordered);
    const generation = plan.precedingGeneration + 1;
    const { control, pages } = buildGcGenerationResult(plan.remoteId, generation, settled);

    for (const page of pages) {
        await stageGcRunDocument(io, page, (value) => requireDeleteOutcome(value !== undefined));
    }
    await readGcGenerationResult(io.readDocument, plan.remoteId, control);
    await io.stageCompletion?.(plan, control);
    io.checkActive?.();
    try {
        const next = await io.compareAndSwapControl(revision, plan.members, control);
        checkNewControlRevision(revision, next);
    } catch (error) {
        try {
            io.checkActive?.();
            return await verifyOpenResult(io, plan, await io.readAuthority(), settled);
        } catch {
            throw error;
        }
    }
    return completedOutcome(plan, settled);
}

export async function collectGcBatch(request: GcCollectionRequest, io: GcCollectorIO): Promise<GcCollectionOutcome> {
    const confirmed = decodeCollectionRequest(request);
    if (confirmed.candidates.length === 0) {
        return { kind: "blocked", reason: "empty" };
    }

    io.checkActive?.();
    const authority = await io.readAuthority();
    if (authority.gc && authority.gc.state !== "open") {
        return { kind: "blocked", reason: "locked" };
    }
    const members = membersFor(authority, confirmed.owner);
    if (!authority.revision || !members) {
        return { kind: "blocked", reason: "membership" };
    }
    const previous: GcOpenGenerationControl =
        authority.gc?.state === "open" ? authority.gc : { state: "open", completedGeneration: 0 };
    const precedingGeneration = previous.completedGeneration;
    requirePlan(isPublication(precedingGeneration + 1));
    const delayed = gcMembersWithoutAcknowledgement(await io.readHeads(authority), members, precedingGeneration);
    if (delayed.length > 0) {
        return { kind: "blocked", reason: "heads", deviceIds: delayed };
    }
    if (!(await io.checkPreviousRun(authority))) {
        return { kind: "blocked", reason: "previous-run" };
    }

    const plan = {
        ...confirmed,
        precedingGeneration,
        controlRevision: authority.revision,
        members,
    };
    await stagePlan(io, plan);

    const { remoteId, runId, owner, started } = plan;
    const preparing = {
        ...previous,
        state: "preparing",
        runId,
        owner: owner.deviceId,
        started,
    } as const;
    try {
        io.checkActive?.();
        const preparingRevision = await io.compareAndSwapControl(plan.controlRevision, members, preparing);
        checkNewControlRevision(plan.controlRevision, preparingRevision);
        const sources = await selectSources(io, plan);
        const intent = await stageGcDeletionIntent(io, plan, preparingRevision, sources);

        io.checkActive?.();
        const deletingRevision = await io.compareAndSwapControl(preparingRevision, members, {
            ...preparing,
            state: "deleting",
        });
        checkNewControlRevision(preparingRevision, deletingRevision);
        const deletions = await deleteAndVerify(io, intent.entries, deletingRevision);
        return await publishResult(io, plan, intent, deletingRevision, deletions);
    } catch (error) {
        return { kind: "interrupted", runId, error };
    }
}

export async function resumeGcBatch(request: GcRunRequest, io: GcCollectorIO): Promise<GcCollectionOutcome> {
    const { remoteId, runId } = request;
    try {
        io.checkActive?.();
        const authority = await io.readAuthority();
        const current = authority.gc;
        if (!authority.revision || !current || current.state === "preparing" || current.state === "manual-recovery") {
            return { kind: "blocked", reason: "run-mismatch" };
        }
        if (current.state !== "open" && (current.runId !== runId || current.owner !== request.owner.deviceId)) {
            return { kind: "blocked", reason: "run-mismatch" };
        }

        const plan = await readGcCollectionPlan(io.readDocument, remoteId, runId);
        if (!ownsPlan(request, plan) || !isOriginalRun(authority, plan)) {
            return { kind: "blocked", reason: "run-mismatch" };
        }
        const intent = await readGcDeletionIntent(io, plan);
        const settled = await readGcSettledDeletions(io, plan, intent);
        if (current.state === "open") {
            requireDeleteOutcome(settled);
            return await verifyOpenResult(io, plan, authority, settled);
        }

        requireDeleteOutcome(sameLockedRun(current, plan));
        const preparingGeneration = parseRevisionIdentifier(intent.preparingRevision)!.generation;
        const currentGeneration = parseRevisionIdentifier(authority.revision)!.generation;
        requireDeleteOutcome(
            current.state === "deleting"
                ? currentGeneration === preparingGeneration + 1
                : currentGeneration > preparingGeneration + 1
        );
        io.checkActive?.();
        const next = await io.compareAndSwapControl(authority.revision, plan.members, {
            ...current,
            state: "reconciling",
        });
        checkNewControlRevision(authority.revision, next);
        const deletions = settled ?? (await reconcileDeletions(io, plan, intent, next));
        return await publishResult(io, plan, intent, next, deletions);
    } catch (error) {
        return { kind: "interrupted", runId, error };
    }
}

export async function cancelGcBatch(request: GcRunRequest, io: GcCollectorIO): Promise<GcCancellationOutcome> {
    const { remoteId, runId } = request;
    try {
        io.checkActive?.();
        const authority = await io.readAuthority();
        const current = authority.gc;
        if (
            !authority.revision ||
            current?.state !== "preparing" ||
            current.runId !== runId ||
            current.owner !== request.owner.deviceId
        ) {
            return { kind: "blocked", reason: "run-mismatch" };
        }
        const plan = await readGcCollectionPlan(io.readDocument, remoteId, runId);
        if (!ownsPlan(request, plan) || !isOriginalRun(authority, plan) || !sameLockedRun(current, plan)) {
            return { kind: "blocked", reason: "run-mismatch" };
        }
        checkNewControlRevision(plan.controlRevision, authority.revision);

        const { completedGeneration, result } = current;
        const previous: GcOpenGenerationControl = {
            state: "open",
            completedGeneration,
            ...(result ? { result } : {}),
        };
        io.checkActive?.();
        const next = await io.compareAndSwapControl(authority.revision, plan.members, previous);
        checkNewControlRevision(authority.revision, next);
        return { kind: "cancelled", runId };
    } catch (error) {
        return { kind: "interrupted", runId, error };
    }
}
