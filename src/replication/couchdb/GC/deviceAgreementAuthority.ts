import { readMetadataChunkReferences } from "../../../common/metadataChunkReferences.ts";
import type { EntryDoc } from "../../../common/types.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "../../GC/localGCPosition.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "../../GC/membership.types.ts";
import { parseRevisionIdentifier } from "../../../pouchdb/revisionIdentity.ts";
import { decodeGcGenerationControl } from "./generation.ts";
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

export type { DeviceAgreementAuthority, DeviceAgreementMember } from "../../GC/membership.types.ts";

export { DEVICE_AGREEMENT_CONTROL_ID } from "../../GC/localGCPosition.ts";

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
    "excluded",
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
    return decodeAgreementBindings(value);
}

function decodeAgreementBindings(value: readonly unknown[]): DeviceAgreementMember[] {
    const members: DeviceAgreementMember[] = [];
    const seen = new Set<string>();
    for (const raw of value) {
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
            (document.version === 1 || document.version === 2) &&
            isDigest(remoteId)
    );
    const members = decodeAgreementMembers(document.members);
    const gc = document.gc === undefined ? undefined : decodeGcGenerationControl(document.gc);
    if (document.version === 1) {
        requireAuthority(document.excluded === undefined);
        return { revision, remoteId, members, gc };
    }

    requireAuthority(gc !== undefined && Array.isArray(document.excluded));
    const excluded = decodeAgreementBindings(document.excluded);
    const activeIds = new Set(members.map(({ deviceId }) => deviceId));
    requireAuthority(!excluded.some(({ deviceId }) => activeIds.has(deviceId)));
    requireAuthority(
        [...members, ...excluded].every(({ floor }) => !floor || floor.lastAppliedGC <= gc.completedGeneration)
    );
    return { revision, remoteId, members, excluded, gc };
}

/** Identifies a supported control document that contains no file references. */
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

export function isMissingDeviceAgreementControl(rows: readonly unknown[]): boolean {
    const row = rows[0];
    return (
        rows.length === 1 &&
        isRecord(row) &&
        row.key === DEVICE_AGREEMENT_CONTROL_ID &&
        row.error === "not_found" &&
        hasOnlyKeys(row, ["key", "error"])
    );
}

export type DeviceAgreementProjectionMode = "strict" | "knownEnrolments" | "freshFetch" | "freshFetchDiscovery";

/** Projects the keyed CouchDB result, preserving the distinction between missing and deleted. */
export function projectDeviceAgreementAuthority(
    rows: readonly unknown[],
    remoteId: string,
    deviceIds: readonly string[],
    local: Pick<DeviceAgreementMember, "deviceId" | "databaseId">,
    mode: DeviceAgreementProjectionMode = "strict"
): DeviceAgreementAuthority {
    requireAuthority(Array.isArray(rows) && rows.length === 1);
    const row = rows[0];
    requireAuthority(isRecord(row) && row.key === DEVICE_AGREEMENT_CONTROL_ID);
    if (isMissingDeviceAgreementControl(rows)) {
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
    const { revision, remoteId: documentRemoteId, members, excluded, gc } = decodeAgreementControl(doc);
    requireAuthority(value.rev === revision && documentRemoteId === remoteId);
    const excludedIds = new Set(excluded?.map(({ deviceId }) => deviceId));
    const effectiveIds = deviceIds.filter((id) => !excludedIds.has(id));
    const own = members.find(({ deviceId }) => deviceId === local.deviceId);
    const verifiedOwn = own !== undefined && own.databaseId === local.databaseId;
    requireAuthority(own === undefined || verifiedOwn || mode === "freshFetchDiscovery");
    const ids = new Set(effectiveIds);
    requireAuthority(ids.size === effectiveIds.length);
    const forFreshFetch = mode === "freshFetch" || mode === "freshFetchDiscovery";
    if (forFreshFetch && !excludedIds.has(local.deviceId)) {
        // Only the physical database completing its Fetch can reconcile its own Milestone record.
        if (verifiedOwn) {
            ids.add(local.deviceId);
        } else if (!own) {
            ids.delete(local.deviceId);
        }
    }
    if (mode === "knownEnrolments") {
        const memberIds = new Set(members.map(({ deviceId }) => deviceId));
        requireAuthority(effectiveIds.every((deviceId) => memberIds.has(deviceId)));
    } else {
        requireAuthority(members.length === ids.size && members.every(({ deviceId }) => ids.has(deviceId)));
    }
    return {
        revision,
        deviceIds: [...ids].sort(compareStrings),
        members,
        ...(excluded !== undefined ? { excluded } : {}),
        ...(gc ? { gc } : {}),
    };
}

function hasNoConflicts(value: unknown): boolean {
    return value === undefined || (Array.isArray(value) && value.length === 0);
}

/** Classify this protocol's validated control document alongside ordinary Metadata. */
export function readCouchDBMetadataChunkReferences(doc: EntryDoc) {
    return readMetadataChunkReferences(doc, isDeviceAgreementControlDocument);
}
