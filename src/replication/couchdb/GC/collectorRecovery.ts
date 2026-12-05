import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import type PouchDB from "pouchdb-core";
import type { DatabaseEntry, DocumentID } from "@lib/common/types.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { GC_MAX_COLLECTION_CANDIDATES } from "../../GC/collectionLimits.ts";
import type { GcCollectionPlan, GcSourceChunk } from "../../GC/collection.types.ts";
import type { GcLocalBinding } from "../../GC/localBinding.ts";
import { isGcChunkId, type GcDeletion } from "./generation.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
} from "./deviceSummaryValidation.ts";

const TARGET_PART_BYTES = 1024 * 1024;
const partTokenPattern = /^[a-f0-9]{32}$/;
const encoder = new TextEncoder();
const ownerFields = ["_id", "_rev", "version", "runId", "generation", "remoteId", "deviceId", "databaseId"];

type RecoveryDatabase = Pick<PouchDB.Database<DatabaseEntry>, "get" | "put" | "remove">;
type RecoveryIdentity = GcLocalBinding & { runId: string; generation: number };
type RecoveryCompletion = { runId: string; generation: number; resultDigest: string };
type VerifyChunk = (id: DocumentID, data: string) => Promise<boolean>;
// Positions index the immutable plan, keeping Chunk IDs and revisions out of the root.
type PartReference = { token: string; positions: number[] };
type RecoveryRoot = DatabaseEntry &
    RecoveryIdentity & { resultDigest?: string } & (
        | { version: 1; chunks: GcSourceChunk[] }
        | { version: 2; parts: PartReference[] }
    );
type StoredRoot = RecoveryRoot & { _rev: string };
type RecoveryPart = DatabaseEntry & RecoveryIdentity & { version: 1; chunks: GcSourceChunk[] };

function requireRecovery(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The collector's retained Chunk bodies could not be verified.");
    }
}

function bodyMatchesOwner(value: Record<string, unknown>, binding: GcLocalBinding): boolean {
    return (
        value.remoteId === binding.remoteId &&
        value.deviceId === binding.deviceId &&
        value.databaseId === binding.databaseId
    );
}

function matchesRun(
    value: { runId?: unknown; generation?: unknown } | undefined,
    run: Pick<RecoveryIdentity, "runId" | "generation">
): boolean {
    return value?.runId === run.runId && value.generation === run.generation;
}

function isMissing(error: unknown): boolean {
    return isRecord(error) && error.name === "not_found" && error.status === 404;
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

function validPartReferences(value: unknown): value is PartReference[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > GC_MAX_COLLECTION_CANDIDATES) {
        return false;
    }
    const tokens = new Set<string>();
    const positions = new Set<number>();
    for (const part of value as unknown[]) {
        if (
            !isRecord(part) ||
            !hasOnlyKeys(part, ["token", "positions"]) ||
            typeof part.token !== "string" ||
            !partTokenPattern.test(part.token) ||
            tokens.has(part.token) ||
            !Array.isArray(part.positions) ||
            part.positions.length === 0 ||
            part.positions.length > GC_MAX_COLLECTION_CANDIDATES
        ) {
            return false;
        }
        tokens.add(part.token);
        for (const position of part.positions as unknown[]) {
            if (
                !isNonNegativeSafeInteger(position) ||
                position >= GC_MAX_COLLECTION_CANDIDATES ||
                positions.has(position)
            ) {
                return false;
            }
            positions.add(position);
        }
    }
    return true;
}

function decodeRoot(value: unknown, id: DocumentID, binding: GcLocalBinding): StoredRoot {
    requireRecovery(
        isRecord(value) &&
            value._id === id &&
            isNonEmptyString(value._rev) &&
            bodyMatchesOwner(value, binding) &&
            isNonEmptyString(value.runId) &&
            isPublication(value.generation) &&
            (value.resultDigest === undefined || isDigest(value.resultDigest))
    );
    const root = {
        _id: id,
        _rev: value._rev,
        ...binding,
        runId: value.runId,
        generation: value.generation,
        resultDigest: value.resultDigest as string | undefined,
    };
    if (value.version === 1) {
        const { _rev, ...body } = value;
        requireRecovery(
            hasOnlyKeys(value, [...ownerFields, "resultDigest", "chunks"]) &&
                Array.isArray(value.chunks) &&
                value.chunks.length > 0 &&
                value.chunks.length <= GC_MAX_COLLECTION_CANDIDATES &&
                value.chunks.every(validChunk) &&
                new Set(value.chunks.map(({ id }) => id)).size === value.chunks.length &&
                encoder.encode(JSON.stringify(body)).byteLength <= TARGET_PART_BYTES
        );
        return { ...root, version: 1, chunks: value.chunks };
    }
    requireRecovery(
        value.version === 2 &&
            hasOnlyKeys(value, [...ownerFields, "resultDigest", "parts"]) &&
            validPartReferences(value.parts)
    );
    return { ...root, version: 2, parts: value.parts };
}

