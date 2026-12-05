import type PouchDB from "pouchdb-core";
import type { EntryDoc } from "@lib/common/types.ts";
import type { RemoteDBSettings } from "@lib/common/models/setting.type.ts";
import { sameDeviceDatabase, sameGcLocalBinding, type GcLocalBinding } from "../../GC/localBinding.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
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
    constructor(readonly reason: "on-demand-fetch-enabled" | "pull-required") {
        super(
            reason === "on-demand-fetch-enabled"
                ? "Turn off 'Fetch chunks on demand' to use Coordinated GC."
                : "Run a regular sync or Pull to apply the current Coordinated GC generation before Push."
        );
    }
}

/** Require ordinary Pull to replicate Chunks and their tombstones on this device. */
export function requireCouchDBGCFullPull(setting: Pick<RemoteDBSettings, "readChunksOnline">): void {
    if (setting.readChunksOnline) {
        throw new CouchDBGCTransferBlockedError("on-demand-fetch-enabled");
    }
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
