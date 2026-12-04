import { EventEmitter } from "node:events";
import type PouchDB from "pouchdb-core";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { describe, expect, it, vi } from "vitest";
import type { EntryDoc } from "@lib/common/types.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "./deviceAgreementAuthority.ts";
import { watchGCControlChanges } from "./controlChanges.ts";

function createChangesFeedDouble() {
    const completion = promiseWithResolvers<PouchDB.Core.ChangesResponse<EntryDoc>>();
    const feed = Object.assign(new EventEmitter(), {
        cancel: vi.fn(() => {
            queueMicrotask(() => {
                completion.resolve({ status: "cancelled", last_seq: 0, results: [] });
            });
        }),
        then: completion.promise.then.bind(completion.promise),
    }) as unknown as PouchDB.Core.Changes<EntryDoc>;
    return { completion, feed, cancel: feed.cancel };
}

describe("GC control change watch", () => {
    it("subscribes from the captured sequence, ignores the admitted revision, and closes cleanly", async () => {
        const changesFeed = createChangesFeedDouble();
        const changes = vi.fn(() => changesFeed.feed);
        const remote = { changes } as unknown as PouchDB.Database<EntryDoc>;
        const watch = watchGCControlChanges(remote, 17, "1-admitted");
        let notified = false;
        void watch.notification.then(() => {
            notified = true;
        });

        expect(changes).toHaveBeenCalledWith({
            since: 17,
            live: true,
            doc_ids: [DEVICE_AGREEMENT_CONTROL_ID],
            return_docs: false,
        });
        changesFeed.feed.emit("change", {
            id: DEVICE_AGREEMENT_CONTROL_ID,
            seq: 18,
            changes: [{ rev: "1-admitted" }],
        });
        await Promise.resolve();
        expect(notified).toBe(false);

        changesFeed.feed.emit("change", {
            id: DEVICE_AGREEMENT_CONTROL_ID,
            seq: 19,
            changes: [{ rev: "1-admitted" }, { rev: "2-next" }],
        });
        await expect(watch.notification).resolves.toEqual({ kind: "changed" });
        await watch.close();

        expect(changesFeed.cancel).toHaveBeenCalledOnce();
        await changesFeed.completion.promise;
    });

    it("reports a feed error and still cancels the subscription", async () => {
        const changesFeed = createChangesFeedDouble();
        const remote = { changes: vi.fn(() => changesFeed.feed) } as unknown as PouchDB.Database<EntryDoc>;
        const watch = watchGCControlChanges(remote, 23, "4-admitted");
        const error = new Error("changes request failed");

        changesFeed.feed.emit("error", error);
        await expect(watch.notification).resolves.toEqual({ kind: "error", error });
        await watch.close();

        expect(changesFeed.cancel).toHaveBeenCalledOnce();
        await changesFeed.completion.promise;
    });
});
