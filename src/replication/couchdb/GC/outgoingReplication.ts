import { assertGCTransferUnlocked } from "../../GC/generationAdmission.ts";
import type { GcLocalBinding } from "../../GC/localBinding.ts";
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
import { readLegacyInlineData, tryGetFilePath } from "@lib/common/utils.doc.ts";
import {
    automaticMergeKind,
    compareConflictCandidates,
    findAvailableCommonRevision,
} from "@lib/conflicts/automaticMerge.ts";
import { haveMatchingRevisionPaths } from "@lib/conflicts/filenameCaseConflict.ts";
import { matchesRevisionIdentity } from "@lib/pouchdb/revisionIdentity.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "./deviceAgreementAuthority.ts";
import {
    canServiceGCRepairs,
    CouchDBGCTransferBlockedError,
    GcAdmissionChangedError,
    isSameGCAdmission,
    type GCTransferAdmission,
} from "./transferAdmission.ts";
import { createGcChunkVerifier, reconcileGcChunks } from "./chunkRepair.ts";
import { readGcGenerationResult, type GcDeletion } from "./generation.ts";
import { LOCAL_GC_POSITION_ID } from "../../GC/localGCPosition.ts";
import {
    planGcGeneration,
    readGcLocalState,
    reserveGCGeneration,
    writeGcLocalState,
    type GcLocalState,
} from "./generationState.ts";
import type { createVaultRemoteLocalDocuments } from "../remoteLocalDocument.ts";

type Db = PouchDB.Database<EntryDoc>;
type WireDocument = PouchDB.Core.PutDocument<EntryDoc>;
type LocalDocument = EntryDoc & PouchDB.Core.GetMeta;
type LocalMergeSettings = Pick<RemoteDBSettings, "pathNormalizationVersion"> &
    Partial<Pick<ObsidianLiveSyncSettings, "disableMarkdownAutoMerge">>;
type ExactRevision = { id: string; rev: string };
type ReadLocal = <T>(operation: (pouch: Db) => Promise<T>) => Promise<T>;

const LOCAL_READ_BATCH_SIZE = 100;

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
    const data = readLegacyInlineData(doc);
    return data === undefined ? undefined : getDocData(data);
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
    readAdmission(): Promise<GCTransferAdmission>;
    resultPages: Pick<ReturnType<typeof createVaultRemoteLocalDocuments>, "read">;
    serviceRepairs(binding: GcLocalBinding): Promise<boolean>;
    requestRepair(binding: GcLocalBinding, deletion: GcDeletion): Promise<void>;
    checkActive(): void;
    withP2PPausedForGC<T>(operation: () => Promise<T>): Promise<T>;
    withLocalGCTransition<T>(operation: () => Promise<T>): Promise<T>;
    /** Complete ordinary Pull within the local write gate. Omitted for Push-only. */
    pullForGC?(controlRevision: string | null): Promise<void>;
};

function needsGCTransitionPull(plan: ReturnType<typeof planGcGeneration>, state?: GcLocalState): boolean {
    return plan.kind === "catch-up" || state?.applyingGeneration !== undefined || Boolean(state?.rechecks.size);
}

