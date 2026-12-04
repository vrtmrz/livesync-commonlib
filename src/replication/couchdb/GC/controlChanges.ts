import type PouchDB from "pouchdb-core";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import type { EntryDoc } from "@lib/common/types.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "./deviceAgreementAuthority.ts";

export type GCControlChangeNotification = { kind: "changed" } | { kind: "error"; error: unknown };

export type GCControlChangeWatch = {
    notification: Promise<GCControlChangeNotification>;
    close: () => Promise<void>;
};

/** A missing control at admission is represented by null. An unchecked connection has no revision. */
export function receivedGCControlChange(
    admittedRevision: string | null | undefined,
    docs: readonly { _id: string; _rev?: string }[]
): boolean {
    return (
        admittedRevision !== undefined &&
        docs.some((doc) => doc._id === DEVICE_AGREEMENT_CONTROL_ID && doc._rev !== admittedRevision)
    );
}

/** Cancel only the active transfer and wait for it to settle before rechecking its admission. */
export async function stopForGCReadmission(
    transfer: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>
) {
    transfer.cancel();
    await transfer;
    return { action: "NEED_RESURRECT" } as const;
}

/** Observe only control changes after a sequence captured before GC admission. */
export function watchGCControlChanges(
    remote: PouchDB.Database<EntryDoc>,
    since: number | string,
    admittedRevision: string
): GCControlChangeWatch {
    const notification = promiseWithResolvers<GCControlChangeNotification>();
    let closed = false;
    const report = (result: GCControlChangeNotification) => notification.resolve(result);
    const feed = remote.changes({
        since,
        live: true,
        doc_ids: [DEVICE_AGREEMENT_CONTROL_ID],
        return_docs: false,
    });
    feed.on("change", (change) => {
        if (change.id !== DEVICE_AGREEMENT_CONTROL_ID) return;
        if (change.changes.length > 0 && change.changes.every(({ rev }) => rev === admittedRevision)) return;
        report({ kind: "changed" });
    });
    feed.on("error", (error) => report({ kind: "error", error }));
    void Promise.resolve(feed).then(
        () => {
            if (!closed) {
                report({ kind: "error", error: new Error("The CouchDB garbage-collection control feed stopped.") });
            }
        },
        (error: unknown) => report({ kind: "error", error })
    );
    return {
        notification: notification.promise,
        async close() {
            if (closed) return;
            closed = true;
            try {
                feed.cancel();
                await feed;
            } catch {
                // The owned remote connection is closing; a cancelled or failed feed is already settled.
            }
        },
    };
}
