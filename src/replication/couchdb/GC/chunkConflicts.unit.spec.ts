import { describe, expect, it, vi } from "vitest";
import type PouchDB from "pouchdb-core";
import type { EntryDoc } from "@lib/common/types.ts";
import { closeLosingChunkRevisions, readLosingChunkRevisions } from "./chunkConflicts.ts";

const LOSERS = [
    { id: "h:chunk", rev: "2-aaaaaaaa" },
    { id: "h:chunk", rev: "3-bbbbbbbb" },
] as const;

function database(bulkDocs: ReturnType<typeof vi.fn>) {
    return { bulkDocs } as unknown as Pick<PouchDB.Database<EntryDoc>, "bulkDocs">;
}

describe("readLosingChunkRevisions", () => {
    it("treats missing or empty conflicts as no losing leaves", () => {
        expect(readLosingChunkRevisions("h:chunk", "3-cccccccc", undefined)).toEqual([]);
        expect(readLosingChunkRevisions("h:chunk", "3-cccccccc", [])).toEqual([]);
    });

    it("returns exact unique nonwinner identities", () => {
        expect(readLosingChunkRevisions("h:chunk", "3-cccccccc", ["2-aaaaaaaa", "2-bbbbbbbb"], "1-dddddddd")).toEqual([
            { id: "h:chunk", rev: "2-aaaaaaaa" },
            { id: "h:chunk", rev: "2-bbbbbbbb" },
        ]);
    });

    it.each([
        ["malformed revision", ["invalid"]],
        ["duplicate revision", ["2-aaaaaaaa", "2-aaaaaaaa"]],
        ["winner revision", ["3-cccccccc"]],
        ["excluded revision", ["1-dddddddd"]],
        ["nonarray conflicts", "2-aaaaaaaa"],
    ] as const)("rejects %s", (_description, conflicts) => {
        expect(readLosingChunkRevisions("h:chunk", "3-cccccccc", conflicts, "1-dddddddd")).toBeUndefined();
    });
});

describe("closeLosingChunkRevisions", () => {
    it("writes one exact tombstone per observed loser using CouchDB new edits", async () => {
        const bulkDocs = vi.fn(async () =>
            LOSERS.map(({ id }, index) => ({ id, rev: `${index + 3}-deleted`, ok: true }))
        );

        await closeLosingChunkRevisions(database(bulkDocs), LOSERS);

        expect(bulkDocs).toHaveBeenCalledOnce();
        expect(bulkDocs).toHaveBeenCalledWith(
            LOSERS.map(({ id, rev }) => ({ _id: id, _rev: rev, _deleted: true })),
            { new_edits: true }
        );
    });

    it("leaves row conflicts for the caller to settle by re-observation", async () => {
        const bulkDocs = vi.fn(async () => [
            { id: LOSERS[0].id, rev: "3-deleted", ok: true },
            { id: LOSERS[1].id, error: "conflict", status: 409 },
        ]);

        await expect(closeLosingChunkRevisions(database(bulkDocs), LOSERS)).resolves.toBeUndefined();
        expect(bulkDocs).toHaveBeenCalledOnce();
    });

    it("propagates non-conflict row errors", async () => {
        const bulkDocs = vi.fn(async () => [
            { id: LOSERS[0].id, rev: "3-deleted", ok: true },
            { id: LOSERS[1].id, error: "unauthorized", status: 401, reason: "Authentication required" },
        ]);

        await expect(closeLosingChunkRevisions(database(bulkDocs), LOSERS)).rejects.toThrow(/unauthorized/i);
    });

    it("propagates transport failures and observes cancellation around the write", async () => {
        const failure = new TypeError("Connection closed");
        const bulkDocs = vi.fn().mockRejectedValue(failure);
        const remote = database(bulkDocs);
        const checkActive = vi.fn();

        await expect(closeLosingChunkRevisions(remote, LOSERS, checkActive)).rejects.toBe(failure);
        expect(checkActive).toHaveBeenCalledOnce();

        const successfulWrite = database(
            vi.fn(async () => LOSERS.map(({ id }, index) => ({ id, rev: `${index + 3}-deleted`, ok: true })))
        );
        const successfulCheck = vi.fn();
        await closeLosingChunkRevisions(successfulWrite, LOSERS, successfulCheck);
        expect(successfulCheck).toHaveBeenCalledTimes(2);

        const cancelled = new Error("Session ended");
        const cancelledCheck = vi.fn(() => {
            throw cancelled;
        });
        await expect(closeLosingChunkRevisions(remote, LOSERS, cancelledCheck)).rejects.toBe(cancelled);
        expect(bulkDocs).toHaveBeenCalledOnce();
    });
});
