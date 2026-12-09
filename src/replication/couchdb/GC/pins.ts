import type { RemoteDBSettings } from "@lib/common/types.ts";
import { readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { publishGCSummaryPin } from "@lib/serviceFeatures/gcPins.ts";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { isEnrolledMember, readCouchDBGCControl } from "./controlDocument.ts";
import { createGCPinCodecForSettings, gcPinStore } from "./pinStore.ts";

const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Publish retained revisions only for the current enrolled database on an open remote. */
export async function publishCouchDBGCPins(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    remoteId: string | undefined,
    settings: Pick<RemoteDBSettings, "encrypt" | "passphrase">,
    getSalt: () => Promise<Uint8Array<ArrayBuffer>>,
    log: (error: unknown) => void
): Promise<void> {
    if (!remoteId) {
        return;
    }
    try {
        const control = await readCouchDBGCControl(remote);
        if (control?.state !== "open") {
            return;
        }
        const position = await readLocalGCPosition(local);
        if (position?.remoteId !== remoteId || position.databaseId !== (await physicalDatabaseId(local))) {
            return;
        }
        if (!isEnrolledMember(control, position)) {
            return;
        }
        if ((await readCouchDBGCRemoteId(remote)) !== remoteId) {
            return;
        }

        const store = gcPinStore(remote, remoteId, settings.encrypt, createGCPinCodecForSettings(settings, getSalt));
        const replaced = await publishGCSummaryPin(local, store, position);
        const now = Date.now();
        if (replaced.length) {
            await store.recordHistory(
                position,
                replaced.map((ref) => ({ ...ref, expiresAt: now + HISTORY_RETENTION_MS })),
                now
            );
        } else {
            await store.pruneHistory(position, now);
        }
    } catch (error) {
        log(error);
    }
}