function createParts(
    rootId: DocumentID,
    identity: RecoveryIdentity,
    candidates: readonly { chunk: GcSourceChunk; position: number }[]
) {
    const parts: { reference: PartReference; document: RecoveryPart }[] = [];
    let bytes = 0;
    for (const { chunk, position } of candidates) {
        const size = encoder.encode(JSON.stringify(chunk)).byteLength;
        let part = parts.at(-1);
        if (!part || bytes + size + 1 > TARGET_PART_BYTES) {
            const token = crypto.randomUUID().replaceAll("-", "");
            const reference: PartReference = { token, positions: [] };
            const document: RecoveryPart = { _id: partId(rootId, token), version: 1, ...identity, chunks: [] };
            part = { reference, document };
            parts.push(part);
            bytes = encoder.encode(JSON.stringify({ ...document, _rev: "0-1" })).byteLength;
        } else {
            bytes += 1;
        }
        // A larger valid Chunk takes a part of its own so the adapter can try to retain it.
        part.document.chunks.push(chunk);
        part.reference.positions.push(position);
        bytes += size;
    }
    return parts;
}

function partId(rootId: DocumentID, token: string): DocumentID {
    return `${rootId}-part-${token}` as DocumentID;
}

function planIdentity(plan: GcCollectionPlan, binding: GcLocalBinding): RecoveryIdentity {
    const generation = plan.precedingGeneration + 1;
    requireRecovery(
        bodyMatchesOwner({ ...plan.owner, remoteId: plan.remoteId }, binding) &&
            isNonEmptyString(plan.runId) &&
            isPublication(generation) &&
            plan.candidates.length <= GC_MAX_COLLECTION_CANDIDATES
    );
    return { ...binding, runId: plan.runId, generation };
}

