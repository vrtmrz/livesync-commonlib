export type GcLocalBinding = { remoteId: string; deviceId: string; databaseId: string };

/** A device ID and its physical database together identify an enrolment within one remote. */
export function sameDeviceDatabase(
    left: Pick<GcLocalBinding, "deviceId" | "databaseId">,
    right: Pick<GcLocalBinding, "deviceId" | "databaseId">
): boolean {
    return left.deviceId === right.deviceId && left.databaseId === right.databaseId;
}

/** Compare the remote, device, and physical database owning a local position. */
export function sameGcLocalBinding(left: GcLocalBinding, right: GcLocalBinding): boolean {
    return left.remoteId === right.remoteId && sameDeviceDatabase(left, right);
}
