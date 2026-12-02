import type PouchDB from "pouchdb-core";
import type { DatabaseEntry, DocumentID } from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { GC_MAX_COLLECTION_CANDIDATES, type GcCollectionPlan, type GcSourceChunk } from "./gcCollector.ts";
import { isGcChunkId, type GcDeletion } from "./gcGeneration.ts";
import type { GcLocalBinding } from "./gcGenerationState.ts";
import { hasOnlyKeys, isDigest, isNonEmptyString, isPublication, isRecord } from "./deviceSummaryValidation.ts";

const MAX_RECOVERY_BYTES = 1024 * 1024;
const documentFields = [
    "_id",
    "_rev",
    "version",
    "runId",
    "generation",
    "remoteId",
    "deviceId",
    "databaseId",
    "chunks",
    "resultDigest",
];

type RecoveryDatabase = Pick<PouchDB.Database<DatabaseEntry>, "get" | "put" | "remove">;
type RecoveryIdentity = GcLocalBinding & { runId: string; generation: number };
type RecoveryCompletion = { runId: string; generation: number; resultDigest: string };
type VerifyChunk = (id: DocumentID, data: string) => Promise<boolean>;
type RecoveryDocument = DatabaseEntry &
    RecoveryIdentity & {
        version: 1;
        chunks: GcSourceChunk[];
        resultDigest?: string;
    };

function requireRecovery(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The collector's retained Chunk bodies could not be verified.");
    }
}

function recoveryDocumentId(remoteId: string): DocumentID {
    requireRecovery(isDigest(remoteId));
    return `_local/livesync-gc-recovery-v1-${remoteId}` as DocumentID;
}

function bodyMatchesOwner(value: Record<string, unknown>, binding: GcLocalBinding): boolean {
    return (
        value.remoteId === binding.remoteId &&
        value.deviceId === binding.deviceId &&
        value.databaseId === binding.databaseId
    );
}

function validChunk(value: unknown): value is GcSourceChunk {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ["id", "rev", "data"]) &&
        isGcChunkId(value.id) &&
        parseRevisionIdentifier(value.rev) !== undefined &&
        typeof value.data === "string"
    );
}

function readChunks(value: unknown): GcSourceChunk[] {
    requireRecovery(Array.isArray(value) && value.length > 0 && value.length <= GC_MAX_COLLECTION_CANDIDATES);
    const chunks: GcSourceChunk[] = [];
    const seen = new Set<string>();
    for (const chunk of value as unknown[]) {
        requireRecovery(validChunk(chunk) && !seen.has(chunk.id));
        seen.add(chunk.id);
        chunks.push(chunk);
    }
    return chunks;
}

function makeRecoveryCopy(identity: RecoveryIdentity, eligible: readonly GcSourceChunk[]): RecoveryDocument {
    const document: RecoveryDocument = {
        _id: recoveryDocumentId(identity.remoteId),
        version: 1,
        ...identity,
        chunks: [],
    };
    const encoder = new TextEncoder();
    // Reserve space to bind the completed result before publishing the open control.
    let bytes = encoder.encode(JSON.stringify({ ...document, resultDigest: "0".repeat(64) })).byteLength;
    const seen = new Set<string>();
    for (const chunk of eligible) {
        requireRecovery(validChunk(chunk) && !seen.has(chunk.id));
        seen.add(chunk.id);
        const size = encoder.encode(JSON.stringify(chunk)).byteLength + (document.chunks.length ? 1 : 0);
        if (bytes + size <= MAX_RECOVERY_BYTES) {
            document.chunks.push(chunk);
            bytes += size;
        }
    }
    return document;
}

