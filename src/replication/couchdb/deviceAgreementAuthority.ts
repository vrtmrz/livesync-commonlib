import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import { decodeGcGenerationControl, type GcGenerationControl } from "./gcGeneration.ts";
import {
    compareStrings,
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
    requireValid,
    validParticipantCount,
} from "./deviceSummaryValidation.ts";

export const DEVICE_AGREEMENT_CONTROL_ID = "livesync-gc-control-v1";

export interface DeviceAgreementMember {
    deviceId: string;
    databaseId: string;
    floor?: { publication: number; fingerprint: string; lastAppliedGC: number };
}

export type DeviceAgreementAuthority = {
    revision: string | null;
    deviceIds: readonly string[];
    members?: readonly DeviceAgreementMember[];
    gc?: GcGenerationControl;
};

const CONTROL_FIELDS = [
    "_id",
    "_rev",
    "_revisions",
    "_revs_info",
    "_deleted",
    "_conflicts",
    "_deleted_conflicts",
    "version",
    "remoteId",
    "members",
    "gc",
];

function requireAuthority(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("The remote agreement membership is unavailable.");
    }
}

function decodeFloor(value: unknown): NonNullable<DeviceAgreementMember["floor"]> {
    requireValid(isRecord(value) && hasOnlyKeys(value, ["publication", "fingerprint", "lastAppliedGC"]));
    const { publication, fingerprint, lastAppliedGC } = value;
    requireValid(isPublication(publication) && isDigest(fingerprint) && isNonNegativeSafeInteger(lastAppliedGC));
    return { publication, fingerprint, lastAppliedGC };
}

export function decodeAgreementMembers(value: unknown): DeviceAgreementMember[] {
    requireValid(Array.isArray(value) && validParticipantCount(value.length));
    const members: DeviceAgreementMember[] = [];
    const seen = new Set<string>();
    for (const raw of value as unknown[]) {
        requireValid(isRecord(raw) && hasOnlyKeys(raw, ["deviceId", "databaseId", "floor"]));
        const { deviceId, databaseId, floor } = raw;
        requireValid(isNonEmptyString(deviceId) && isNonEmptyString(databaseId) && !seen.has(deviceId));
        seen.add(deviceId);
        members.push(
            floor === undefined ? { deviceId, databaseId } : { deviceId, databaseId, floor: decodeFloor(floor) }
        );
    }
    return members.sort((left, right) => compareStrings(left.deviceId, right.deviceId));
}

function decodeAgreementControl(document: unknown) {
    requireAuthority(isRecord(document));
    const { _rev: revision, remoteId } = document;
    requireAuthority(
        document._id === DEVICE_AGREEMENT_CONTROL_ID &&
            typeof revision === "string" &&
            parseRevisionIdentifier(revision) &&
            (document._deleted === undefined || document._deleted === false) &&
            hasNoConflicts(document._conflicts) &&
            hasNoConflicts(document._deleted_conflicts) &&
            document.version === 1 &&
            isDigest(remoteId)
    );
    const members = decodeAgreementMembers(document.members);
    const gc = document.gc === undefined ? undefined : decodeGcGenerationControl(document.gc);
    return { revision, remoteId, members, gc };
}

/** Identifies a supported v1 control document that contains no file references. */
export function isDeviceAgreementControlDocument(document: unknown): boolean {
    if (!isRecord(document) || document._id !== DEVICE_AGREEMENT_CONTROL_ID || !hasOnlyKeys(document, CONTROL_FIELDS)) {
        return false;
    }
    try {
        decodeAgreementControl(document);
        return true;
    } catch {
        return false;
    }
}

/** Projects the keyed CouchDB result, preserving the distinction between missing and deleted. */
export function projectDeviceAgreementAuthority(
    rows: readonly unknown[],
    remoteId: string,
    deviceIds: readonly string[],
    local: Pick<DeviceAgreementMember, "deviceId" | "databaseId">
): DeviceAgreementAuthority {
    requireAuthority(Array.isArray(rows) && rows.length === 1);
    const row = rows[0];
    requireAuthority(isRecord(row) && row.key === DEVICE_AGREEMENT_CONTROL_ID);
    if (row.error === "not_found" && hasOnlyKeys(row, ["key", "error"])) {
        return { revision: null, deviceIds };
    }

    const { doc, value } = row;
    requireAuthority(
        row.id === DEVICE_AGREEMENT_CONTROL_ID &&
            row.error === undefined &&
            isRecord(value) &&
            (value.deleted === undefined || value.deleted === false) &&
            isRecord(doc)
    );
    const { revision, remoteId: documentRemoteId, members, gc } = decodeAgreementControl(doc);
    requireAuthority(value.rev === revision && documentRemoteId === remoteId);
    const ids = new Set(deviceIds);
    requireAuthority(members.length === ids.size && members.every(({ deviceId }) => ids.has(deviceId)));
    const own = members.find(({ deviceId }) => deviceId === local.deviceId);
    requireAuthority(own === undefined || own.databaseId === local.databaseId);
    return { revision, deviceIds, members, ...(gc ? { gc } : {}) };
}

function hasNoConflicts(value: unknown): boolean {
    return value === undefined || (Array.isArray(value) && value.length === 0);
}
