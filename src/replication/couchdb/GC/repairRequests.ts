import { arrayToChunkedArray } from "octagonal-wheels/collection";
import { digestEntries } from "../../GC/protocolDigest.ts";
import type { DocumentID } from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isPublication, isRecord } from "./deviceSummaryValidation.ts";
import {
    GC_COLLECTION_BATCH_SIZE,
    GC_MAX_COLLECTION_CANDIDATES,
    GC_RUN_DOCUMENT_BYTES,
} from "../../GC/collectionLimits.ts";
import type { GcCollectionPlan } from "../../GC/collection.types.ts";
import { isGcChunkId, type GcDeletion, type GcOpenGenerationControl } from "./generation.ts";
import {
    matchesGcRecoveryOwner,
    readPublishedGcRecovery,
    readRetiredGcRecovery,
    type GcRecoveryCompletion,
    type GcRecoveryIO,
} from "./recoveryCompletion.ts";

const REQUEST_PROTOCOL = "livesync-gc-repair-v1";

type Requester = Pick<DeviceAgreementMember, "deviceId" | "databaseId">;
type RequestContents = Requester & {
    remoteId: string;
    runId: string;
    generation: number;
    resultDigest: string;
    deletions: readonly GcDeletion[];
};
type RequestDocument = RequestContents & { revision: string };
type RequestDocuments = GcRecoveryIO["documents"];
export type GcRepairRestoreRequest = GcDeletion & { runId: string; generation: number };

function requireRequest(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The CouchDB garbage collection repair request could not be verified.");
    }
}

export function gcRepairRequestDocumentId(remoteId: string, { deviceId, databaseId }: Requester): DocumentID {
    requireRequest(isDigest(remoteId) && isNonEmptyString(deviceId) && isNonEmptyString(databaseId));
    return `_local/${REQUEST_PROTOCOL}-${digestEntries([REQUEST_PROTOCOL, remoteId, deviceId, databaseId], [])}` as DocumentID;
}

function requestDigest(scope: RequestContents): string {
    const { remoteId, deviceId, databaseId, runId, generation, resultDigest, deletions } = scope;
    return digestEntries(
        [REQUEST_PROTOCOL, remoteId, deviceId, databaseId, runId, generation, resultDigest],
        deletions.map(({ id, rev }) => [id, rev])
    );
}

function isDeletion(value: unknown): value is GcDeletion {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ["id", "rev"]) &&
        isGcChunkId(value.id) &&
        typeof value.rev === "string" &&
        !!parseRevisionIdentifier(value.rev)
    );
}

async function readRequests(
    documents: Pick<RequestDocuments, "read">,
    remoteId: string,
    requester: Requester
): Promise<RequestDocument | undefined> {
    const id = gcRepairRequestDocumentId(remoteId, requester);
    const value: unknown = await documents.read(id);
    if (value === undefined) {
        return undefined;
    }
    requireRequest(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "_id",
                "_rev",
                "version",
                "remoteId",
                "deviceId",
                "databaseId",
                "runId",
                "generation",
                "resultDigest",
                "deletions",
                "digest",
            ]) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            value.remoteId === remoteId &&
            value.deviceId === requester.deviceId &&
            value.databaseId === requester.databaseId &&
            value.version === 1 &&
            isNonEmptyString(value.runId) &&
            isPublication(value.generation) &&
            isDigest(value.resultDigest) &&
            Array.isArray(value.deletions) &&
            value.deletions.length > 0 &&
            value.deletions.length <= GC_MAX_COLLECTION_CANDIDATES &&
            new TextEncoder().encode(JSON.stringify(value)).byteLength <= GC_RUN_DOCUMENT_BYTES
    );
    const deletions = (value.deletions as unknown[]).map((deletion) => {
        requireRequest(isDeletion(deletion));
        return { id: deletion.id, rev: deletion.rev };
    });
    requireRequest(new Set(deletions.map(({ id: chunkId }) => chunkId)).size === deletions.length);
    const contents = {
        remoteId,
        deviceId: requester.deviceId,
        databaseId: requester.databaseId,
        runId: value.runId,
        generation: value.generation,
        resultDigest: value.resultDigest,
        deletions,
    };
    requireRequest(value.digest === requestDigest(contents));
    return { ...contents, revision: value._rev };
}

