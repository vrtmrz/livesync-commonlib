import type PouchDB from "pouchdb-core";
import {
    VERSIONING_DOCID,
    type DocumentID,
    type EntryDoc,
    type ObsidianLiveSyncSettings,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import type { HashManager } from "@lib/managers/HashManager/HashManager.ts";
import type { LayeredChunkManager } from "@lib/managers/LayeredChunkManager.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { getDocData } from "@lib/common/utils.ts";
import { tryGetFilePath } from "@lib/common/utils.doc.ts";
import {
    automaticMergeKind,
    compareConflictCandidates,
    findAvailableCommonRevision,
} from "@lib/conflicts/automaticMerge.ts";
import { haveMatchingRevisionPaths } from "@lib/conflicts/filenameCaseConflict.ts";
import { matchesRevisionIdentity } from "@lib/pouchdb/revisionIdentity.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    projectDeviceAgreementAuthority,
    type DeviceAgreementAuthority,
    type DeviceAgreementProjectionMode,
} from "./deviceAgreementAuthority.ts";
import { createGcChunkVerifier, reconcileGcChunks } from "./gcChunkRepair.ts";
import { readGcGenerationResult, type GcDeletion } from "./gcGeneration.ts";
import { planGcGeneration, readGcLocalState, writeGcLocalState, type GcLocalBinding } from "./gcGenerationState.ts";
import type { createVaultRemoteLocalDocuments } from "./remoteLocalDocument.ts";

type Db = PouchDB.Database<EntryDoc>;
type WireDocument = PouchDB.Core.PutDocument<EntryDoc>;
type LocalDocument = EntryDoc & PouchDB.Core.GetMeta;
type LocalMergeSettings = Pick<RemoteDBSettings, "pathNormalizationVersion"> &
    Partial<Pick<ObsidianLiveSyncSettings, "disableMarkdownAutoMerge">>;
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

