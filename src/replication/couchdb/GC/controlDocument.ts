import { SYSTEM_DOCUMENT_ID_PREFIX } from "@lib/common/pathNamespace.ts";
import { isNonEmptyString } from "@lib/common/utils.object.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { isGCGeneration, type GCDeviceIdentity } from "@lib/replication/GC/localGenerationState.ts";

/** The replicated document identifier for the remote's Coordinated GC control record. */
export const COUCHDB_GC_CONTROL_ID = `${SYSTEM_DOCUMENT_ID_PREFIX}gc:control-v1`;

/** Identify the replicated control record, including a tombstone for it. */
export function isGCControlDocument<T extends { _id?: unknown }>(
    document: T
): document is T & { _id: typeof COUCHDB_GC_CONTROL_ID } {
    return document._id === COUCHDB_GC_CONTROL_ID;
}

interface GCControlBase extends PouchDB.Core.IdMeta, Partial<PouchDB.Core.RevisionIdMeta> {
    _id: typeof COUCHDB_GC_CONTROL_ID;
    _rev: string;
    completedGeneration: number;
    members: GCDeviceIdentity[];
}

/** The remote is available for normal transfers or a new collection. */
interface OpenGCControl extends GCControlBase {
    state: "open";
}

interface GCRunControlBase extends GCControlBase {
    owner: GCDeviceIdentity;
    runId: string;
    targetGeneration: number;
}

/** The owner is taking the retained-reference snapshot before any deletion. */
interface PreparingGCControl extends GCRunControlBase {
    state: "preparing";
}

/** The owner can replay the durable local plan without taking a new snapshot. */
interface DeletingGCControl extends GCRunControlBase {
    state: "deleting";
    pages: number;
}

/** The persisted remote control document across open, preparing, and deleting states. */
export type CouchDBGCControl = OpenGCControl | PreparingGCControl | DeletingGCControl;

const INVALID_CONTROL = "The CouchDB Coordinated GC control document is invalid or has conflicting revisions.";
const INVALID_RUN = "The CouchDB Coordinated GC control document has an invalid run state.";

/** Check both identifiers of a member read from a control document. */
export function isGCDeviceIdentity(value: unknown): value is GCDeviceIdentity {
    if (typeof value !== "object" || value === null) return false;
    // Members must identify a device and a specific incarnation of its local database.
    if (!("deviceId" in value) || typeof value.deviceId !== "string" || !isNonEmptyString(value.deviceId)) return false;
    return "databaseId" in value && typeof value.databaseId === "string" && isNonEmptyString(value.databaseId);
}

/** Membership identifies a device and one physical database together. */
export function sameGCMember(left: GCDeviceIdentity, right: GCDeviceIdentity): boolean {
    return left.deviceId === right.deviceId && left.databaseId === right.databaseId;
}

/** Find the specific incarnation in the authoritative member list. */
export function isEnrolledMember(control: Pick<GCControlBase, "members">, member: GCDeviceIdentity): boolean {
    return control.members.some((candidate) => sameGCMember(candidate, member));
}

/** Validate the fields shared by every control state. */
function hasControlSchema(doc: Record<string, unknown>): doc is Record<string, unknown> & GCControlBase {
    // Do not use an unrelated document or a snapshot with no revision for admission.
    if (!isGCControlDocument(doc) || typeof doc._rev !== "string" || !isNonEmptyString(doc._rev)) return false;
    if (!isGCGeneration(doc.completedGeneration)) return false;
    return Array.isArray(doc.members) && doc.members.every(isGCDeviceIdentity);
}

/** Check the fields only required while a collection owns the remote. */
function hasRunSchema(doc: Record<string, unknown> & GCControlBase): doc is Record<string, unknown> & GCRunControlBase {
    return isGCDeviceIdentity(doc.owner)
        && typeof doc.runId === "string" && isNonEmptyString(doc.runId)
        && isGCGeneration(doc.targetGeneration);
}

/** Reject tombstones and conflicts before selecting a control revision. */
function hasUnambiguousRevision(doc: Record<string, unknown>): boolean {
    return !doc._deleted
        && (doc._conflicts === undefined || (Array.isArray(doc._conflicts) && doc._conflicts.length === 0));
}

/** Each device and physical database can occupy only one membership. */
function hasUniqueMembers(members: readonly GCDeviceIdentity[]): boolean {
    const deviceIds = new Set(members.map(({ deviceId }) => deviceId));
    const databaseIds = new Set(members.map(({ databaseId }) => databaseId));
    return deviceIds.size === members.length && databaseIds.size === members.length;
}

/** A run advances one generation and belongs to an enrolled member. */
function isValidRun(control: GCRunControlBase): boolean {
    // A run can advance exactly one generation and must be owned by an enrolled database.
    return isEnrolledMember(control, control.owner) && control.targetGeneration === control.completedGeneration + 1;
}

/** Validate and expose only the authoritative fields of a stored control. */
function projectCouchDBGCControl(doc: Record<string, unknown>): CouchDBGCControl {
    if (!doc || !hasControlSchema(doc) || !hasUnambiguousRevision(doc) || !hasUniqueMembers(doc.members)) {
        throw new GCStateError(INVALID_CONTROL);
    }
    const { _id, _rev, completedGeneration, members } = doc;
    const projection = { _id, _rev, completedGeneration, members };
    if (doc.state === "open") {
        return { ...projection, state: "open" };
    }
    if (!hasRunSchema(doc) || !isValidRun(doc)) {
        throw new GCStateError(INVALID_RUN);
    }
    const { owner, runId, targetGeneration } = doc;
    const run = { ...projection, owner, runId, targetGeneration };
    if (doc.state === "preparing") {
        return { ...run, state: "preparing" };
    }
    if (doc.state === "deleting" && isGCGeneration(doc.pages)) {
        return { ...run, state: "deleting", pages: doc.pages };
    }
    throw new GCStateError(INVALID_RUN);
}

/** Read the authoritative control revision and reject ambiguous ownership before using it. */
export async function readCouchDBGCControl(
    database: Pick<PouchDB.Database, "get">
): Promise<CouchDBGCControl | undefined> {
    try {
        return projectCouchDBGCControl(await database.get<Record<string, unknown>>(COUCHDB_GC_CONTROL_ID, { conflicts: true }));
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Control document observed when an operation was offered to the user. */
export type GCControlExpectation = { exists: false } | { exists: true; rev: string; runId?: string };