function sameCompletion(request: RequestDocument, completion: GcRecoveryCompletion): boolean {
    return (
        request.generation === completion.generation &&
        request.runId === completion.runId &&
        request.resultDigest === completion.resultDigest
    );
}

function requireCurrentRequests(
    request: RequestDocument,
    completion: GcRecoveryCompletion,
    result: ReadonlyMap<string, string>
): void {
    requireRequest(
        sameCompletion(request, completion) && request.deletions.every(({ id, rev }) => result.get(id) === rev)
    );
}

/** Persist the owning enrolment's request before fencing it against retirement on the regular control. */
export async function publishGcRepairRequest(
    io: GcRecoveryIO,
    deletion: GcDeletion,
    initialAuthority?: DeviceAgreementAuthority
): Promise<void> {
    requireRequest(isDeletion(deletion));
    io.checkActive?.();
    const { binding, documents } = io;
    const { remoteId, deviceId, databaseId } = binding;
    const authority = initialAuthority ?? (await io.readAuthority());
    const { gc, revision, members } = authority;
    requireRequest(
        gc?.state === "open" &&
            gc.result &&
            revision &&
            members?.some((member) => matchesGcRecoveryOwner(member, binding))
    );
    const { completion, deletions } = await readPublishedGcRecovery(io, gc);
    const result = new Map(deletions.map(({ id, rev }) => [id, rev]));
    requireRequest(
        completion.members.some((member) => matchesGcRecoveryOwner(member, binding)) &&
            result.get(deletion.id) === deletion.rev
    );
    const previous = await readRequests(documents, remoteId, binding);
    requireRequest(!previous || previous.generation <= completion.generation);
    if (previous?.generation === completion.generation) {
        requireCurrentRequests(previous, completion, result);
    }
    const current = previous?.generation === completion.generation ? previous.deletions : [];
    if (!current.some(({ id }) => id === deletion.id)) {
        const contents = {
            remoteId,
            deviceId,
            databaseId,
            runId: completion.runId,
            generation: completion.generation,
            resultDigest: completion.resultDigest,
            deletions: [...current, deletion],
        };
        requireRequest(contents.deletions.length <= GC_MAX_COLLECTION_CANDIDATES);
        const id = gcRepairRequestDocumentId(remoteId, binding);
        const doc = {
            _id: id,
            ...(previous ? { _rev: previous.revision } : {}),
            version: 1,
            ...contents,
            digest: requestDigest(contents),
        };
        const prepared = await documents.prepare(doc);
        requireRequest(prepared.bytes <= GC_RUN_DOCUMENT_BYTES);
        io.checkActive?.();
        const write = await prepared.write();
        requireRequest(write.ok && write.id === id && isNonEmptyString(write.rev));
        const saved = await readRequests(documents, remoteId, binding);
        requireRequest(saved && saved.revision === write.rev && requestDigest(saved) === requestDigest(contents));
    }
    await writeGcRecoveryControl(io, revision, members, gc);
}

export async function writeGcRecoveryControl(
    io: Pick<GcRecoveryIO, "compareAndSwapControl" | "readAuthority" | "checkActive">,
    revision: string,
    members: readonly DeviceAgreementMember[],
    control: GcOpenGenerationControl
): Promise<void> {
    const generation = parseRevisionIdentifier(revision)?.generation;
    requireRequest(generation !== undefined);
    io.checkActive?.();
    const next = await io.compareAndSwapControl(revision, members, control);
    requireRequest(parseRevisionIdentifier(next)?.generation === generation + 1);
    const checked = await io.readAuthority();
    requireRequest(
        checked.revision === next &&
            checked.gc?.state === "open" &&
            checked.gc.completedGeneration === control.completedGeneration &&
            checked.gc.result?.digest === control.result?.digest &&
            checked.gc.result?.pageCount === control.result?.pageCount &&
            checked.gc.result?.deletionCount === control.result?.deletionCount
    );
}

export async function readGcRepairRequests(
    documents: Pick<RequestDocuments, "read">,
    completion: GcRecoveryCompletion,
    deletions: readonly GcDeletion[]
): Promise<readonly GcDeletion[]> {
    const records = await readRepairRequestRecords(documents, completion, deletions);
    const requested = new Map<string, GcDeletion>();
    for (const record of records) {
        if (record.generation < completion.generation) {
            continue;
        }
        for (const deletion of record.deletions) {
            requested.set(deletion.id, deletion);
        }
    }
    return [...requested.values()];
}

