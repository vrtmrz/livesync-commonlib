import type PouchDB from "pouchdb-core";
import {
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPositiveSafeInteger,
    isRecord,
} from "../../common/utils.type.ts";
import { isErrorOfMissingDoc } from "../../pouchdb/utils_couchdb.ts";
import { requireGCPosition } from "./generationAdmission.ts";
import type { LocalGCCheckpoint, PhysicalGCPosition } from "./localGCPosition.types.ts";
import { isDigest } from "./publication.predicates.ts";

export const LOCAL_GC_POSITION_ID = "_local/livesync-gc-applied-v2";
export const DEVICE_AGREEMENT_CONTROL_ID = "livesync-gc-control-v1";

type GCPositionReader = Pick<PouchDB.Database, "get">;

async function readPositionDocument(database: GCPositionReader, id: string): Promise<unknown> {
    try {
        return await database.get(id);
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Read the one checkpoint associated with the physical PouchDB handle. */
export async function readLocalGCCheckpoint(database: GCPositionReader): Promise<LocalGCCheckpoint | undefined> {
    const doc = await readPositionDocument(database, LOCAL_GC_POSITION_ID);
    if (doc === undefined) {
        return undefined;
    }
    requireGCPosition(isRecord(doc) && doc._id === LOCAL_GC_POSITION_ID && doc.version === 2);
    const { _rev, remoteId, deviceId, databaseId, lastAppliedGC, applyingGeneration, rechecks } = doc;
    requireGCPosition(
        isNonEmptyString(_rev) &&
            isDigest(remoteId) &&
            isNonEmptyString(deviceId) &&
            isNonEmptyString(databaseId) &&
            isNonNegativeSafeInteger(lastAppliedGC)
    );
    const checkpoint = { _rev, remoteId, deviceId, databaseId, lastAppliedGC, rechecks };
    if (applyingGeneration === undefined) {
        return checkpoint;
    }
    requireGCPosition(isPositiveSafeInteger(applyingGeneration) && applyingGeneration >= lastAppliedGC);
    return { ...checkpoint, applyingGeneration };
}

/** Read the evidence needed to compare this database with another transfer participant. */
export async function readPhysicalGCPosition(database: GCPositionReader): Promise<PhysicalGCPosition> {
    const checkpoint = await readLocalGCCheckpoint(database);
    if (checkpoint) {
        if (checkpoint.applyingGeneration !== undefined) {
            return { kind: "applying", remoteId: checkpoint.remoteId };
        }
        if (checkpoint.lastAppliedGC > 0) {
            return { kind: "applied", remoteId: checkpoint.remoteId, lastAppliedGC: checkpoint.lastAppliedGC };
        }
        return { kind: "unbound" };
    }
    // Earlier previews keyed the checkpoint by remote. A transferred control can identify its origin,
    // while only the local checkpoint can establish that the generation was applied.
    const control = await readPositionDocument(database, DEVICE_AGREEMENT_CONTROL_ID);
    if (isRecord(control) && isRecord(control.gc) && isPositiveSafeInteger(control.gc.completedGeneration)) {
        requireGCPosition(isDigest(control.remoteId));
        return { kind: "applying", remoteId: control.remoteId };
    }
    return { kind: "unbound" };
}
