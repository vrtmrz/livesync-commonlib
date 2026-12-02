import { EntryTypes } from "../../common/types.ts";
import { matchesRevisionIdentity, parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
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

export type GcCollectionRequest = {
    readonly remoteId: string;
    readonly owner: Readonly<CollectorOwner>;
    readonly runId: string;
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
          reason: "empty" | "locked" | "membership" | "heads" | "previous-run";
          deviceIds?: readonly string[];
      }
    | { kind: "interrupted"; runId: string; error: unknown };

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
    verifyChunk(id: string, data: string): Promise<boolean>;
    deleteChunks(sources: readonly GcDeletion[]): Promise<readonly unknown[]>;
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

function missingHeads(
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

async function selectSources(io: GcCollectorIO, plan: GcCollectionPlan): Promise<GcDeletion[]> {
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
    return recoverable
        .filter((source) => currentChunkData(current, source) === source.data)
        .map(({ id, rev }) => ({ id, rev }));
}

function requireDeleteOutcome(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The outcome of the CouchDB garbage collection deletion is uncertain.");
    }
}

function acceptedDeletions(sources: readonly GcDeletion[], rows: readonly unknown[]): GcDeletion[] {
    requireDeleteOutcome(Array.isArray(rows) && rows.length === sources.length);
    const expected = new Map(sources.map(({ id, rev }) => [id, parseRevisionIdentifier(rev)]));
    const deletions: GcDeletion[] = [];
    for (const row of rows) {
        requireDeleteOutcome(isRecord(row) && typeof row.id === "string");
        const source = expected.get(row.id);
        requireDeleteOutcome(source);
        expected.delete(row.id);
        if (row.error === "conflict" && row.ok !== true && row.rev === undefined) {
            continue;
        }
        const { rev } = row;
        requireDeleteOutcome(
            row.ok === true &&
                row.error === undefined &&
                typeof rev === "string" &&
                parseRevisionIdentifier(rev)?.generation === source.generation + 1
        );
        deletions.push({ id: row.id, rev });
    }
    return deletions;
}

async function deleteAndVerify(io: GcCollectorIO, sources: readonly GcDeletion[]): Promise<GcDeletion[]> {
    if (sources.length === 0) {
        return [];
    }
    io.checkActive?.();
    const deletions = acceptedDeletions(sources, await io.deleteChunks(sources));
    const current = await chunkRows(io, deletions);
    for (const deletion of deletions) {
        const row = readRow(current, deletion);
        requireDeleteOutcome(row && isRecord(row.value) && row.value.deleted === true && row.doc == null);
    }
    return deletions;
}

function checkNewControlRevision(previous: string, next: string): void {
    const generation = parseRevisionIdentifier(previous)?.generation;
    if (generation === undefined || parseRevisionIdentifier(next)?.generation !== generation + 1) {
        throw new Error("The CouchDB garbage collection control update could not be verified.");
    }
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
    const delayed = missingHeads(await io.readHeads(authority), members, precedingGeneration);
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

        io.checkActive?.();
        const deletingRevision = await io.compareAndSwapControl(preparingRevision, members, {
            ...preparing,
            state: "deleting",
        });
        checkNewControlRevision(preparingRevision, deletingRevision);
        const deletions = await deleteAndVerify(io, sources);

        const generation = precedingGeneration + 1;
        const { control, pages } = buildGcGenerationResult(remoteId, generation, deletions);
        for (const page of pages) {
            io.checkActive?.();
            await io.writeDocument(page);
        }
        await readGcGenerationResult(io.readDocument, remoteId, control);
        io.checkActive?.();
        const openRevision = await io.compareAndSwapControl(deletingRevision, members, control);
        checkNewControlRevision(deletingRevision, openRevision);
        const deletedIds = new Set(deletions.map(({ id }) => id));
        return {
            kind: "completed",
            generation,
            deletions,
            skipped: plan.candidates.filter(({ id }) => !deletedIds.has(id)),
        };
    } catch (error) {
        return { kind: "interrupted", runId, error };
    }
}