async function readRepairRequestRecords(
    documents: Pick<RequestDocuments, "read">,
    completion: GcRecoveryCompletion,
    deletions: readonly GcDeletion[]
): Promise<readonly RequestDocument[]> {
    const result = new Map(deletions.map(({ id, rev }) => [id, rev]));
    const records: RequestDocument[] = [];
    for (const member of completion.members) {
        const record = await readRequests(documents, completion.remoteId, member);
        if (!record) {
            continue;
        }
        if (record.generation >= completion.generation) {
            requireCurrentRequests(record, completion, result);
        }
        records.push(record);
    }
    return records;
}

/** Settle only authenticated request revisions whose exact deletions are live or restored. */
export async function settleGcRepairRequests(
    io: GcRecoveryIO,
    completion: GcRecoveryCompletion,
    plan: GcCollectionPlan,
    deletions: readonly GcDeletion[],
    phase: "published" | "retired",
    restore?: (request: GcRepairRestoreRequest) => Promise<void>
): Promise<boolean> {
    const records = await readRepairRequestRecords(io.documents, completion, deletions);
    if (records.some((record) => record.generation < completion.generation)) {
        return false;
    }
    if (records.length === 0) {
        return true;
    }
    const requested = new Map<string, GcDeletion>();
    for (const record of records) {
        for (const deletion of record.deletions) {
            requested.set(deletion.id, deletion);
        }
    }
    const requestedDeletions = [...requested.values()];
    try {
        await io.verifyLive(requestedDeletions);
    } catch {
        const restoreRequest = restore ?? io.restoreRepairRequest;
        if (!matchesGcRecoveryOwner(completion.owner, io.binding) || !restoreRequest) {
            return false;
        }
        const sourceById = new Map(plan.candidates.map((source) => [source.id, source]));
        const sources = requestedDeletions.flatMap((deletion) => {
            const source = sourceById.get(deletion.id);
            return source ? [{ source, deletion }] : [];
        });
        for (const page of arrayToChunkedArray(sources, GC_COLLECTION_BATCH_SIZE)) {
            let retained: ReadonlyMap<string, string>;
            try {
                retained = await io.recovery.readRetainedChunks(
                    plan,
                    page.map(({ source }) => source)
                );
            } catch {
                return false;
            }
            for (const { deletion } of page) {
                if (!retained.has(deletion.id)) {
                    continue;
                }
                io.checkActive?.();
                try {
                    await restoreRequest({ ...deletion, generation: completion.generation, runId: completion.runId });
                } catch {
                    // Continue with independent items and then verify the whole snapshot.
                }
            }
        }
        try {
            await io.verifyLive(requestedDeletions);
        } catch {
            return false;
        }
    }

    if (phase === "published") {
        return true;
    }
    for (const record of records) {
        io.checkActive?.();
        try {
            await io.documents.remove(gcRepairRequestDocumentId(completion.remoteId, record), record.revision);
        } catch {
            // A changed or uncertain request revision remains a cleanup barrier.
            return false;
        }
    }
    return true;
}

/** The original holder services durable requests without waiting for the requester to reconnect. */
export async function serviceGcRepairRequests(
    io: GcRecoveryIO,
    restore: (request: GcRepairRestoreRequest) => Promise<void>,
    initialAuthority?: DeviceAgreementAuthority
): Promise<void> {
    io.checkActive?.();
    const retained = await io.recovery.read();
    if (!retained) {
        return;
    }
    const authority = initialAuthority ?? (await io.readAuthority());
    if (authority.gc?.state !== "open" || authority.gc.completedGeneration !== retained.generation) {
        return;
    }
    const published = authority.gc.result
        ? await readPublishedGcRecovery(io, authority.gc)
        : await readRetiredGcRecovery(io, io.binding.remoteId, retained.generation);
    const { completion, plan, deletions } = published;
    requireRequest(
        matchesGcRecoveryOwner(completion.owner, io.binding) &&
            retained.runId === completion.runId &&
            retained.resultDigest === completion.resultDigest
    );
    await settleGcRepairRequests(
        io,
        completion,
        plan,
        deletions,
        authority.gc.result ? "published" : "retired",
        restore
    );
}
