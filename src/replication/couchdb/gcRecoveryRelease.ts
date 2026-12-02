import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import { gcCollectionRunDocumentIds, gcMembersWithoutAcknowledgement, type GcCollectionPlan } from "./gcCollector.ts";
import { gcResultPageId, type GcDeletion, type GcOpenGenerationControl } from "./gcGeneration.ts";
import {
    matchesGcRecoveryOwner,
    readGcRecoveryCompletion,
    readPublishedGcRecovery,
    readRetiredGcRecovery,
    removeGcRecoveryCompletion,
    type GcRecoveryCompletion,
    type GcRecoveryIO,
} from "./gcRecoveryCompletion.ts";
import { readGcRepairRequests, settleGcRepairRequests, writeGcRecoveryControl } from "./gcRepairRequests.ts";
import { readGcRecoveryReleaseReceipt, writeGcRecoveryReleaseReceipt } from "./gcRecoveryReleaseReceipt.ts";

export type GcRecoverySettlement = (evidence: {
    authority: DeviceAgreementAuthority;
    plan: GcCollectionPlan;
    deletions: readonly GcDeletion[];
    heads: readonly DeviceSyncSummaryParticipant[];
}) => Promise<boolean>;

function effectiveMembers(authority: DeviceAgreementAuthority): readonly DeviceAgreementMember[] | undefined {
    const { members, deviceIds } = authority;
    const ids = new Set(deviceIds);
    if (
        !members ||
        ids.size !== deviceIds.length ||
        ids.size !== members.length ||
        new Set(members.map(({ deviceId }) => deviceId)).size !== ids.size ||
        !members.every(({ deviceId }) => ids.has(deviceId))
    ) {
        return undefined;
    }
    return members;
}

export async function isGcRecoveryReleased(
    io: Pick<GcRecoveryIO, "binding" | "documents" | "recovery">,
    { gc }: DeviceAgreementAuthority
): Promise<boolean> {
    if (gc && (gc.state !== "open" || gc.result)) {
        return false;
    }
    const generation = gc?.completedGeneration ?? 0;
    if (generation > 0 && (await readGcRecoveryCompletion(io.documents, io.binding.remoteId, generation))) {
        return false;
    }
    return !(await io.recovery.read());
}

export async function pruneGcReleasedLocalRecovery(
    io: Pick<GcRecoveryIO, "binding" | "documents" | "recovery" | "readAuthority" | "checkActive">,
    initialAuthority?: DeviceAgreementAuthority
): Promise<void> {
    const retained = await io.recovery.read();
    if (!retained?.resultDigest) {
        return;
    }
    const { gc } = initialAuthority ?? (await io.readAuthority());
    if (
        !gc ||
        gc.completedGeneration < retained.generation ||
        (gc.completedGeneration === retained.generation && gc.result)
    ) {
        return;
    }
    const receipt = await readGcRecoveryReleaseReceipt(io.documents, io.binding.remoteId, io.binding);
    if (
        !receipt ||
        receipt.generation !== retained.generation ||
        receipt.runId !== retained.runId ||
        receipt.resultDigest !== retained.resultDigest
    ) {
        return;
    }
    io.checkActive?.();
    await io.recovery.release(receipt);
}

async function repairsSettled(
    io: GcRecoveryIO,
    completion: GcRecoveryCompletion,
    deletions: readonly GcDeletion[]
): Promise<boolean> {
    const requests = await readGcRepairRequests(io.documents, completion, deletions);
    if (requests.length === 0) {
        return true;
    }
    try {
        await io.verifyLive(requests);
        return true;
    } catch {
        return false;
    }
}

async function removeObsoleteDocument(io: GcRecoveryIO, id: string): Promise<void> {
    const doc = await io.documents.read(id);
    if (doc) {
        io.checkActive?.();
        await io.documents.remove(id, doc._rev);
    }
}