/** Recovery documents live in the physical PouchDB, outside replication and revision compaction. */
export function createGcCollectorRecoveryStore(
    db: RecoveryDatabase,
    binding: GcLocalBinding,
    verifyChunk: VerifyChunk
) {
    requireRecovery(isDigest(binding.remoteId));
    const id = `_local/livesync-gc-recovery-v1-${binding.remoteId}` as DocumentID;

    async function get(documentId: DocumentID): Promise<unknown> {
        try {
            return await db.get(documentId);
        } catch (error) {
            if (isMissing(error)) {
                return undefined;
            }
            throw error;
        }
    }

    async function readRoot(): Promise<StoredRoot | undefined> {
        const value = await get(id);
        return value === undefined ? undefined : decodeRoot(value, id, binding);
    }

    async function writeRoot(document: RecoveryRoot) {
        const write = await db.put(document);
        const stored = await readRoot();
        requireRecovery(
            write.ok &&
                write.id === id &&
                stored &&
                stored._rev === write.rev &&
                matchesRun(stored, document) &&
                stored.resultDigest === document.resultDigest
        );
        return stored;
    }

    function ownedPart(value: unknown, documentId: DocumentID, run: RecoveryIdentity) {
        return isRecord(value) &&
            value._id === documentId &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            bodyMatchesOwner(value, run) &&
            matchesRun(value, run)
            ? value
            : undefined;
    }

    async function addVerifiedChunks(
        chunks: unknown,
        matches: (chunk: GcSourceChunk) => boolean,
        verified: Map<string, string>
    ) {
        if (!Array.isArray(chunks) || chunks.length > GC_MAX_COLLECTION_CANDIDATES) {
            return;
        }
        for (const chunk of chunks as unknown[]) {
            if (validChunk(chunk) && matches(chunk) && (await verifyChunk(chunk.id as DocumentID, chunk.data))) {
                verified.set(chunk.id, chunk.data);
            }
        }
    }

    async function readCopies(
        root: StoredRoot,
        plan: GcCollectionPlan,
        sources: readonly GcDeletion[],
        equalsExpected: (chunk: GcSourceChunk) => boolean = () => true
    ) {
        const requested = new Map(sources.map(({ id, rev }) => [id, rev]));
        const planned = new Map<number, GcDeletion>();
        for (const [position, source] of plan.candidates.entries()) {
            if (requested.get(source.id) === source.rev) {
                planned.set(position, source);
            }
        }
        const verified = new Map<string, string>();
        if (root.version === 1) {
            const revisions = new Map([...planned.values()].map(({ id, rev }) => [id, rev]));
            await addVerifiedChunks(
                root.chunks,
                (chunk) => revisions.get(chunk.id) === chunk.rev && equalsExpected(chunk),
                verified
            );
            return verified;
        }
        for (const { token, positions } of root.parts) {
            const revisions = new Map<string, string>();
            for (const position of positions) {
                const source = planned.get(position);
                if (source) {
                    revisions.set(source.id, source.rev);
                }
            }
            if (revisions.size > 0) {
                const documentId = partId(id, token);
                let value: unknown;
                try {
                    value = await get(documentId);
                } catch {
                    // A body that cannot be read cannot authorise deletion or repair.
                    continue;
                }
                const part = ownedPart(value, documentId, root);
                await addVerifiedChunks(
                    part?.chunks,
                    (chunk) => revisions.get(chunk.id) === chunk.rev && equalsExpected(chunk),
                    verified
                );
            }
        }
        return verified;
    }

    async function removeRetained(retained: StoredRoot): Promise<void> {
        if (retained.version === 2) {
            for (const { token } of retained.parts) {
                const documentId = partId(id, token);
                const value = await get(documentId);
                if (value === undefined) {
                    continue;
                }
                const part = ownedPart(value, documentId, retained);
                requireRecovery(part && isNonEmptyString(part._rev));
                const removed = await db.remove(documentId, part._rev);
                requireRecovery(removed.ok && removed.id === documentId);
            }
        }
        // Keep the root through partial release so the next attempt can find any remaining parts.
        const current = await readRoot();
        requireRecovery(current && matchesRun(current, retained) && current._rev === retained._rev);
        const removed = await db.remove(id, retained._rev);
        requireRecovery(removed.ok && removed.id === id && !matchesRun(await readRoot(), retained));
    }

    return {
        async read() {
            const retained = await readRoot();
            if (retained) {
                const { runId, generation, resultDigest, _rev: revision } = retained;
                return { runId, generation, resultDigest, revision };
            }
        },
        async readRetainedChunks(
            plan: GcCollectionPlan,
            sources: readonly GcDeletion[]
        ): Promise<ReadonlyMap<string, string>> {
            const identity = planIdentity(plan, binding);
            requireRecovery(sources.length <= GC_MAX_COLLECTION_CANDIDATES);
            const root = await readRoot();
            return root && matchesRun(root, identity) ? await readCopies(root, plan, sources) : new Map();
        },
        async retain(plan: GcCollectionPlan, eligible: readonly GcSourceChunk[]): Promise<ReadonlyMap<string, string>> {
            const identity = planIdentity(plan, binding);
            requireRecovery(eligible.length <= GC_MAX_COLLECTION_CANDIDATES);
            const expected = new Map<string, GcSourceChunk>();
            const positions = new Map(plan.candidates.map(({ id, rev }, index) => [id, { index, rev }]));
            const candidates = eligible.map((chunk) => {
                requireRecovery(validChunk(chunk) && !expected.has(chunk.id));
                const position = positions.get(chunk.id);
                requireRecovery(position?.rev === chunk.rev);
                expected.set(chunk.id, chunk);
                return { chunk, position: position.index };
            });
            if (candidates.length === 0) {
                return new Map();
            }
            // Serialise local mutations while the collector's remote lock governs the run.
            return await withLock(id, async () => {
                let root = await readRoot();
                requireRecovery(!root || (matchesRun(root, identity) && root.resultDigest === undefined));
                if (root?.version !== 1) {
                    const existing = new Set(root?.parts.flatMap(({ positions }) => positions));
                    const additions = createParts(
                        id,
                        identity,
                        candidates.filter(({ position }) => !existing.has(position))
                    );
                    if (additions.length > 0) {
                        const parts = [...(root?.parts ?? []), ...additions.map(({ reference }) => reference)];
                        // Reserve each part ID before the body write so cancelled staging can find it.
                        root = await writeRoot({ _id: id, _rev: root?._rev, version: 2, ...identity, parts });
                        requireRecovery(root.version === 2 && JSON.stringify(root.parts) === JSON.stringify(parts));
                        for (const { document } of additions) {
                            try {
                                await db.put(document);
                            } catch {
                                // The readback determines whether an ambiguous write persisted its bytes.
                            }
                        }
                    }
                }
                requireRecovery(root);
                const copies = await readCopies(
                    root,
                    plan,
                    eligible,
                    ({ id, data }) => expected.get(id)?.data === data
                );
                const current = await readRoot();
                requireRecovery(current && matchesRun(current, root) && current._rev === root._rev);
                return copies;
            });
        },
        async bindResult(runId: string, generation: number, resultDigest: string): Promise<void> {
            await withLock(id, async () => {
                requireRecovery(isDigest(resultDigest));
                const retained = await readRoot();
                requireRecovery(
                    retained &&
                        matchesRun(retained, { runId, generation }) &&
                        (retained.resultDigest === undefined || retained.resultDigest === resultDigest)
                );
                if (retained.resultDigest !== resultDigest) {
                    await writeRoot({ ...retained, resultDigest });
                }
            });
        },
        async release({ runId, generation, resultDigest }: RecoveryCompletion): Promise<void> {
            await withLock(id, async () => {
                const retained = await readRoot();
                if (!retained || !matchesRun(retained, { runId, generation })) {
                    return;
                }
                requireRecovery(isDigest(resultDigest) && retained.resultDigest === resultDigest);
                await removeRetained(retained);
            });
        },
        async releaseUnbound({
            runId,
            generation,
            revision,
        }: Pick<RecoveryCompletion, "runId" | "generation"> & { revision: string }): Promise<void> {
            await withLock(id, async () => {
                const retained = await readRoot();
                if (!retained) {
                    return;
                }
                requireRecovery(
                    matchesRun(retained, { runId, generation }) &&
                        retained._rev === revision &&
                        retained.resultDigest === undefined
                );
                await removeRetained(retained);
            });
        },
    };
}
