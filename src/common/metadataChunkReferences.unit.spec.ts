import { describe, expect, it, vi } from "vitest";
import { EntryTypes, type EntryDoc } from "./types.ts";
import { readMetadataChunkReferences } from "./metadataChunkReferences.ts";
import { isMetadataChunkId } from "./typeUtils.chunk.ts";

function document(fields: Record<string, unknown>): EntryDoc {
    return fields as unknown as EntryDoc;
}

describe("metadata chunk references", () => {
    it("retains valid child references when another child is unsupported", () => {
        expect(
            readMetadataChunkReferences(document({ children: ["h:", "h:known", { future: "h:unknown" }, "h:other"] }))
        ).toEqual({ chunkIds: ["h:known", "h:other"], complete: false });
        expect(isMetadataChunkId("h:")).toBe(false);
        expect(isMetadataChunkId("h:known")).toBe(true);
    });

    it("recognises the shared tombstone allowlist, inline legacy Metadata, and non-chunk records", () => {
        expect(
            readMetadataChunkReferences(
                document({
                    _id: "file",
                    _rev: "2-deleted",
                    _deleted: true,
                    _revisions: { start: 2, ids: ["deleted"] },
                })
            )
        ).toEqual({ chunkIds: [], complete: true });
        expect(readMetadataChunkReferences(document({ _deleted: true, unexpected: true })).complete).toBe(false);
        expect(readMetadataChunkReferences(document({ type: EntryTypes.NOTE_LEGACY, data: ["inline"] }))).toEqual({
            chunkIds: [],
            complete: true,
        });
        expect(readMetadataChunkReferences(document({ type: EntryTypes.CHUNK_PACK }))).toEqual({
            chunkIds: [],
            complete: true,
        });
        expect(readMetadataChunkReferences(document({ type: "future-record" })).complete).toBe(false);
    });

    it("applies an entrypoint-specific no-reference validator only when children are absent", () => {
        const isControlDocument = vi.fn((fields: Record<string, unknown>) => fields._id === "supported-control");
        expect(readMetadataChunkReferences(document({ _id: "supported-control" }), isControlDocument)).toEqual({
            chunkIds: [],
            complete: true,
        });
        expect(isControlDocument).toHaveBeenCalledOnce();

        isControlDocument.mockClear();
        expect(
            readMetadataChunkReferences(
                document({ _id: "supported-control", children: ["unsupported"] }),
                isControlDocument
            )
        ).toEqual({ chunkIds: [], complete: false });
        expect(isControlDocument).not.toHaveBeenCalled();
    });
});
