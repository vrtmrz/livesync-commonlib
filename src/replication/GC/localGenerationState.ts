import { isNonNegativeSafeInteger } from "@lib/common/utils.number.ts";
import { isNonEmptyString } from "@lib/common/utils.object.ts";
import { GCActiveRunResetVetoError, GCRemoteMismatchError, GCStateError } from "./errors.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";

/** The non-replicated document identifier for Coordinated GC progress in one physical database. */
export const LOCAL_GC_POSITION_ID = "_local/livesync-gc-applied-v1";

/** The device and physical database identifiers used together to validate membership. */
export interface GCDeviceIdentity {
    deviceId: string;
    /**
     * Identifies the remote membership and the physical database that owns the
     * update_seq space used by lastConfirmedPushSeq.
     */
    databaseId: string;
}

/** The durable remote binding, applied generation, and in-progress operation for a local database. */
export interface LocalGCPosition extends GCDeviceIdentity, PouchDB.Core.IdMeta, Partial<PouchDB.Core.RevisionIdMeta> {
    _id: typeof LOCAL_GC_POSITION_ID;
    /** Identifies the remote database incarnation to which this position applies. */
    remoteId: string;
    /** Highest generation durably applied to this physical database. */
    lastAppliedGC: number;
    /** Target reserved before Pull, retained if verification is interrupted. */
    applyingGeneration?: number;
    /** Greatest local changes sequence whose transfer to this remote has been verified. */
    lastConfirmedPushSeq?: string | number;
    /** Collection reservation held by this physical database until release or recovery. */
    activeRun?: { remoteId: string; runId: string };
}

/** Validate a generation before comparing it. */
export function isGCGeneration(value: unknown): value is number {
    return isNonNegativeSafeInteger(value);
}

/** Accept only the cursor formats provided by local PouchDB adapters. */
export function isGCConfirmedSequence(value: unknown): value is string | number {
    if (typeof value === "number") {
        return isGCGeneration(value);
    }
    return isNonEmptyString(value) && value !== "now" && value !== "latest";
}

/** Treat applied generations and interrupted runs as durable remote bindings. */
export function isLocalGCPositionBound(position: LocalGCPosition | undefined): boolean {
    if (!position) {
        return false;
    }
    return position.lastAppliedGC > 0 || position.applyingGeneration !== undefined || position.activeRun !== undefined;
}

/** Reject an absent or empty component of a stored database identity. */
function isIdentityPart(value: unknown): value is string {
    return isNonEmptyString(value);
}

/** Validate the ownership marker used to recover an interrupted collection. */
function isStoredActiveRun(value: unknown): value is NonNullable<LocalGCPosition["activeRun"]> {
    if (typeof value !== "object" || value === null) return false;
    // The owner survives restart only with an identity for its remote and its collection.
    if (!("remoteId" in value) || !isIdentityPart(value.remoteId)) return false;
    return "runId" in value && isIdentityPart(value.runId);
}

/** Require a remote and the two components of a local membership. */
function hasPositionIdentity(position: Record<string, unknown>): boolean {
    return isIdentityPart(position.remoteId) && isIdentityPart(position.deviceId) && isIdentityPart(position.databaseId);
}

/** Reject malformed checkpoint fields before they can grant admission. */
function hasPositionSchema(position: Record<string, unknown>): position is Record<string, unknown> & LocalGCPosition {
    const { activeRun, lastAppliedGC, applyingGeneration, lastConfirmedPushSeq } = position;
    // An unusable identity must never authorise a checkpoint or local reservation.
    const validIdentity = hasPositionIdentity(position);
    if (!validIdentity || !isGCGeneration(lastAppliedGC)) return false;
    if (applyingGeneration !== undefined && !isGCGeneration(applyingGeneration)) return false;
    if (lastConfirmedPushSeq !== undefined && !isGCConfirmedSequence(lastConfirmedPushSeq)) return false;
    return activeRun === undefined || isStoredActiveRun(activeRun);
}

/** Read the physical database's private GC checkpoint when one exists. */
export async function readLocalGCPosition(
    database: Pick<PouchDB.Database, "get">
): Promise<LocalGCPosition | undefined> {
    try {
        const position = await database.get<Record<string, unknown>>(LOCAL_GC_POSITION_ID);
        if (!hasPositionSchema(position)) {
            throw new GCStateError("The local Coordinated GC checkpoint is invalid.");
        }
        return position;
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Reject a bound position from another physical database or remote before it can admit a transfer. */
export function assertLocalGCRemote(
    position: LocalGCPosition | undefined,
    remoteId: string | undefined,
    databaseId: string
): void {
    if (!position || !isLocalGCPositionBound(position)) {
        return;
    }
    if (position.databaseId !== databaseId) {
        throw new GCRemoteMismatchError("The Coordinated GC checkpoint belongs to a different physical database.");
    }
    if (remoteId === undefined) {
        throw new GCRemoteMismatchError("The CouchDB remote identity could not be verified for this local GC checkpoint.");
    }
    const positionTargetsRemote = position.remoteId === remoteId;
    const reservationTargetsRemote = position.activeRun === undefined || position.activeRun.remoteId === remoteId;
    if (!positionTargetsRemote || !reservationTargetsRemote) {
        throw new GCRemoteMismatchError(
            "This local database is bound to another CouchDB remote. Please back up unsynchronised edits and Fetch into a new local database."
        );
    }
}

/** Reuse an admitted checkpoint or initialise it at generation zero. */
export function positionForGCRemote(
    position: LocalGCPosition | undefined,
    remoteId: string,
    identity: GCDeviceIdentity
): LocalGCPosition {
    assertLocalGCRemote(position, remoteId, identity.databaseId);
    if (position?.databaseId === identity.databaseId && position.remoteId === remoteId) {
        return position;
    }
    return {
        _id: LOCAL_GC_POSITION_ID,
        _rev: position?._rev,
        ...identity,
        remoteId,
        lastAppliedGC: 0,
    };
}

/** Refuse an operation while the stored position owns a collection reservation. */
export function assertNoLocalGCReservation(position: LocalGCPosition | undefined): void {
    if (position?.activeRun !== undefined) {
        throw new GCActiveRunResetVetoError(
            "This local database owns an unfinished Coordinated GC run. Please resume it on the original CouchDB remote or Fetch into a different local database."
        );
    }
}

/** Refuse a reset while its private database still holds a collection reservation. */
export async function assertLocalGCResetAllowed(database: Pick<PouchDB.Database, "get">): Promise<void> {
    assertNoLocalGCReservation(await readLocalGCPosition(database));
}
