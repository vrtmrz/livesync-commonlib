import { planGCAdmission, requireGCPosition as requirePosition } from "../../GC/generationAdmission.ts";
import { LOCAL_GC_POSITION_ID, readLocalGCCheckpoint } from "../../GC/localGCPosition.ts";
import { sameGcLocalBinding, type GcLocalBinding } from "../../GC/localBinding.ts";
import { digestEntries } from "../../GC/protocolDigest.ts";
import type PouchDB from "pouchdb-core";
import { parseRevisionIdentifier } from "../../../pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { isGcChunkId } from "./generation.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isRecord,
} from "./deviceSummaryValidation.ts";

const APPLIED_PROTOCOL = "livesync-gc-applied-v1";

export type { GcLocalBinding } from "../../GC/localBinding.ts";

type GcLocalPosition = {
    readonly lastAppliedGC: number;
    readonly rechecks: ReadonlyMap<string, string>;
    readonly applyingGeneration?: number;
};

export type GcLocalState = GcLocalPosition & {
    readonly binding: GcLocalBinding;
    readonly documentId: string;
    readonly revision: string;
};

type GcLocalDatabase = Pick<PouchDB.Database, "get" | "put">;

function legacyStateDocumentId({ remoteId, deviceId, databaseId }: GcLocalBinding): string {
    requirePosition(isDigest(remoteId) && isNonEmptyString(deviceId) && isNonEmptyString(databaseId));
    return `_local/${APPLIED_PROTOCOL}-${digestEntries([APPLIED_PROTOCOL, remoteId, deviceId, databaseId], [])}`;
}

function validRecheck(id: unknown, rev: unknown): id is string {
    return isGcChunkId(id) && typeof rev === "string" && parseRevisionIdentifier(rev) !== undefined;
}

function decodeRechecks(value: unknown): Map<string, string> {
    requirePosition(Array.isArray(value));
    const rechecks = new Map<string, string>();
    for (const entry of value as unknown[]) {
        requirePosition(Array.isArray(entry) && entry.length === 2);
        const [id, rev] = entry;
        requirePosition(typeof rev === "string" && validRecheck(id, rev) && !rechecks.has(id));
        rechecks.set(id, rev);
    }
    return rechecks;
}

export async function readGcLocalState(
    db: Pick<GcLocalDatabase, "get">,
    binding: GcLocalBinding
): Promise<GcLocalState | undefined> {
    const checkpoint = await readLocalGCCheckpoint(db);
    if (checkpoint) {
        if (!sameGcLocalBinding(checkpoint, binding)) {
            return undefined;
        }
        const rechecks = decodeRechecks(checkpoint.rechecks);
        requirePosition(checkpoint.lastAppliedGC > 0 || rechecks.size === 0);
        return {
            binding,
            documentId: LOCAL_GC_POSITION_ID,
            revision: checkpoint._rev,
            lastAppliedGC: checkpoint.lastAppliedGC,
            applyingGeneration: checkpoint.applyingGeneration,
            rechecks,
        };
    }
    const documentId = legacyStateDocumentId(binding);
    let value: unknown;
    try {
        value = await db.get(documentId);
    } catch (error) {
        if (isRecord(error) && error.status === 404 && error.name === "not_found") {
            return undefined;
        }
        throw error;
    }
    requirePosition(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "_id",
                "_rev",
                "version",
                "remoteId",
                "deviceId",
                "databaseId",
                "lastAppliedGC",
                "rechecks",
            ]) &&
            value._id === documentId &&
            isNonEmptyString(value._rev) &&
            value.version === 1 &&
            value.remoteId === binding.remoteId &&
            value.deviceId === binding.deviceId &&
            value.databaseId === binding.databaseId &&
            isNonNegativeSafeInteger(value.lastAppliedGC)
    );
    const rechecks = decodeRechecks(value.rechecks);
    requirePosition(value.lastAppliedGC > 0 || rechecks.size === 0);
    return { binding, documentId, revision: value._rev, lastAppliedGC: value.lastAppliedGC, rechecks };
}

