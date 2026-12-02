import type { DocumentID } from "@lib/common/types.ts";
import type { DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isPublication, isRecord } from "./deviceSummaryValidation.ts";
import type { GcRecoveryCompletion, GcRecoveryIO } from "./gcRecoveryCompletion.ts";

const RELEASE_PROTOCOL = "livesync-gc-release-v1";
const MAX_RECEIPT_BYTES = 1_000_000;

type Owner = Pick<DeviceAgreementMember, "deviceId" | "databaseId">;
type ReleaseReceipt = Pick<GcRecoveryCompletion, "remoteId" | "generation" | "runId" | "resultDigest"> & Owner;
type ReceiptDocuments = GcRecoveryIO["documents"];

function requireReceipt(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection release receipt could not be verified.");
    }
}

function receiptId(remoteId: string, { deviceId, databaseId }: Owner): DocumentID {
    return `_local/${RELEASE_PROTOCOL}-${digestEntries([RELEASE_PROTOCOL, remoteId, deviceId, databaseId], [])}` as DocumentID;
}

function receiptDigest({ remoteId, deviceId, databaseId, generation, runId, resultDigest }: ReleaseReceipt): string {
    return digestEntries([RELEASE_PROTOCOL, remoteId, deviceId, databaseId, generation, runId, resultDigest], []);
}

export async function readGcRecoveryReleaseReceipt(
    documents: Pick<ReceiptDocuments, "read">,
    remoteId: string,
    owner: Owner
): Promise<(ReleaseReceipt & { revision: string }) | undefined> {
    const id = receiptId(remoteId, owner);
    const value: unknown = await documents.read(id);
    if (value === undefined) {
        return undefined;
    }
    requireReceipt(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "_id",
                "_rev",
                "version",
                "remoteId",
                "deviceId",
                "databaseId",
                "generation",
                "runId",
                "resultDigest",
                "digest",
            ]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            value.remoteId === remoteId &&
            value.deviceId === owner.deviceId &&
            value.databaseId === owner.databaseId &&
            isPublication(value.generation) &&
            isNonEmptyString(value.runId) &&
            isDigest(value.resultDigest)
    );
    const receipt = {
        remoteId,
        deviceId: owner.deviceId,
        databaseId: owner.databaseId,
        generation: value.generation,
        runId: value.runId,
        resultDigest: value.resultDigest,
    };
    requireReceipt(value.digest === receiptDigest(receipt));
    return { ...receipt, revision: value._rev };
}

/** A retired generation authorises eventual removal only of the original holder's exact local copy. */
export async function writeGcRecoveryReleaseReceipt(
    documents: Pick<ReceiptDocuments, "read" | "prepare">,
    completion: GcRecoveryCompletion,
    checkActive?: () => void
): Promise<void> {
    const { remoteId, owner, generation, runId, resultDigest } = completion;
    const id = receiptId(remoteId, owner);
    const receipt = { remoteId, ...owner, generation, runId, resultDigest };
    const digest = receiptDigest(receipt);
    const previous = await readGcRecoveryReleaseReceipt(documents, remoteId, owner);
    if (previous && previous.generation >= generation) {
        requireReceipt(previous.generation > generation || receiptDigest(previous) === digest);
        return;
    }
    const document = {
        _id: id,
        ...(previous ? { _rev: previous.revision } : {}),
        version: 1,
        ...receipt,
        digest,
    };
    const prepared = await documents.prepare(document);
    requireReceipt(prepared.bytes <= MAX_RECEIPT_BYTES);
    checkActive?.();
    const written = await prepared.write();
    requireReceipt(written.ok && written.id === id);
    const confirmed = await readGcRecoveryReleaseReceipt(documents, remoteId, owner);
    requireReceipt(confirmed && confirmed.revision === written.rev && receiptDigest(confirmed) === digest);
}
