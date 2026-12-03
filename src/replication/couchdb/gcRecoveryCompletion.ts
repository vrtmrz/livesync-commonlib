import type { DocumentID } from "@lib/common/types.ts";
import {
    decodeAgreementMembers,
    type DeviceAgreementAuthority,
    type DeviceAgreementMember,
} from "./deviceAgreementAuthority.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isPublication, isRecord } from "./deviceSummaryValidation.ts";
import { readGcCollectionPlan, type GcCollectionPlan } from "./gcCollector.ts";
import type { createGcCollectorRecoveryStore } from "./gcCollectorRecovery.ts";
import {
    decodeGcGenerationControl,
    gcResultPageId,
    readGcGenerationResult,
    type GcDeletion,
    type GcOpenGenerationControl,
} from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import type { createVaultRemoteLocalDocuments } from "./remoteLocalDocument.ts";

const COMPLETION_PROTOCOL = "livesync-gc-completion-v1";
const MAX_COMPLETION_BYTES = 1_000_000;
type Owner = Pick<DeviceAgreementMember, "deviceId" | "databaseId">;
type RecoveryDocuments = Pick<ReturnType<typeof createVaultRemoteLocalDocuments>, "read" | "prepare" | "remove">;
type CompletionScope = {
    remoteId: string;
    runId: string;
    generation: number;
    resultDigest: string;
    pageCount: number;
    owner: Owner;
    members: readonly Owner[];
};
export type GcRecoveryCompletion = CompletionScope & { revision: string };

export interface GcRecoveryIO {
    binding: GcLocalBinding;
    documents: RecoveryDocuments;
    recovery: ReturnType<typeof createGcCollectorRecoveryStore>;
    readAuthority(): Promise<DeviceAgreementAuthority>;
    readHeads(authority: DeviceAgreementAuthority): Promise<readonly DeviceSyncSummaryParticipant[]>;
    compareAndSwapControl(
        expectedRevision: string,
        members: readonly DeviceAgreementMember[],
        control: GcOpenGenerationControl
    ): Promise<string>;
    verifyRetiredLiveMetadataReferences?(
        completion: GcRecoveryCompletion,
        deletions: readonly GcDeletion[]
    ): Promise<boolean>;
    verifyLive(deletions: readonly GcDeletion[]): Promise<void>;
    restoreRepairRequest?(request: GcDeletion & { runId: string; generation: number }): Promise<void>;
    checkActive?(): void;
}

function requireCompletion(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection completion could not be verified.");
    }
}

function completionId(remoteId: string, generation: number): DocumentID {
    requireCompletion(isDigest(remoteId) && isPublication(generation));
    return `_local/${COMPLETION_PROTOCOL}-${digestEntries([COMPLETION_PROTOCOL, remoteId, generation], [])}` as DocumentID;
}

function canonicalOwner({ deviceId, databaseId }: Owner): Owner {
    return { deviceId, databaseId };
}

export function matchesGcRecoveryOwner(left: Owner, right: Owner): boolean {
    return left.deviceId === right.deviceId && left.databaseId === right.databaseId;
}

function scopeDigest(scope: CompletionScope): string {
    const { remoteId, runId, generation, resultDigest, pageCount, owner, members } = scope;
    return digestEntries(
        [COMPLETION_PROTOCOL, remoteId, runId, generation, resultDigest, pageCount, owner.deviceId, owner.databaseId],
        members.map(({ deviceId, databaseId }) => [deviceId, databaseId])
    );
}

export async function readGcRecoveryCompletion(
    documents: Pick<RecoveryDocuments, "read">,
    remoteId: string,
    generation: number
): Promise<GcRecoveryCompletion | undefined> {
    const id = completionId(remoteId, generation);
    const value: unknown = await documents.read(id);
    if (value === undefined) {
        return undefined;
    }
    requireCompletion(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "_id",
                "_rev",
                "version",
                "remoteId",
                "runId",
                "generation",
                "resultDigest",
                "pageCount",
                "owner",
                "members",
                "digest",
            ]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            value.remoteId === remoteId &&
            value.generation === generation &&
            isNonEmptyString(value.runId) &&
            isDigest(value.resultDigest) &&
            isPublication(value.pageCount) &&
            value.pageCount <= 128 &&
            isRecord(value.owner) &&
            hasOnlyKeys(value.owner, ["deviceId", "databaseId"]) &&
            isNonEmptyString(value.owner.deviceId) &&
            isNonEmptyString(value.owner.databaseId)
    );
    const members = decodeAgreementMembers(value.members);
    const owner = { deviceId: value.owner.deviceId, databaseId: value.owner.databaseId };
    requireCompletion(members.every(({ floor }) => floor === undefined));
    requireCompletion(members.some((member) => matchesGcRecoveryOwner(member, owner)));
    const scope = {
        remoteId,
        generation,
        runId: value.runId,
        resultDigest: value.resultDigest,
        pageCount: value.pageCount,
        owner,
        members,
    };
    requireCompletion(value.digest === scopeDigest(scope));
    return { ...scope, revision: value._rev };
}