function collectMatchingGcReferences(
    doc: WireDocument,
    rechecks: ReadonlyMap<string, string>,
    found: Set<string>
): void {
    if (!("children" in doc)) {
        return;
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

function matchingGcReferences(docs: readonly WireDocument[], rechecks: ReadonlyMap<string, string>) {
    const found = new Set<string>();
    if (rechecks.size === 0) {
        return found;
    }
    for (const doc of docs) {
        if (!doc._deleted) {
            collectMatchingGcReferences(doc, rechecks, found);
        }
    }
    return found;
}

async function readExactLeaves(read: ReadLocal, revisions: ExactRevision[]) {
    const pending = new Map(revisions.map(({ id, rev }) => [JSON.stringify([id, rev]), id]));
    const { results } = await read((pouch) => pouch.bulkGet({ docs: revisions }));
    const docs: LocalDocument[] = [];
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

function getLegacyInlineContent(doc: LocalDocument): string | undefined {
    if ((doc.type !== undefined && doc.type !== "notes") || !("data" in doc)) {
        return undefined;
    }
    const { data } = doc;
    if (typeof data === "string" || (Array.isArray(data) && data.every((fragment) => typeof fragment === "string"))) {
        return getDocData(data);
    }
}

function hasSameMergeRepresentation(left: LocalDocument, right: LocalDocument): boolean {
    if (!("children" in left) && !("children" in right)) {
        const inline = getLegacyInlineContent(left);
        return inline !== undefined && inline === getLegacyInlineContent(right);
    }
    if (
        (left.type !== "plain" && left.type !== "newnote") ||
        left.type !== right.type ||
        !("children" in left) ||
        !("children" in right) ||
        !Array.isArray(left.children) ||
        !Array.isArray(right.children) ||
        left.children.length !== right.children.length
    ) {
        return false;
    }
    return left.children.every(
        (id, index) =>
            id === right.children[index] && left.eden?.[id as DocumentID]?.data === right.eden?.[id as DocumentID]?.data
    );
}

function canSupplyMergeContent(doc: LocalDocument): boolean {
    return !doc.type || doc.type === "notes" || doc.type === "plain" || doc.type === "newnote";
}

async function readRequiredLocalRevision(
    read: ReadLocal,
    exact: ExactRevision,
    checkActive: () => void,
    options?: Pick<PouchDB.Core.GetOptions, "revs_info">
) {
    checkActive();
    const doc = await read((pouch) => pouch.get(exact.id, { rev: exact.rev, ...options }));
    checkActive();
    if (!matchesRevisionIdentity(doc, exact)) {
        throw new Error("A local revision required for Chunk GC catch-up did not match the requested revision.");
    }
    if (options?.revs_info && !doc._revs_info?.some(({ rev, status }) => rev === exact.rev && status === "available")) {
        throw new Error("The history of a local conflict required for Chunk GC catch-up could not be read.");
    }
    return doc;
}

async function readLocalGcMergeBase(
    read: ReadLocal,
    id: string,
    leaves: readonly LocalDocument[],
    settings: LocalMergeSettings,
    checkActive: () => void
): Promise<LocalDocument | undefined> {
    checkActive();
    const winner = await read((pouch) => pouch.get(id, { conflicts: true }));
    checkActive();
    if (winner._id !== id || !winner._rev) {
        throw new Error("The winning revision of a local conflict required for Chunk GC catch-up could not be read.");
    }
    const { _conflicts: conflicts } = winner;
    const currentPath = tryGetFilePath(winner);
    if (
        !conflicts?.length ||
        !automaticMergeKind(currentPath) ||
        !canSupplyMergeContent(winner) ||
        ("deleted" in winner && winner.deleted)
    ) {
        return undefined;
    }

    const byRevision = new Map(leaves.map((doc) => [doc._rev, doc]));
    const unread = conflicts.filter((rev) => !byRevision.has(rev)).map((rev) => ({ id, rev }));
    for (let offset = 0; offset < unread.length; offset += LOCAL_READ_BATCH_SIZE) {
        checkActive();
        for (const doc of await readExactLeaves(read, unread.slice(offset, offset + LOCAL_READ_BATCH_SIZE))) {
            byRevision.set(doc._rev, doc);
        }
    }

    // PouchDB supplies the winner and live conflicts. The merge policy orders the losing leaves.
    const candidates = conflicts.map((revision) => {
        const doc = byRevision.get(revision)!;
        return { revision, doc, mtime: canSupplyMergeContent(doc) && "mtime" in doc ? doc.mtime : undefined };
    });
    candidates.sort(compareConflictCandidates);
    const { doc: loser } = candidates[0];
    if (
        loser._deleted ||
        ("deleted" in loser && loser.deleted) ||
        !canSupplyMergeContent(loser) ||
        !haveMatchingRevisionPaths(currentPath, tryGetFilePath(loser), settings.pathNormalizationVersion) ||
        hasSameMergeRepresentation(winner, loser)
    ) {
        return undefined;
    }

    const [currentBranch, conflictedBranch] = await Promise.all([
        readRequiredLocalRevision(read, { id, rev: winner._rev }, checkActive, { revs_info: true }),
        readRequiredLocalRevision(read, { id, rev: loser._rev }, checkActive, { revs_info: true }),
    ]);
    const base = findAvailableCommonRevision(currentBranch._revs_info, conflictedBranch._revs_info);
    if (base) {
        return await readRequiredLocalRevision(read, { id, rev: base }, checkActive);
    }
}

/** Inspect current Metadata leaves and the base of the selected local conflict pair. */
async function scanLocalGcReferences(
    read: ReadLocal,
    rechecks: ReadonlyMap<string, string>,
    readLocalMergeSettings: () => LocalMergeSettings,
    checkActive: () => void
): Promise<Set<string>> {
    const references = new Set<string>();
    if (rechecks.size === 0) {
        return references;
    }
    let since: number | string = 0;
    let mergeSettings: LocalMergeSettings | undefined;
    for (;;) {
        checkActive();
        const page = await read((pouch) => pouch.changes({ since, style: "all_docs", limit: LOCAL_READ_BATCH_SIZE }));
        const revisions = page.results.flatMap(({ id, changes }) =>
            mayContainMetadata(id) ? changes.map(({ rev }) => ({ id, rev })) : []
        );
        const conflicts = new Map<string, LocalDocument[]>();
        if (!mergeSettings?.disableMarkdownAutoMerge) {
            for (const { id, changes } of page.results) {
                if (changes.length > 1 && mayContainMetadata(id)) {
                    conflicts.set(id, []);
                }
            }
        }
        for (let offset = 0; offset < revisions.length; offset += LOCAL_READ_BATCH_SIZE) {
            checkActive();
            const docs = await readExactLeaves(read, revisions.slice(offset, offset + LOCAL_READ_BATCH_SIZE));
            for (const doc of docs) {
                if (!doc._deleted) {
                    collectMatchingGcReferences(doc, rechecks, references);
                    conflicts.get(doc._id)?.push(doc);
                }
            }
        }
        for (const [id, leaves] of conflicts) {
            if (leaves.length > 1 && leaves.some((leaf) => automaticMergeKind(tryGetFilePath(leaf)))) {
                mergeSettings ??= readLocalMergeSettings();
                if (mergeSettings.disableMarkdownAutoMerge) {
                    break;
                }
                const base = await readLocalGcMergeBase(read, id, leaves, mergeSettings, checkActive);
                if (base && canSupplyMergeContent(base)) {
                    collectMatchingGcReferences(base, rechecks, references);
                }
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
    const checkAdmission = async (docs: readonly WireDocument[]) => {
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
    };
    type Request = WireDocument[] | { docs: WireDocument[]; new_edits?: boolean };
    const bulkDocs = async (request: Request, options?: PouchDB.Core.BulkDocsOptions) => {
        const docs = Array.isArray(request) ? request : request.docs;
        const newEdits = options?.new_edits ?? (Array.isArray(request) ? undefined : request.new_edits);
        if (newEdits === false && docs.length > 0) {
            await checkAdmission(docs);
        }
        // PouchDB also accepts the request-object form used by its replication module.
        return Reflect.apply(remote.bulkDocs, remote, [request, options]);
    };
    function bulkGet<Model>(
        options: PouchDB.Core.BulkGetOptions,
        callback?: PouchDB.Core.Callback<PouchDB.Core.BulkGetResponse<EntryDoc & Model>>
    ) {
        const request = checkAdmission([]).then(() => remote.bulkGet<Model>(options));
        if (callback) {
            void request.then(
                (result) => callback(null, result),
                (error: Error) => callback(error, null)
            );
            return;
        }
        return request;
    }
    return new Proxy(remote, {
        get(target, key) {
            if (key === "bulkDocs") {
                return bulkDocs;
            }
            if (key === "bulkGet") {
                return bulkGet;
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

/** Use the checked PouchDB source only for the incoming half of an explicit Fetch. */
export function guardGcFreshFetchSource(remote: Db, check: () => Promise<void>): Db {
    return guardGcReplicationTarget(remote, async (docs) => {
        if (docs.length > 0) {
            throw new GcAdmissionChangedError("An explicit CouchDB Fetch cannot send wire documents.");
        }
        await check();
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

export function projectGcAuthority(
    rows: readonly unknown[],
    binding: GcLocalBinding,
    deviceIds: readonly string[],
    mode: DeviceAgreementProjectionMode = "strict"
) {
    try {
        return projectDeviceAgreementAuthority(rows, binding.remoteId, deviceIds, binding, mode);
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
    readLocalMergeSettings(): LocalMergeSettings;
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
        readLocalMergeSettings,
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
        admission.authority.members?.some(
            ({ deviceId, databaseId }) =>
                deviceId === admission.binding.deviceId && databaseId === admission.binding.databaseId
        ) &&
        admission.authority.members.length === admission.authority.deviceIds.length &&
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
        const references = await scanLocalGcReferences(readLocal, rechecks, readLocalMergeSettings, checkActive);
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
        } else if (checkControlPerBatch || authority.gc !== undefined) {
            const rows = await readGcControlRows(remote);
            const current = projectGcAuthority(rows, binding, deviceIds, "knownEnrolments");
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
