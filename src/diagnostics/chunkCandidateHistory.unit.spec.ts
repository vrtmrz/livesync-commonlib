import { describe, expect, it } from "vitest";
import type { EntryDoc } from "../common/types.ts";
import { classifyLeafRevision, classifyProtectedRevisionReferences, isChunkId } from "./chunkCandidateHistory.ts";

function document(fields: Record<string, unknown>): EntryDoc {
    return fields as unknown as EntryDoc;
}

describe("protected revision chunk references", () => {
    it("retains the existing non-empty Metadata chunk ID guard", () => {
        expect(isChunkId("h:")).toBe(false);
        expect(isChunkId("h:known")).toBe(true);
        expect(isChunkId("file.md")).toBe(false);
    });

    it("keeps known references and reports an incomplete child list", () => {
        expect(
            classifyProtectedRevisionReferences(
                "file",
                "1-file",
                document({ children: ["h:known", { future: true }] }),
                undefined
            )
        ).toEqual({
            chunkIds: ["h:known"],
            issue: { reason: "unsupported-references", id: "file", revision: "1-file" },
        });
    });

    it("reports exact reference evidence which disagrees with a complete body", () => {
        expect(
            classifyProtectedRevisionReferences(
                "file",
                "1-file",
                document({ children: ["h:actual"] }),
                new Set(["h:expected"])
            )
        ).toEqual({
            chunkIds: ["h:actual"],
            issue: { reason: "inconsistent-evidence", id: "file", revision: "1-file" },
        });
    });
});

describe("leaf revision history observation", () => {
    it("keeps absent, live, and tombstone leaves distinct when deciding required reads", () => {
        const absent = classifyLeafRevision("file", "3-missing", { kind: "missing" }, false);
        expect(absent).toMatchObject({
            body: undefined,
            history: undefined,
            isLive: false,
            required: true,
            issue: { reason: "revision-history-unavailable", id: "file", revision: "3-missing" },
        });

        const tombstone = document({
            _id: "file",
            _rev: "3-deleted",
            _deleted: true,
            _revisions: { start: 3, ids: ["deleted", "parent", "root"] },
        });
        const observedTombstone = classifyLeafRevision("file", "3-deleted", { kind: "body", body: tombstone }, false);
        expect(observedTombstone).toMatchObject({
            body: tombstone,
            isLive: false,
            required: false,
            history: [
                { rev: "3-deleted", status: "unknown" },
                { rev: "2-parent", status: "unknown" },
                { rev: "1-root", status: "unknown" },
            ],
        });
        expect(classifyLeafRevision("file", "3-deleted", { kind: "body", body: tombstone }, true).required).toBe(true);

        const live = document({
            _id: "file",
            _rev: "3-live",
            _revisions: { start: 3, ids: ["live", "parent", "root"] },
        });
        expect(classifyLeafRevision("file", "3-live", { kind: "body", body: live }, false)).toMatchObject({
            body: live,
            isLive: true,
            required: true,
            history: [
                { rev: "3-live", status: "unknown" },
                { rev: "2-parent", status: "unknown" },
                { rev: "1-root", status: "unknown" },
            ],
        });
    });
});