/** One private batch in the collector's physical PouchDB, outside normal replication and revision compaction. */
export function createGcCollectorRecoveryStore(
    db: RecoveryDatabase,
    binding: GcLocalBinding,
    verifyChunk: VerifyChunk
) {
    const id = recoveryDocumentId(binding.remoteId);

    async function read() {
        let value: unknown;
        try {
            value = await db.get(id);
        } catch (error) {
            if (isRecord(error) && error.name === "not_found" && error.status === 404) {
                return undefined;
            }
            throw error;
        }
        requireRecovery(
            isRecord(value) &&
                hasOnlyKeys(value, documentFields) &&
                value._id === id &&
                isNonEmptyString(value._rev) &&
                value.version === 1 &&
                bodyMatchesOwner(value, binding) &&
                isNonEmptyString(value.runId) &&
                isPublication(value.generation) &&
                (value.resultDigest === undefined || isDigest(value.resultDigest))
        );
        const chunks = readChunks(value.chunks);
        const { _rev: revision, ...body } = value;
        requireRecovery(new TextEncoder().encode(JSON.stringify(body)).byteLength <= MAX_RECOVERY_BYTES);
        return {
            runId: value.runId,
            generation: value.generation,
            resultDigest: value.resultDigest,
            revision,
            chunks,
        };
    }

    async function removeRetained(retained: NonNullable<Awaited<ReturnType<typeof read>>>): Promise<void> {
        const removed = await db.remove(id, retained.revision);
        requireRecovery(removed.ok && removed.id === id);
        const remaining = await read();
        requireRecovery(remaining?.runId !== retained.runId || remaining.generation !== retained.generation);
    }

    return {
        read,
        async readRetainedChunks(
            plan: GcCollectionPlan,
            sources: readonly GcDeletion[]
        ): Promise<ReadonlyMap<string, string>> {
            const generation = plan.precedingGeneration + 1;
            requireRecovery(
                bodyMatchesOwner({ ...plan.owner, remoteId: plan.remoteId }, binding) &&
                    isPublication(generation) &&
                    sources.length <= GC_MAX_COLLECTION_CANDIDATES
            );
            const retained = await read();
            const verified = new Map<string, string>();
            if (!retained || retained.runId !== plan.runId || retained.generation !== generation) {
                return verified;
            }
            const planned = new Map(plan.candidates.map(({ id, rev }) => [id, rev]));
            const requested = new Map(sources.map(({ id, rev }) => [id, rev]));
            for (const { id, rev, data } of retained.chunks) {
                if (
                    planned.get(id) === rev &&
                    requested.get(id) === rev &&
                    (await verifyChunk(id as DocumentID, data))
                ) {
                    verified.set(id, data);
                }
            }
            return verified;
        },
        async retain(plan: GcCollectionPlan, eligible: readonly GcSourceChunk[]): Promise<ReadonlyMap<string, string>> {
            const generation = plan.precedingGeneration + 1;
            requireRecovery(
                plan.remoteId === binding.remoteId &&
                    bodyMatchesOwner({ ...plan.owner, remoteId: plan.remoteId }, binding) &&
                    isNonEmptyString(plan.runId) &&
                    isPublication(generation) &&
                    eligible.length <= GC_MAX_COLLECTION_CANDIDATES
            );
            const planned = new Map(plan.candidates.map(({ id, rev }) => [id, rev]));
            requireRecovery(eligible.every(({ id, rev }) => planned.get(id) === rev));
            const document = makeRecoveryCopy({ ...binding, runId: plan.runId, generation }, eligible);
            if (document.chunks.length === 0) {
                return new Map();
            }

            // A create-only PUT cannot overwrite a prior or competing run's recovery source.
            const write = await db.put(document);
            requireRecovery(write.ok && write.id === id && isNonEmptyString(write.rev));
            const retained = await read();
            requireRecovery(
                retained &&
                    retained.revision === write.rev &&
                    retained.runId === plan.runId &&
                    retained.generation === generation &&
                    retained.chunks.length === document.chunks.length
            );
            const verified = new Map<string, string>();
            for (const [index, chunk] of retained.chunks.entries()) {
                const expected = document.chunks[index];
                requireRecovery(
                    expected.id === chunk.id &&
                        expected.rev === chunk.rev &&
                        expected.data === chunk.data &&
                        (await verifyChunk(chunk.id as DocumentID, chunk.data))
                );
                verified.set(chunk.id, chunk.data);
            }
            return verified;
        },
        async bindResult(runId: string, generation: number, resultDigest: string): Promise<void> {
            requireRecovery(isDigest(resultDigest));
            const retained = await read();
            requireRecovery(
                retained &&
                    retained.runId === runId &&
                    retained.generation === generation &&
                    (retained.resultDigest === undefined || retained.resultDigest === resultDigest)
            );
            if (retained.resultDigest === resultDigest) {
                return;
            }
            const write = await db.put({
                _id: id,
                _rev: retained.revision,
                version: 1,
                ...binding,
                runId,
                generation,
                chunks: retained.chunks,
                resultDigest,
            } satisfies RecoveryDocument);
            const stored = await read();
            requireRecovery(
                write.ok &&
                    write.id === id &&
                    stored?.revision === write.rev &&
                    stored.runId === runId &&
                    stored.generation === generation &&
                    stored.resultDigest === resultDigest
            );
        },
        async release({ runId, generation, resultDigest }: RecoveryCompletion): Promise<void> {
            const retained = await read();
            if (!retained || retained.runId !== runId || retained.generation !== generation) {
                return;
            }
            requireRecovery(isDigest(resultDigest) && retained.resultDigest === resultDigest);
            await removeRetained(retained);
        },
        async releaseUnbound({
            runId,
            generation,
            revision,
        }: Pick<RecoveryCompletion, "runId" | "generation"> & { revision: string }): Promise<void> {
            const retained = await read();
            if (!retained) {
                return;
            }
            requireRecovery(
                retained.runId === runId &&
                    retained.generation === generation &&
                    retained.revision === revision &&
                    retained.resultDigest === undefined
            );
            await removeRetained(retained);
        },
    };
}
