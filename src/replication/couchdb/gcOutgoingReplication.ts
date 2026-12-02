import type PouchDB from "pouchdb-core";
import { VERSIONING_DOCID, type DocumentID, type EntryDoc, type RemoteDBSettings } from "@lib/common/types.ts";
import type { HashManager } from "@lib/managers/HashManager/HashManager.ts";
import type { LayeredChunkManager } from "@lib/managers/LayeredChunkManager.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    projectDeviceAgreementAuthority,
    type DeviceAgreementAuthority,
} from "./deviceAgreementAuthority.ts";
import { createGcChunkVerifier, reconcileGcChunks } from "./gcChunkRepair.ts";
import { readGcGenerationResult, type GcDeletion } from "./gcGeneration.ts";
import { planGcGeneration, readGcLocalState, writeGcLocalState, type GcLocalBinding } from "./gcGenerationState.ts";
import type { createVaultRemoteLocalDocuments } from "./remoteLocalDocument.ts";

type Db = PouchDB.Database<EntryDoc>;
type WireDocument = PouchDB.Core.PutDocument<EntryDoc>;
type ExactRevision = { id: string; rev: string };
type ReadLocal = <T>(operation: (pouch: Db) => Promise<T>) => Promise<T>;

const LOCAL_READ_BATCH_SIZE = 100;

export class GcAdmissionChangedError extends Error {}

function mayContainMetadata(id: string): boolean {
    return (
        !id.startsWith("_design/") &&
        !id.startsWith("_local/") &&
        !isChunk(id) &&
        id !== DEVICE_AGREEMENT_CONTROL_ID &&
        id !== VERSIONING_DOCID
    );
}

function matchingGcReferences(docs: readonly WireDocument[], rechecks: ReadonlyMap<string, string>) {
    const found = new Set<string>();
    if (rechecks.size === 0) {
        return found;
    }
    for (const doc of docs) {
        if (doc._deleted || !("children" in doc)) {
            continue;
        }
        if (!Array.isArray(doc.children)) {
            throw new Error("A Metadata revision has unreadable Chunk references.");
        }
        for (const id of doc.children) {
            if (rechecks.has(id)) {
                found.add(id);
            }
        }
    }
    return found;
}

async function readExactLeaves(read: ReadLocal, revisions: ExactRevision[]) {
    const pending = new Map(revisions.map(({ id, rev }) => [JSON.stringify([id, rev]), id]));
    const { results } = await read((pouch) => pouch.bulkGet({ docs: revisions }));
    const docs: WireDocument[] = [];
    for (const { id, docs: rows } of results) {
        for (const row of rows) {
            if (!("ok" in row) || row.ok._id !== id || !pending.delete(JSON.stringify([id, row.ok._rev]))) {
                throw new Error("A local revision required for Chunk GC catch-up could not be read.");
            }
            docs.push(row.ok);
        }
    }
    if (pending.size !== 0) {
        throw new Error("A local revision required for Chunk GC catch-up was missing from the read.");
    }
    return docs;
}

/** Inspect all current Metadata leaves which may still need to reach CouchDB. */
async function scanLocalGcReferences(
    read: ReadLocal,
    rechecks: ReadonlyMap<string, string>,
    checkActive: () => void
): Promise<Set<string>> {
    const references = new Set<string>();
    if (rechecks.size === 0) {
        return references;
    }
    let since: number | string = 0;
    for (;;) {
        checkActive();
        const page = await read((pouch) => pouch.changes({ since, style: "all_docs", limit: LOCAL_READ_BATCH_SIZE }));
        const revisions = page.results.flatMap(({ id, changes }) =>
            mayContainMetadata(id) ? changes.map(({ rev }) => ({ id, rev })) : []
        );
        for (let offset = 0; offset < revisions.length; offset += LOCAL_READ_BATCH_SIZE) {
            checkActive();
            const docs = await readExactLeaves(read, revisions.slice(offset, offset + LOCAL_READ_BATCH_SIZE));
            for (const id of matchingGcReferences(docs, rechecks)) {
                references.add(id);
            }
        }
        if (page.results.length < LOCAL_READ_BATCH_SIZE) {
            checkActive();
            return references;
        }
        if (page.last_seq === since) {
            throw new Error("The local changes feed did not advance during Chunk GC catch-up.");
        }
        since = page.last_seq;
    }
}

