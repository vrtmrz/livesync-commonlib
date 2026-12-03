export type GcLocalBinding = { remoteId: string; deviceId: string; databaseId: string };

export function sameGcLocalBinding(left: GcLocalBinding, right: GcLocalBinding): boolean {
    return left.remoteId === right.remoteId && left.deviceId === right.deviceId && left.databaseId === right.databaseId;
}
