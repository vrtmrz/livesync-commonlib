import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { E2EEAlgorithms, type EntryDoc } from "@lib/common/types.ts";
import { enableEncryption } from "@lib/pouchdb/encryption.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { publishGCSummaryPin, useGCPins } from "@lib/serviceFeatures/gcPins.ts";
import { expect, it, vi } from "vitest";
import { createGCPinCodec, gcPinStore } from "./pinStore.ts";

it.each([false, true])("stores and collects Summary and History pins (strict E2EE: %s)", async (encrypted) => {
    const name = crypto.randomUUID();
    const remote = new PouchDB<EntryDoc>(name, { adapter: "memory" });
    const local = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const member = { deviceId: "device", databaseId: "db" };
    const absent = { deviceId: "absent", databaseId: "db" };
    const passphrase = "pin-test-passphrase";
    const getSalt = async () => new Uint8Array(16).fill(7);
    const pinCodec = encrypted ? createGCPinCodec(passphrase, getSalt) : PASS_THROUGH_TEXT_CODEC;
    if (encrypted) {
        enableEncryption(remote, passphrase, false, false, getSalt, E2EEAlgorithms.V2);
    }
    try {
        const id = "private/folder/note.md";
        const { rev } = await local.put({ _id: id, type: "plain", children: [], path: id });
        await local.put({ _id: "h:metadata-shaped-chunk", type: "plain", children: [] });
        const store = gcPinStore(remote, "remote", encrypted, pinCodec);
        await publishGCSummaryPin(local, store, member);
        const live = { id, rev: "1-live", expiresAt: Date.now() + 60_000 };
        const expired = { id, rev: "1-expired", expiresAt: 1 };
        await store.recordHistory(member, [live, expired], 0);
        const pinId = `_local/livesync-gc-pin-v1-summary-${encodeURIComponent(JSON.stringify(["device", "db"]))}`;
        const saved = await remote.get(pinId);
        if (encrypted) {
            expect(saved).toHaveProperty("ciphertext");
            expect(JSON.stringify(saved)).not.toContain(id);
            expect(await gcPinStore(remote, "remote", false).read("summary", member)).toBeUndefined();
        } else {
            expect(saved).toHaveProperty("refs", [{ id, rev }]);
        }
        expect((await remote.allDocs()).rows).toEqual([]);
        const collectGCRetainedRefs = createGCRetainedRefContributors().collectGCRetainedRefs;
        useGCPins({ collectGCRetainedRefs });
        const request = { remote, local, remoteId: "remote", members: [member], encrypted, pinCodec };
        expect(await collectGCRetainedRefs(request)).toEqual([
            { source: "summary-pins", requirement: "required", coverage: "complete", metadataRefs: [{ id, rev }] },
            { source: "history-pins", requirement: "best-effort", coverage: "complete", metadataRefs: [live] },
        ]);
        expect(await collectGCRetainedRefs({ ...request, members: [member, absent] })).toMatchObject([
            { coverage: "partial" },
            { coverage: "partial", metadataRefs: [live] },
        ]);
        expect(await collectGCRetainedRefs({ ...request, remoteId: "another" })).toMatchObject([
            { coverage: "partial", metadataRefs: [] },
            { coverage: "partial", metadataRefs: [] },
        ]);
        await store.pruneHistory(member);
        expect(await store.read("history", member)).toEqual([live]);
    } finally {
        await remote.destroy();
        await local.destroy();
    }
});

it("refuses encrypted Pin operations without a codec before touching the remote", () => {
    const db = { get: vi.fn(), put: vi.fn() };
    expect(() => gcPinStore(db as unknown as PouchDB.Database, "remote", true)).toThrow("encryption codec");
    expect(db.get).not.toHaveBeenCalled();
    expect(db.put).not.toHaveBeenCalled();
});

it("serialises the Summary scan and publication across handles for the same member", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const member = { deviceId: "device", databaseId: "db" };
    const firstStore = gcPinStore(db, "remote", false);
    const laterStore = gcPinStore(db, "remote", false);
    const started = promiseWithResolvers<void>();
    const release = promiseWithResolvers<void>();
    const before = { id: "note", rev: "1-first" };
    const after = { id: "note", rev: "2-later" };
    const first = firstStore.publishSummary(member, async () => {
        started.resolve();
        await release.promise;
        return [before];
    });
    await started.promise;
    const scan = vi.fn(async () => [after]);
    const later = laterStore.publishSummary(member, scan);
    try {
        await Promise.resolve();
        expect(scan).not.toHaveBeenCalled();
        release.resolve();
        await first;
        await expect(later).resolves.toEqual([before]);
        await expect(laterStore.read("summary", member)).resolves.toEqual([after]);
    } finally {
        release.resolve();
        await Promise.allSettled([first, later]);
        await db.destroy();
    }
});