/** Persist the source before a Pull can import GC tombstones into this database. */
export async function reserveGCGeneration(
    db: GcLocalDatabase,
    binding: GcLocalBinding,
    previous: GcLocalState | undefined,
    applyingGeneration: number
): Promise<GcLocalState> {
    if (previous?.applyingGeneration === applyingGeneration) {
        requirePosition(sameGcLocalBinding(previous.binding, binding));
        return previous;
    }
    return await persistGcLocalState(db, binding, previous, {
        lastAppliedGC: previous?.lastAppliedGC ?? 0,
        rechecks: previous?.rechecks ?? new Map(),
        applyingGeneration,
    });
}

/** Store the applied position and outstanding rechecks in the same local revision. */
export async function writeGcLocalState(
    db: GcLocalDatabase,
    binding: GcLocalBinding,
    previous: GcLocalState | undefined,
    state: GcLocalPosition
): Promise<GcLocalState> {
    const { lastAppliedGC } = state;
    requirePosition(
        previous
            ? sameGcLocalBinding(previous.binding, binding) &&
                  (lastAppliedGC === previous.lastAppliedGC || lastAppliedGC === previous.lastAppliedGC + 1)
            : lastAppliedGC === 0
    );
    return await persistGcLocalState(db, binding, previous, state);
}

/** Initialise a fresh physical database after Fetch and Vault reconciliation have completed. */
export async function initialiseGcFreshFetchPosition(
    db: GcLocalDatabase,
    binding: GcLocalBinding,
    generation: number,
    allowCreate: boolean
): Promise<void> {
    const existing = await readGcLocalState(db, binding);
    if (existing && existing.applyingGeneration === undefined) {
        requirePosition(existing.lastAppliedGC === generation);
        return;
    }
    requirePosition(allowCreate && (!existing || existing.applyingGeneration === generation));
    try {
        await persistGcLocalState(db, binding, existing, { lastAppliedGC: generation, rechecks: new Map() });
    } catch (error) {
        const readBack = await readGcLocalState(db, binding);
        if (readBack?.lastAppliedGC !== generation || readBack.applyingGeneration !== undefined) {
            throw error;
        }
    }
}

async function persistGcLocalState(
    db: GcLocalDatabase,
    binding: GcLocalBinding,
    previous: GcLocalState | undefined,
    { lastAppliedGC, rechecks, applyingGeneration }: GcLocalPosition
): Promise<GcLocalState> {
    requirePosition(isNonNegativeSafeInteger(lastAppliedGC) && (lastAppliedGC > 0 || rechecks.size === 0));
    requirePosition(!previous || sameGcLocalBinding(previous.binding, binding));
    requirePosition(
        applyingGeneration === undefined ||
            (isNonNegativeSafeInteger(applyingGeneration) &&
                applyingGeneration > 0 &&
                applyingGeneration >= lastAppliedGC)
    );
    const entries = [...rechecks];
    requirePosition(entries.every(([id, rev]) => validRecheck(id, rev)));
    const revision = await revisionToWrite(db, previous);
    const write = await db.put({
        ...binding,
        _id: LOCAL_GC_POSITION_ID,
        ...(revision === undefined ? {} : { _rev: revision }),
        version: 2,
        lastAppliedGC,
        ...(applyingGeneration === undefined ? {} : { applyingGeneration }),
        rechecks: entries,
    });
    requirePosition(write.ok && write.id === LOCAL_GC_POSITION_ID && isNonEmptyString(write.rev));
    return {
        binding,
        documentId: LOCAL_GC_POSITION_ID,
        revision: write.rev,
        lastAppliedGC,
        applyingGeneration,
        rechecks,
    };
}

/** A G0 checkpoint is portable until the first positive-generation Pull reserves it. */
async function revisionToWrite(db: GcLocalDatabase, previous: GcLocalState | undefined): Promise<string | undefined> {
    if (previous?.documentId === LOCAL_GC_POSITION_ID) {
        return previous.revision;
    }
    const current = await readLocalGCCheckpoint(db);
    requirePosition(!current || (current.lastAppliedGC === 0 && current.applyingGeneration === undefined));
    return current?._rev;
}

/** Bind the local checkpoint to this physical database before deciding whether transfer may start. */
export function planGcGeneration(
    authority: DeviceAgreementAuthority,
    binding: GcLocalBinding,
    local: GcLocalState | undefined
) {
    const applied = local && {
        lastAppliedGC: local.lastAppliedGC,
        matchesBinding: sameGcLocalBinding(local.binding, binding),
    };
    return planGCAdmission(authority, binding, applied);
}
