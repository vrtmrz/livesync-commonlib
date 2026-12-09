import { expect, it, vi } from "vitest";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import * as retainedRefs from "@lib/replication/GC/retainedRefs.ts";
import { createGCRetainedRefContributors, isGCMetadataRef } from "@lib/replication/GC/retainedRefs.ts";
import { gcPinStore } from "@lib/replication/couchdb/GC/pinStore.ts";
import { publishGCSummaryPin, useGCPins } from "./gcPins.ts";

it("publishes live winning and conflicting revisions while excluding deletions and other document types", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const store = gcPinStore(remote, "remote", false);
        const member = { deviceId: "member", databaseId: "db" };
        await db.bulkDocs([
            { _id: "keep.md", _rev: "1-z", type: "plain", children: [] },
            { _id: "keep.md", _rev: "1-a", type: "plain", children: [] },
            { _id: "keep.md", _rev: "1-b", type: "plain", deleted: true, children: [] },
            { _id: "keep.md", _rev: "1-c", type: "leaf", data: "ignore this conflict" },
            { _id: "deleted.md", _rev: "1-deleted", type: "plain", deleted: true, children: [] },
            { _id: "mixed.md", _rev: "1-z", type: "versioninfo" },
            { _id: "mixed.md", _rev: "1-a", type: "plain", children: ["h:required"] },
            { _id: "settings", _rev: "1-settings", type: "versioninfo" },
        ], { new_edits: false });
        expect(await db.get("mixed.md")).toMatchObject({ _rev: "1-z", type: "versioninfo" });
        const readRows = retainedRefs.readGCMetadataRows;
        vi.spyOn(retainedRefs, "readGCMetadataRows").mockImplementationOnce(async (database) => [
            ...await readRows(database),
            {
                id: "tombstone.md", key: "tombstone.md", value: { rev: "1-z", deleted: true },
                doc: { _id: "tombstone.md", _rev: "1-z", type: "plain", _deleted: true, children: [] },
            },
        ]);
        await publishGCSummaryPin(db, store, member);
        expect(await store.read("summary", member)).toEqual([
            { id: "keep.md", rev: "1-z" },
            { id: "keep.md", rev: "1-a" },
            { id: "mixed.md", rev: "1-a" },
        ]);
    } finally {
        await Promise.all([db.destroy(), remote.destroy()]);
    }
});

it("keeps the previous Summary Pin when a non-deleted row lacks a document body", async () => {
    const local = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const store = gcPinStore(remote, "remote", false);
        const member = { deviceId: "member", databaseId: "db" };
        const ref = { id: "note.md", rev: "1-a" };
        if (!isGCMetadataRef(ref)) throw new Error("Invalid test reference");
        await store.publishSummary(member, async () => [ref]);
        vi.spyOn(retainedRefs, "readGCMetadataRows").mockResolvedValueOnce([
            { id: ref.id, key: ref.id, value: { rev: ref.rev } },
        ]);

        await expect(publishGCSummaryPin(local, store, member)).rejects.toThrow("missing document body");
        expect(await store.read("summary", member)).toEqual([ref]);
    } finally {
        await Promise.all([local.destroy(), remote.destroy()]);
    }
});

it("retains reachable Pins with partial coverage when another member cannot be read", async () => {
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const member = { deviceId: "available", databaseId: "db" };
        const missing = { deviceId: "unavailable", databaseId: "other" };
        const ref = { id: "note.md", rev: "1-a" };
        if (!isGCMetadataRef(ref)) throw new Error("Invalid test reference");
        const store = gcPinStore(remote, "remote", false);
        await store.publishSummary(member, async () => [ref]);
        await store.recordHistory(member, [
            { ...ref, expiresAt: Date.now() + 100_000 },
            { ...ref, rev: "1-expired", expiresAt: 1 },
        ], 0);
        const originalGet = remote.get.bind(remote);
        const get = vi.spyOn(remote, "get").mockImplementation((async (id: string) => {
            if (id.includes("unavailable")) throw new Error("member read failed");
            return await originalGet(id);
        }) as typeof remote.get);
        const collector = createGCRetainedRefContributors();
        useGCPins(collector);
        const results = await collector.collectGCRetainedRefs({
            local: remote, remote, remoteId: "remote", members: [member, missing],
            encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
        }).finally(() => get.mockRestore());
        expect(results).toEqual([
            { source: "summary-pins", requirement: "required", coverage: "partial", metadataRefs: [ref] },
            { source: "history-pins", requirement: "best-effort", coverage: "partial",
                metadataRefs: [{ ...ref, expiresAt: expect.any(Number) }] },
        ]);
    } finally {
        await remote.destroy();
    }
});

it("retains all references from a large Summary Pin", async () => {
    const remote = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const member = { deviceId: "member", databaseId: "db" };
        const ref = { id: "note.md", rev: "1-a" };
        if (!isGCMetadataRef(ref)) throw new Error("Invalid test reference");
        const refs = Array.from({ length: 200_000 }, () => ref);
        const store = gcPinStore(remote, "remote", false);
        await store.publishSummary(member, async () => refs);
        const collector = createGCRetainedRefContributors();
        useGCPins(collector);

        const [summary] = await collector.collectGCRetainedRefs({
            local: remote, remote, remoteId: "remote", members: [member],
            encrypted: false, pinCodec: PASS_THROUGH_TEXT_CODEC,
        });

        if (summary instanceof Error) throw summary;
        expect(summary).toMatchObject({ source: "summary-pins", coverage: "complete" });
        expect(summary.metadataRefs).toHaveLength(refs.length);
        expect(summary.metadataRefs?.[refs.length - 1]).toEqual(ref);
    } finally {
        await remote.destroy();
    }
});
