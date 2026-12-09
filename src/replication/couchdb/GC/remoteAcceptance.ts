import { readCouchDBRemoteIdentity } from "@lib/replication/couchdb/remoteIdentity.ts";
import { GCRemoteMismatchError, GCSettingsIncompatibleError } from "@lib/replication/GC/errors.ts";
import { type EntryDoc } from "@lib/common/types.ts";
import type { OwnedCouchDBConnection } from "@lib/services/base/RemoteConnection.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import {
    assertLocalGCRemote,
    isLocalGCPositionBound,
    positionForGCRemote,
    readLocalGCPosition,
} from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { throwIfAborted } from "@lib/common/cancellation.ts";
import { isGCControlDocument, readCouchDBGCControl } from "./controlDocument.ts";

/** Settings checked before using a CouchDB remote with Coordinated GC. */
export interface CouchDBGCSettings {
    useCoordinatedGC?: boolean;
    readChunksOnline?: boolean;
    useEden?: boolean;
}

/** A connection admitted for GC with its remote identity and deferred local binding. */
export interface GCCompatibleCouchDBConnection<T extends object> extends OwnedCouchDBConnection<T> {
    readonly bindGCPosition?: (signal?: AbortSignal) => Promise<void>;
    readonly gcRemoteId?: string;
}

/** Require the device to opt in when it supplies the preference and keep all Chunks available locally. */
function assertCouchDBGCSettings(gcEnabled: boolean, settings: CouchDBGCSettings): void {
    if (!gcEnabled) {
        return;
    }
    if (settings.useCoordinatedGC === false) {
        throw new GCSettingsIncompatibleError(
            "Please enable 'Use Coordinated Garbage Collection' before connecting to a Coordinated GC remote.",
            { reason: "opt-in-required" }
        );
    }
    // Other hosts and low-level callers can bypass SettingService adjustment.
    if (settings.readChunksOnline) {
        throw new GCSettingsIncompatibleError(
            "Please turn off 'Fetch chunks on demand' before connecting to a Coordinated GC remote.",
            { reason: "read-chunks-online" }
        );
    }
    if (settings.useEden) {
        throw new GCSettingsIncompatibleError(
            "Please turn off 'Incubate Chunks in Document' before connecting to a Coordinated GC remote.",
            { reason: "use-eden" }
        );
    }
}

/** Leave the authoritative remote control out of an ordinary Push. */
function excludeGCControl(document: { _id: string }): boolean {
    return !isGCControlDocument(document);
}

/** Reject an unidentifiable remote when its state depends on a particular incarnation. */
function assertCouchDBGCRemoteId(remoteId: string | undefined): asserts remoteId is string {
    if (remoteId === undefined) {
        throw new GCRemoteMismatchError(
            "The CouchDB remote has no valid stored milestone creation time for Coordinated GC."
        );
    }
}

export { readCouchDBRemoteIdentity as readCouchDBGCRemoteId };

/** Check the caller's expected identity before a coordinated operation. */
export async function assertCouchDBGCRemoteAccepted(
    remote: PouchDB.Database,
    remoteId: string,
    settings: CouchDBGCSettings
): Promise<void> {
    assertCouchDBGCSettings(true, settings);
    const actual = await readCouchDBRemoteIdentity(remote);
    assertCouchDBGCRemoteId(actual);
    if (actual !== remoteId) {
        throw new GCRemoteMismatchError(
            "The CouchDB remote changed during Coordinated GC admission. Please reconnect."
        );
    }
}

/**
 * Admit a CouchDB connection without binding the local checkpoint before replication owns it.
 * @typeParam T - The document type expected by the owner.
 * @param connection - The opened remote and its owner.
 * @param settings - Settings to validate for the selected remote.
 * @param local - The physical database to compare, if it has been opened.
 * @param deviceId - The local device identity, or an empty string during Fetch.
 * @param fastFetch - The identity evidence already verified during Fetch.
 * @returns The admitted connection, with deferred checkpoint binding when appropriate.
 */
export async function verifyCouchDBGCAcceptance<T extends object>(
    connection: OwnedCouchDBConnection<T>,
    settings: CouchDBGCSettings,
    local: PouchDB.Database<EntryDoc> | undefined,
    deviceId: string,
    fastFetch?: { remoteId: string | undefined }
): Promise<GCCompatibleCouchDBConnection<T>> {
    const control = await readCouchDBGCControl(connection.db);
    assertCouchDBGCSettings(control !== undefined, settings);
    // Fast Fetch has already checked the same identity for cursor reuse.
    const fastFetchRemoteId = fastFetch?.remoteId;
    const position = local && (await readLocalGCPosition(local));
    const requiresIdentity = control !== undefined || isLocalGCPositionBound(position);
    let remoteId = fastFetchRemoteId;
    if (!fastFetch && (requiresIdentity || position)) {
        remoteId = await readCouchDBRemoteIdentity(connection.db);
    }
    if (requiresIdentity) {
        assertCouchDBGCRemoteId(remoteId);
    }
    const compatibleConnection =
        remoteId !== undefined || fastFetch ? { ...connection, gcRemoteId: remoteId } : connection;
    if (local && remoteId !== undefined && isLocalGCPositionBound(position)) {
        assertLocalGCRemote(position, remoteId, await physicalDatabaseId(local));
        return compatibleConnection;
    }
    const hasCheckpoint = position !== undefined;
    const hasDeviceOnConfiguredRemote = control !== undefined && deviceId !== "";
    const canBind = hasCheckpoint || hasDeviceOnConfiguredRemote;
    if (!local || !canBind) return compatibleConnection;
    return {
        ...compatibleConnection,
        bindGCPosition: (signal) => bindLocalGCPosition(local, connection.db, deviceId, remoteId, requiresIdentity, signal),
    };
}

/** Bind only after re-reading the local position under the exclusive write lock. */
async function bindLocalGCPosition(
    database: PouchDB.Database,
    remote: PouchDB.Database,
    deviceId: string,
    remoteId: string | undefined,
    requiresIdentity: boolean,
    signal?: AbortSignal
): Promise<void> {
    await withExclusivePhysicalDatabaseWrite(database, async () => {
        const current = await readLocalGCPosition(database);
        const boundRemoteId = await readCouchDBRemoteIdentity(remote);
        if (requiresIdentity || isLocalGCPositionBound(current)) {
            assertCouchDBGCRemoteId(boundRemoteId);
        }
        if (boundRemoteId === undefined) return;
        if (remoteId !== undefined && boundRemoteId !== remoteId) {
            throw new GCRemoteMismatchError(
                "The CouchDB remote changed during Coordinated GC admission. Please reconnect."
            );
        }
        const identity = {
            deviceId: current?.deviceId ?? deviceId,
            databaseId: await physicalDatabaseId(database),
        };
        const next = positionForGCRemote(current, boundRemoteId, identity);
        if (next !== current) {
            throwIfAborted(signal);
            await database.put(next);
        }
    });
}

/** Keep the remote control revision out of ordinary replication writes. */
export function couchDBPushOptions(): PouchDB.Replication.ReplicateOptions {
    // The control is authored on CouchDB. Ordinary Push must not replay its local history.
    return { filter: excludeGCControl };
}