/** The private completion record is immutable and must be readable before the control publishes its result. */
export async function stageGcRecoveryCompletion(
    documents: Pick<RecoveryDocuments, "read" | "prepare">,
    plan: GcCollectionPlan,
    control: GcOpenGenerationControl,
    checkActive?: () => void
): Promise<void> {
    const { remoteId, runId, precedingGeneration } = plan;
    const { completedGeneration: generation, result } = control;
    requireCompletion(result && generation === precedingGeneration + 1);
    const id = completionId(remoteId, generation);
    const scope = {
        remoteId,
        runId,
        generation,
        resultDigest: result.digest,
        pageCount: result.pageCount,
        owner: canonicalOwner(plan.owner),
        members: decodeAgreementMembers(plan.members).map(canonicalOwner),
    };
    const digest = scopeDigest(scope);
    const existing = await readGcRecoveryCompletion(documents, remoteId, generation);
    if (existing) {
        requireCompletion(digest === scopeDigest(existing));
        return;
    }
    const document = { _id: id, version: 1, ...scope, digest };
    const prepared = await documents.prepare(document);
    requireCompletion(prepared.bytes <= MAX_COMPLETION_BYTES);
    checkActive?.();
    await prepared.write();
    const confirmed = await readGcRecoveryCompletion(documents, remoteId, generation);
    requireCompletion(confirmed && digest === scopeDigest(confirmed));
}

export async function removeGcRecoveryCompletion(
    documents: Pick<RecoveryDocuments, "remove">,
    completion: GcRecoveryCompletion
): Promise<void> {
    await documents.remove(completionId(completion.remoteId, completion.generation), completion.revision);
}

export async function readPublishedGcRecovery(
    io: Pick<GcRecoveryIO, "binding" | "documents">,
    control: GcOpenGenerationControl
) {
    const { remoteId } = io.binding;
    const { completedGeneration: generation, result } = control;
    requireCompletion(result);
    const completion = await readGcRecoveryCompletion(io.documents, remoteId, generation);
    requireCompletion(
        completion && result.digest === completion.resultDigest && result.pageCount === completion.pageCount
    );
    return readCompletedCollection(io.documents.read, remoteId, control, completion);
}

async function readCompletedCollection(
    read: RecoveryDocuments["read"],
    remoteId: string,
    control: GcOpenGenerationControl,
    completion: GcRecoveryCompletion
) {
    const [plan, deletions] = await Promise.all([
        readGcCollectionPlan(read, remoteId, completion.runId),
        readGcGenerationResult(read, remoteId, control),
    ]);
    requirePublishedPlan(plan, completion);
    return { completion, plan, deletions };
}

function requirePublishedPlan(plan: GcCollectionPlan, completion: GcRecoveryCompletion): void {
    requireCompletion(
        plan.precedingGeneration + 1 === completion.generation &&
            matchesGcRecoveryOwner(plan.owner, completion.owner) &&
            plan.members.length === completion.members.length &&
            plan.members.every((member, index) => matchesGcRecoveryOwner(member, completion.members[index]))
    );
}

/** Read the immutable generation result after control retirement while cleanup still retains its pages. */
export async function readRetiredGcRecovery(io: Pick<GcRecoveryIO, "documents">, remoteId: string, generation: number) {
    const completion = await readGcRecoveryCompletion(io.documents, remoteId, generation);
    requireCompletion(completion);
    const firstPage: unknown = await io.documents.read(gcResultPageId(remoteId, generation, 0));
    requireCompletion(isRecord(firstPage) && isRecord(firstPage.result));
    const control = decodeGcGenerationControl({
        state: "open",
        completedGeneration: generation,
        result: firstPage.result,
    });
    requireCompletion(
        control.state === "open" &&
            control.result &&
            control.result.digest === completion.resultDigest &&
            control.result.pageCount === completion.pageCount
    );
    return readCompletedCollection(io.documents.read, remoteId, control, completion);
}