/** A pulled tombstone can hide a local Chunk while its former body remains readable. */
async function readLocalGcChunk(read: ReadLocal, id: DocumentID, deletionRev: string | undefined) {
    const get = async (options?: PouchDB.Core.GetOptions) => {
        try {
            return await read((pouch) => pouch.get(id, options));
        } catch (error) {
            if (isErrorOfMissingDoc(error)) {
                return undefined;
            }
            throw error;
        }
    };
    const winner = await get();
    if (winner?.type === "leaf" && !winner._deleted) {
        return winner;
    }
    if (winner || deletionRev === undefined) {
        return undefined;
    }
    const deletion = await get({ rev: deletionRev, revs_info: true });
    if (!deletion?._deleted) {
        return undefined;
    }
    for (const { rev, status } of deletion._revs_info ?? []) {
        if (status !== "available" || rev === deletionRev) {
            continue;
        }
        const previous = await get({ rev });
        if (previous?.type === "leaf" && !previous._deleted) {
            return previous;
        }
    }
    return undefined;
}

/** Guard the public PouchDB target before its configured write transforms and adapter. */
function guardGcReplicationTarget(remote: Db, guard: (docs: readonly WireDocument[]) => Promise<void>): Db {
    type Request = WireDocument[] | { docs: WireDocument[]; new_edits?: boolean };
    const bulkDocs = async (request: Request, options?: PouchDB.Core.BulkDocsOptions) => {
        const docs = Array.isArray(request) ? request : request.docs;
        const newEdits = options?.new_edits ?? (Array.isArray(request) ? undefined : request.new_edits);
        if (newEdits === false && docs.some((doc) => !doc._deleted && "children" in doc)) {
            try {
                await guard(docs);
            } catch (error) {
                if (error instanceof GcAdmissionChangedError) {
                    // PouchDB retries other errors in a live controller. Preserve the local cause
                    // so replication can close this controller and re-enter its normal admission.
                    throw Object.assign(new Error(error.message, { cause: error }), { name: "forbidden" });
                }
                throw error;
            }
        }
        // PouchDB also accepts the request-object form used by its replication module.
        return Reflect.apply(remote.bulkDocs, remote, [request, options]);
    };
    return new Proxy(remote, {
        get(target, key) {
            if (key === "bulkDocs") {
                return bulkDocs;
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

export async function readGcControlRows(remote: Db) {
    const { rows } = await remote.allDocs({
        keys: [DEVICE_AGREEMENT_CONTROL_ID],
        include_docs: true,
        conflicts: true,
    });
    return rows;
}

export function projectGcAuthority(rows: readonly unknown[], binding: GcLocalBinding, deviceIds: readonly string[]) {
    try {
        return projectDeviceAgreementAuthority(rows, binding.remoteId, deviceIds, binding);
    } catch (error) {
        throw new GcAdmissionChangedError("The CouchDB garbage collection control could not be verified.", {
            cause: error,
        });
    }
}

type GcTransferLocal = {
    db: Db;
    read: ReadLocal;
    managers: {
        hashManager: HashManager;
        chunkManager: Pick<LayeredChunkManager, "clearCaches" | "getCachedChunk">;
    };
};

type GcTransferOptions = {
    readAdmission(): Promise<{
        binding: GcLocalBinding;
        authority: DeviceAgreementAuthority;
        deviceIds: readonly string[];
    }>;
    resultPages: Pick<ReturnType<typeof createVaultRemoteLocalDocuments>, "read">;
    serviceRepairs(binding: GcLocalBinding): Promise<boolean>;
    requestRepair(binding: GcLocalBinding, deletion: GcDeletion): Promise<void>;
    checkActive(): void;
    getTransferSignal(): AbortSignal | undefined;
    checkControlPerBatch: boolean;
};

/** Reconcile one applied generation before offering PouchDB a guarded replication target. */
export async function prepareGcTransfer(
    setting: RemoteDBSettings,
    local: GcTransferLocal,
    remote: Db,
    {
        readAdmission,
        resultPages,
        serviceRepairs,
        requestRepair,
        checkActive,
        getTransferSignal,
        checkControlPerBatch,
    }: GcTransferOptions
): Promise<{ target: Db; controlRevision: string | null; applied?: GcLocalBinding & { lastAppliedGC: number } }> {
    const { read: readLocal } = local;
    checkActive();
    let admission = await readAdmission();
    if (
        admission.authority.gc?.state === "open" &&
        admission.authority.gc.completedGeneration > 0 &&
        (await serviceRepairs(admission.binding))
    ) {
        checkActive();
        admission = await readAdmission();
    }
    const { binding, authority, deviceIds } = admission;
    const assertCurrent = async () => {
        checkActive();
        const current = await readAdmission();
        checkActive();
        if (
            current.binding.remoteId !== binding.remoteId ||
            current.binding.databaseId !== binding.databaseId ||
            current.binding.deviceId !== binding.deviceId ||
            current.authority.revision !== authority.revision
        ) {
            throw new GcAdmissionChangedError("CouchDB garbage collection admission has changed.");
        }
    };
    const readPosition = () => readLocal((pouch) => readGcLocalState(pouch, binding));
    let state = await readPosition();
    checkActive();
    const plan = planGcGeneration(authority, binding, state);
    if (plan.kind === "unconfigured") {
        return { target: remote, controlRevision: null };
    }

    const repair = (rechecks: ReadonlyMap<string, string>, references: Set<string>, check: () => void) =>
        reconcileGcChunks(remote, rechecks, references, {
            readLocalChunk: async (id) =>
                (await readLocalGcChunk(readLocal, id, rechecks.get(id))) ||
                local.managers.chunkManager.getCachedChunk(id),
            verifyChunk: createGcChunkVerifier(setting, local.managers.hashManager),
            requestRepair: (deletion) => {
                check();
                return requestRepair(binding, deletion);
            },
            checkActive: check,
        });

    if (plan.kind === "baseline") {
        state = await writeGcLocalState(local.db, binding, state, { lastAppliedGC: 0, rechecks: new Map() });
        await assertCurrent();
    } else if (plan.kind === "catch-up") {
        const deletions = await readGcGenerationResult(
            (id) => {
                checkActive();
                return resultPages.read(id);
            },
            binding.remoteId,
            plan.control
        );
        const rechecks = new Map(state?.rechecks);
        // A later save can reproduce a tombstone's known ancestor even when the Chunk is absent locally now.
        for (const { id, rev } of deletions) {
            rechecks.set(id, rev);
        }
        const references = await scanLocalGcReferences(readLocal, rechecks, checkActive);
        if (references.size !== 0) {
            await assertCurrent();
            await repair(rechecks, references, checkActive);
            for (const id of references) {
                rechecks.delete(id);
            }
        }
        checkActive();
        if (deletions.length !== 0) {
            local.managers.chunkManager.clearCaches();
        }
        state = await writeGcLocalState(local.db, binding, state, {
            lastAppliedGC: plan.control.completedGeneration,
            rechecks,
        });
        await assertCurrent();
    }
    if (!state) {
        throw new Error("The applied CouchDB garbage collection position is unavailable.");
    }

    let position = state;
    const { lastAppliedGC } = position;
    const target = guardGcReplicationTarget(remote, async (docs) => {
        const transferSignal = getTransferSignal();
        const check = () => {
            checkActive();
            transferSignal?.throwIfAborted();
        };
        check();
        const references = matchingGcReferences(docs, position.rechecks);
        if (references.size !== 0) {
            await assertCurrent();
            await repair(position.rechecks, references, check);
            check();
            const rechecks = new Map(position.rechecks);
            for (const id of references) {
                rechecks.delete(id);
            }
            position = await writeGcLocalState(local.db, binding, position, { lastAppliedGC, rechecks });
            await assertCurrent();
        } else if (checkControlPerBatch) {
            const rows = await readGcControlRows(remote);
            const current = projectGcAuthority(rows, binding, deviceIds);
            if (current.revision !== authority.revision) {
                throw new GcAdmissionChangedError("CouchDB garbage collection admission has changed.");
            }
        }
        check();
    });
    return {
        target,
        controlRevision: authority.revision,
        applied:
            authority.gc?.state === "open" && authority.gc.completedGeneration === lastAppliedGC
                ? { ...binding, lastAppliedGC }
                : undefined,
    };
}
