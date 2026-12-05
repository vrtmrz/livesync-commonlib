import type PouchDB from "pouchdb-core";
import type { EntryDoc } from "@lib/common/types.ts";
import { isRecord } from "@lib/common/utils.type.ts";
import type { RemoteDBSettings } from "@lib/common/models/setting.type.ts";
import type { PhysicalGCPosition } from "../../GC/localGCPosition.types.ts";
import { sameDeviceDatabase, sameGcLocalBinding, type GcLocalBinding } from "../../GC/localBinding.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    isMissingDeviceAgreementControl,
    projectDeviceAgreementAuthority,
    type DeviceAgreementAuthority,
    type DeviceAgreementProjectionMode,
} from "./deviceAgreementAuthority.ts";

/** The remote control and physical database observed when admitting one transfer. */
export type GCTransferAdmission = {
    binding: GcLocalBinding;
    authority: DeviceAgreementAuthority;
    deviceIds: readonly string[];
};

export class GcAdmissionChangedError extends Error {}

/** A transfer refused by the Coordinated GC admission policy. */
export class CouchDBGCTransferBlockedError extends Error {
    constructor(readonly reason: keyof typeof TRANSFER_REFUSAL_MESSAGES) {
        super(TRANSFER_REFUSAL_MESSAGES[reason]);
    }
}

const TRANSFER_REFUSAL_MESSAGES = {
    "on-demand-fetch-enabled": "Turn off 'Fetch chunks on demand' to use Coordinated GC.",
    "pull-required": "Run a regular sync or Pull to apply the current Coordinated GC generation before Push.",
    "different-gc-remote":
        "This local database contains Coordinated GC changes from a different or unverified CouchDB remote. Save any unsynchronised edits, then reset synchronisation on this device and Fetch from the configured CouchDB remote.",
} as const;

/** Require ordinary Pull to replicate Chunks and their tombstones on this device. */
export function requireCouchDBGCFullPull(setting: Pick<RemoteDBSettings, "readChunksOnline">, usesGC: boolean): void {
    if (usesGC && setting.readChunksOnline) {
        throw new CouchDBGCTransferBlockedError("on-demand-fetch-enabled");
    }
}

/** Require a new local database before exchanging GC changes with a different remote. */
export function requireCouchDBGCPhysicalBinding(position: PhysicalGCPosition, remoteId?: string): void {
    if (position.kind !== "unbound" && position.remoteId !== remoteId) {
        throw new CouchDBGCTransferBlockedError("different-gc-remote");
    }
}

/** Keep a foreign or conflicted authority document out of a G0 database's outbound replication. */
export function requiresGCControlPushFilter(rows: readonly unknown[], remoteId: string): boolean {
    if (isMissingDeviceAgreementControl(rows)) {
        return false;
    }
    const row = rows[0];
    const control = isRecord(row) ? row.doc : undefined;
    return (
        !isRecord(control) ||
        control.remoteId !== remoteId ||
        (Array.isArray(control._conflicts) && control._conflicts.length > 0)
    );
}

/** Preserve ordinary Push for every document except the foreign GC control. */
export function excludesGCControl(document: EntryDoc): boolean {
    return document._id !== DEVICE_AGREEMENT_CONTROL_ID;
}

/** A changed control revision or database binding invalidates this transfer's observation. */
export function isSameGCAdmission(previous: GCTransferAdmission, current: GCTransferAdmission): boolean {
    return (
        previous.authority.revision === current.authority.revision &&
        sameGcLocalBinding(previous.binding, current.binding)
    );
}

/** An enrolled collector can serve retained bytes after a generation opens with a complete roster. */
export function canServiceGCRepairs({ binding, authority }: GCTransferAdmission): boolean {
    const { gc, members, deviceIds } = authority;
    return (
        gc?.state === "open" &&
        gc.completedGeneration > 0 &&
        members?.length === deviceIds.length &&
        members.some((member) => sameDeviceDatabase(member, binding))
    );
}

/** Read the shared control on the CouchDB connection being admitted. */
export async function readGcControlRows(remote: Pick<PouchDB.Database<EntryDoc>, "allDocs">) {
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