async function removeReleasedRun(io: GcRecoveryIO, completion: GcRecoveryCompletion): Promise<void> {
    const { remoteId, generation, runId, pageCount } = completion;
    // This receipt commits only after all request revisions observed before retirement were verified.
    await writeGcRecoveryReleaseReceipt(io.documents, completion, io.checkActive);
    for (let index = 0; index < pageCount; index++) {
        await removeObsoleteDocument(io, gcResultPageId(remoteId, generation, index));
    }
    for (const id of gcCollectionRunDocumentIds(remoteId, runId)) {
        await removeObsoleteDocument(io, id);
    }
    if (matchesGcRecoveryOwner(completion.owner, io.binding)) {
        io.checkActive?.();
        await io.recovery.release(completion);
    }
    io.checkActive?.();
    await removeGcRecoveryCompletion(io.documents, completion);
}

/** Keep recovery data until member acknowledgements, known requests, and retired live references verify. */
export async function releaseGcRecovery(
    io: GcRecoveryIO,
    settlement?: GcRecoverySettlement,
    initialAuthority?: DeviceAgreementAuthority
): Promise<boolean> {
    io.checkActive?.();
    const authority = initialAuthority ?? (await io.readAuthority());
    const { gc, revision } = authority;
    const members = effectiveMembers(authority);
    if (gc?.state !== "open" || !revision || !members?.some((member) => matchesGcRecoveryOwner(member, io.binding))) {
        return false;
    }
    if (gc.completedGeneration === 0) {
        return await isGcRecoveryReleased(io, authority);
    }
    const completion = await readGcRecoveryCompletion(io.documents, io.binding.remoteId, gc.completedGeneration);
    if (!completion) {
        await pruneGcReleasedLocalRecovery(io, authority);
        return !gc.result && !(await io.recovery.read());
    }

    if (gc.result) {
        if (!settlement && !io.verifyRetiredLiveMetadataReferences) {
            return false;
        }
        const heads = await io.readHeads(authority);
        if (gcMembersWithoutAcknowledgement(heads, members, gc.completedGeneration).length > 0) {
            return false;
        }
        const { plan, deletions } = await readPublishedGcRecovery(io, gc);
        if (
            settlement &&
            (await settlement(structuredClone({ authority, plan, deletions, heads }))) !== true
        ) {
            return false;
        }
        if (!(await repairsSettled(io, completion, deletions))) {
            return false;
        }
        const retired: GcOpenGenerationControl = { state: "open", completedGeneration: gc.completedGeneration };
        // A concurrent request's control revision advance makes this snapshot stale.
        await writeGcRecoveryControl(io, revision, members, retired);
    } else {
        const current = await io.readAuthority();
        if (
            current.gc?.state !== "open" ||
            current.gc.result ||
            current.gc.completedGeneration !== completion.generation
        ) {
            return false;
        }
    }

    const receipt = await readGcRecoveryReleaseReceipt(io.documents, completion.remoteId, completion.owner);
    if (
        receipt &&
        receipt.remoteId === completion.remoteId &&
        receipt.deviceId === completion.owner.deviceId &&
        receipt.databaseId === completion.owner.databaseId &&
        receipt.generation === completion.generation &&
        receipt.runId === completion.runId &&
        receipt.resultDigest === completion.resultDigest
    ) {
        // The receipt is the durable commit point for a cleanup interrupted after its first deletion.
        await removeReleasedRun(io, completion);
        return (await readGcRecoveryCompletion(io.documents, completion.remoteId, completion.generation)) === undefined;
    }

    const { completion: retiredCompletion, plan, deletions } = await readRetiredGcRecovery(
        io,
        completion.remoteId,
        completion.generation
    );
    // The retained pages and body copies remain available until this current remote check succeeds.
    if (
        io.verifyRetiredLiveMetadataReferences &&
        (await io.verifyRetiredLiveMetadataReferences(retiredCompletion, deletions)) !== true
    ) {
        return false;
    }
    if (!(await settleGcRepairRequests(io, completion, plan, deletions, "retired"))) {
        return false;
    }
    await removeReleasedRun(io, completion);
    return (await readGcRecoveryCompletion(io.documents, completion.remoteId, completion.generation)) === undefined;
}
