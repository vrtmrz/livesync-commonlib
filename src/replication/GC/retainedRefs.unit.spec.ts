import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";
import { describe, expect, it, vi } from "vitest";
import { collectGCProtectedChunks, gcMetadataRefKey, type GCRetainedRefContribution } from "./retainedRefs.ts";

const good = { id: "good", rev: "2-valid" };
const missing = { id: "missing", rev: "1-missing" };
const deleted = { id: "deleted", rev: "2-removed" };
const invalid = { id: "invalid", rev: "1-invalid" };
const summary: GCRetainedRefContribution = { source: "summary-pins", requirement: "required", coverage: "complete" };
const history: GCRetainedRefContribution = { source: "history-pins", requirement: "best-effort", coverage: "partial" };
const unsent: GCRetainedRefContribution = { source: "unsent-local", requirement: "required", coverage: "complete" };

function fixture(contributions: (GCRetainedRefContribution | Error)[]) {
    const collectGCRetainedRefs = createGCRetainedRefContributors().collectGCRetainedRefs;
    for (const contribution of contributions) {
        collectGCRetainedRefs.addHandler(async () => {
            if (contribution instanceof Error) {
                throw contribution;
            }
            return contribution;
        });
    }
    const bulkGet = vi.fn(async () => ({
        results: [
            { id: good.id, docs: [{ ok: { _id: good.id, _rev: good.rev, type: "plain", children: ["h:resolved"] } }] },
            { id: deleted.id, docs: [{ ok: { _id: deleted.id, _rev: deleted.rev, _deleted: true } }] },
            { id: invalid.id, docs: [{ ok: { _id: invalid.id, _rev: invalid.rev, type: "plain", children: [null] } }] },
        ],
    }));
    const request = {
        local: {} as PouchDB.Database,
        remote: { bulkGet } as unknown as PouchDB.Database,
        remoteId: "remote",
        members: [],
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
    };
    return {
        bulkGet,
        collect: (alreadyResolved?: Set<string>) =>
            collectGCProtectedChunks({ collectGCRetainedRefs }, request, alreadyResolved),
    };
}

describe("Coordinated GC retained references", () => {
    it.each([
        { contributions: [summary, unsent, new Error("listener failed")], error: "listener failed" },
        { contributions: [summary], error: "Missing" },
        { contributions: [{ ...summary, coverage: "partial" as const }, unsent], error: "Incomplete" },
    ])("refuses incomplete input ($error)", async ({ contributions, error }) => {
        const { bulkGet, collect } = fixture(contributions);
        await expect(collect()).rejects.toThrow(error);
        expect(bulkGet).not.toHaveBeenCalled();
    });

    it.each([missing, deleted, invalid])("promotes shared references to required ($id)", async (ref) => {
        const { bulkGet, collect } = fixture([
            { ...history, metadataRefs: [ref] },
            { ...summary, metadataRefs: [ref] },
            unsent,
        ]);
        await expect(collect()).rejects.toThrow("Metadata revision required for Coordinated GC");
        expect(bulkGet).toHaveBeenCalledExactlyOnceWith({ docs: [ref] });
    });

    it("unions direct and resolved chunks, skips known revisions and tolerates missing best-effort refs", async () => {
        const known = { id: "known", rev: "1-existing" };
        const { bulkGet, collect } = fixture([
            { ...summary, metadataRefs: [good, known] },
            { ...history, metadataRefs: [good, missing] },
            { ...unsent, chunkIds: ["h:direct", "h:resolved"] },
        ]);
        await expect(collect(new Set([gcMetadataRefKey(known)]))).resolves.toEqual(new Set(["h:direct", "h:resolved"]));
        expect(bulkGet).toHaveBeenCalledExactlyOnceWith({ docs: [good, missing] });
    });
});
