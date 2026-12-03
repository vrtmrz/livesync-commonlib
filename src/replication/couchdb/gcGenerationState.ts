import type PouchDB from "pouchdb-core";
import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import { isGcChunkId, type GcOpenGenerationControl } from "./gcGeneration.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import {
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isRecord,
} from "./deviceSummaryValidation.ts";
import type { GcLocalBinding } from "./gcLocalBinding.ts";

const APPLIED_PROTOCOL = "livesync-gc-applied-v1";

export type { GcLocalBinding } from "./gcLocalBinding.ts";

type GcLocalPosition = {
    readonly lastAppliedGC: number;
    readonly rechecks: ReadonlyMap<string, string>;
};

export type GcLocalState = GcLocalPosition & { readonly documentId: string; readonly revision: string };

type GcLocalDatabase = Pick<PouchDB.Database, "get" | "put">;

type GcGenerationPlan =
    | { kind: "unconfigured" }
    | { kind: "baseline" }
    | { kind: "current" }
    | { kind: "catch-up"; control: GcOpenGenerationControl };

function requirePosition(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The local CouchDB garbage collection position could not be verified.");
    }
}

function stateDocumentId({ remoteId, deviceId, databaseId }: GcLocalBinding): string {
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
    const documentId = stateDocumentId(binding);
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
    return { documentId, revision: value._rev, lastAppliedGC: value.lastAppliedGC, rechecks };
}

/** Store the applied position and outstanding rechecks in the same local revision. */
export async function writeGcLocalState(
    db: Pick<GcLocalDatabase, "put">,
    binding: GcLocalBinding,
    previous: GcLocalState | undefined,
    state: GcLocalPosition
): Promise<GcLocalState> {
    const documentId = stateDocumentId(binding);
    const { lastAppliedGC } = state;
    requirePosition(
        previous
            ? previous.documentId === documentId &&
                  (lastAppliedGC === previous.lastAppliedGC || lastAppliedGC === previous.lastAppliedGC + 1)
            : lastAppliedGC === 0
    );
    return await persistGcLocalState(db, binding, state, documentId, previous?.revision);
}

/** Initialise a fresh physical database after Fetch and Vault reconciliation have completed. */
export async function initialiseGcFreshFetchPosition(
    db: GcLocalDatabase,
    binding: GcLocalBinding,
    generation: number,
    allowCreate: boolean
): Promise<void> {
    const existing = await readGcLocalState(db, binding);
    if (existing) {
        requirePosition(existing.lastAppliedGC === generation);
        return;
    }
    requirePosition(allowCreate);
    try {
        await persistGcLocalState(
            db,
            binding,
            { lastAppliedGC: generation, rechecks: new Map() },
            stateDocumentId(binding)
        );
    } catch (error) {
        const readBack = await readGcLocalState(db, binding);
        if (readBack?.lastAppliedGC !== generation) {
            throw error;
        }
    }
}

async function persistGcLocalState(
    db: Pick<GcLocalDatabase, "put">,
    binding: GcLocalBinding,
    { lastAppliedGC, rechecks }: GcLocalPosition,
    documentId: string,
    revision?: string
): Promise<GcLocalState> {
    requirePosition(isNonNegativeSafeInteger(lastAppliedGC) && (lastAppliedGC > 0 || rechecks.size === 0));
    const entries = [...rechecks];
    requirePosition(entries.every(([id, rev]) => validRecheck(id, rev)));
    const write = await db.put({
        ...binding,
        _id: documentId,
        ...(revision === undefined ? {} : { _rev: revision }),
        version: 1,
        lastAppliedGC,
        rechecks: entries,
    });
    requirePosition(write.ok && write.id === documentId && isNonEmptyString(write.rev));
    return { documentId, revision: write.rev, lastAppliedGC, rechecks: new Map(entries) };
}

export function planGcGeneration(
    authority: DeviceAgreementAuthority,
    binding: GcLocalBinding,
    local: GcLocalState | undefined
): GcGenerationPlan {
    if (authority.revision === null && !local) {
        return { kind: "unconfigured" };
    }
    const gc = authority.gc;
    if (gc && gc.state !== "open") {
        throw new Error(`CouchDB garbage collection is locked by ${gc.owner} (started at ${gc.started}).`);
    }

    const member = authority.members?.find(({ deviceId }) => deviceId === binding.deviceId);
    if (authority.revision === null || member?.databaseId !== binding.databaseId) {
        throw new Error("The local CouchDB garbage collection enrolment could not be verified.");
    }

    const completedGeneration = gc?.completedGeneration ?? 0;
    const floor = member.floor?.lastAppliedGC ?? 0;
    if (!local) {
        requirePosition(completedGeneration === 0 && floor === 0);
        return { kind: "baseline" };
    }
    requirePosition(
        local.documentId === stateDocumentId(binding) &&
            local.lastAppliedGC >= floor &&
            local.lastAppliedGC <= completedGeneration
    );
    if (local.lastAppliedGC === completedGeneration) {
        return { kind: "current" };
    }
    requirePosition(gc?.state === "open" && gc.result && local.lastAppliedGC + 1 === completedGeneration);
    return { kind: "catch-up", control: gc };
}