async function applyGCPositionTransition(
    setting: RemoteDBSettings,
    local: GcTransferLocal,
    remote: Db,
    admission: GCTransferAdmission,
    {
        readLocalMergeSettings,
        readAdmission,
        resultPages,
        requestRepair,
        checkActive,
        withLocalGCTransition,
        pullForGC,
    }: Omit<GcTransferOptions, "serviceRepairs" | "withP2PPausedForGC">
): Promise<{ state: GcLocalState; pulled: boolean }> {
    const { binding, authority } = admission;
    const { read: readLocal } = local;
    const assertCurrent = async () => {
        checkActive();
        const current = await readAdmission();
        checkActive();
        if (!isSameGCAdmission(admission, current)) {
            throw new GcAdmissionChangedError("CouchDB garbage collection admission has changed.");
        }
    };
    return await withLocalGCTransition(async () => {
        await assertCurrent();
        let previous = await readLocal((pouch) => readGcLocalState(pouch, binding));
        checkActive();
        const transition = planGcGeneration(authority, binding, previous);
        const needsPull = needsGCTransitionPull(transition, previous);
        if (transition.kind === "current" && !needsPull && previous?.documentId === LOCAL_GC_POSITION_ID) {
            return { state: previous, pulled: false };
        }
        if (transition.kind === "unconfigured") {
            throw new GcAdmissionChangedError("CouchDB garbage collection admission has changed.");
        }

        if (needsPull && !pullForGC) {
            throw new CouchDBGCTransferBlockedError("pull-required");
        }

        let lastAppliedGC = previous?.lastAppliedGC ?? 0;
        const deletionRevs = new Map(previous?.rechecks);
        if (transition.kind === "catch-up") {
            const deletions = await readGcGenerationResult(
                (id) => {
                    checkActive();
                    return resultPages.read(id);
                },
                binding.remoteId,
                transition.control
            );
            for (const { id, rev } of deletions) {
                deletionRevs.set(id, rev);
            }
            lastAppliedGC = transition.control.completedGeneration;
        }
        if (deletionRevs.size > 0) {
            const references = await scanLocalGcReferences(
                readLocal,
                deletionRevs,
                readLocalMergeSettings,
                checkActive
            );
            await assertCurrent();
            const verifyChunk = createGcChunkVerifier(setting, local.managers.hashManager);
            await reconcileGcChunks(remote, deletionRevs, references, {
                readLocalChunk: async (id) =>
                    (await readLocalGcChunk(readLocal, id, deletionRevs.get(id))) ||
                    local.managers.chunkManager.getCachedChunk(id),
                verifyChunk,
                requestRepair: (deletion) => {
                    checkActive();
                    return requestRepair(binding, deletion);
                },
                checkActive,
            });
        }
        if (needsPull && pullForGC) {
            previous = await reserveGCGeneration(local.db, binding, previous, lastAppliedGC);
            try {
                await pullForGC(authority.revision);
            } finally {
                local.managers.chunkManager.clearCaches();
            }
        }

        await assertCurrent();
        const applied = await writeGcLocalState(local.db, binding, previous, { lastAppliedGC, rechecks: new Map() });
        await assertCurrent();
        return { state: applied, pulled: needsPull };
    });
}

/** Verify and apply the local position before starting ordinary PouchDB replication. */
export async function prepareGcTransfer(
    setting: RemoteDBSettings,
    local: GcTransferLocal,
    remote: Db,
    options: GcTransferOptions
): Promise<{
    target: Db;
    remoteId: string;
    controlRevision: string | null;
    pullCompleted?: true;
    applied?: GcLocalBinding & { lastAppliedGC: number };
}> {
    const { readAdmission, serviceRepairs, checkActive } = options;
    const readOpenAdmission = async () => {
        checkActive();
        const admission = await readAdmission();
        checkActive();
        assertGCTransferUnlocked(admission.authority.gc);
        return admission;
    };
    let admission = await readOpenAdmission();
    if (canServiceGCRepairs(admission) && (await serviceRepairs(admission.binding))) {
        admission = await readOpenAdmission();
    }
    const { binding, authority } = admission;
    const { read: readLocal } = local;
    let state = await readLocal((pouch) => readGcLocalState(pouch, binding));
    checkActive();
    const plan = planGcGeneration(authority, binding, state);
    if (plan.kind === "unconfigured") {
        return { target: remote, controlRevision: null, remoteId: binding.remoteId };
    }

    const needsPull = needsGCTransitionPull(plan, state);
    let pulled = false;
    if (plan.kind !== "current" || needsPull || state?.documentId !== LOCAL_GC_POSITION_ID) {
        const applyPosition = () => applyGCPositionTransition(setting, local, remote, admission, options);
        // Retiring P2P can wait for local writes, so finish retirement before taking the local write gate.
        const transition =
            needsPull && options.pullForGC ? await options.withP2PPausedForGC(applyPosition) : await applyPosition();
        state = transition.state;
        pulled = transition.pulled;
    }
    if (!state) {
        throw new Error("The applied CouchDB garbage collection position is unavailable.");
    }

    const { lastAppliedGC } = state;
    return {
        target: remote,
        remoteId: binding.remoteId,
        controlRevision: authority.revision,
        ...(pulled ? { pullCompleted: true } : {}),
        applied:
            authority.gc?.state === "open" && authority.gc.completedGeneration === lastAppliedGC
                ? { ...binding, lastAppliedGC }
                : undefined,
    };
}
