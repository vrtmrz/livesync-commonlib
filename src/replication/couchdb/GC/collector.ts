import type { GcCollectorIO } from "./collector.types.ts";
import { gcMembersWithoutAcknowledgement } from "../../GC/acknowledgement.ts";
import { digestEntries } from "../../GC/protocolDigest.ts";
import { parseRevisionIdentifier } from "../../../pouchdb/revisionIdentity.ts";
import { closeSourceConflicts, selectSources } from "./collector.chunks.ts";
import { deleteAndVerify, reconcileDeletions, requireDeleteOutcome, verifiedRecoveryCopies } from "./collector.deletions.ts";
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
} from "./generation.ts";
import {
    gcRunEvidenceIds,
    readGcDeletionIntent,
    readGcSettledDeletions,
    stageGcDeletionIntent,
    stageGcRunDocument,
    stageGcSettledDeletions,
    type GcDeletionIntent,
} from "./collectorRun.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
} from "./deviceSummaryValidation.ts";
import type {
    CollectorOwner,
    GcRunRequest,
    GcCollectionRequest,
    GcCollectionPlan,
    GcCollectionOutcome,
    GcCancellationOutcome,
} from "../../GC/collection.types.ts";

export type { GcCollectorIO } from "./collector.types.ts";
export type {
    GcRunRequest,
    GcCollectionRequest,
    GcCollectionPlan,
    GcSourceChunk,
    GcCollectionOutcome,
    GcCancellationOutcome,
} from "../../GC/collection.types.ts";

const PLAN_PROTOCOL = "livesync-gc-plan-v1";
/** Bound the serialised plan before publishing it as one control document. */
const MAX_PLAN_BYTES = 1_000_000;
/** Maximum number of candidate revisions in one recoverable control plan. */
export const GC_MAX_COLLECTION_CANDIDATES = 100;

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

export { gcMembersWithoutAcknowledgement } from "../../GC/acknowledgement.ts";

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
        const ready = await closeSourceConflicts(io, sources, deletingRevision);
        const deletions = await deleteAndVerify(
            io,
            intent.entries.filter(({ id }) => ready.has(id)),
            deletingRevision
        );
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
