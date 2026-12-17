import { expect, it } from "vitest";
import type { DocumentID } from "@lib/common/types.ts";
import { isLegacyInlineNote, readLegacyInlineContent } from "./legacyInlineNote.ts";

const file = { _id: "note.md" as DocumentID, _rev: "1-old", ctime: 1, mtime: 2 };
it("recognises inline file revisions without a path while excluding other untyped records", () => {
    expect(isLegacyInlineNote({ ...file, data: "" })).toBe(true);
    expect(isLegacyInlineNote({ ...file, type: "notes", deleted: true })).toBe(true);
    expect(isLegacyInlineNote({ _id: "syncinfo" as DocumentID, _rev: "1-v", data: "metadata" })).toBe(false);
    expect(isLegacyInlineNote({ ...file, type: "plain", children: [], data: "" })).toBe(false);
});

it("decodes exactly once, including binary bytes and a file containing literal Base64", async () => {
    expect(await readLegacyInlineContent({ ...file, data: "U0dWc2JHOD0=" })!.text()).toBe("SGVsbG8=");
    expect(new Uint8Array(await readLegacyInlineContent({ ...file, data: "AP8=" })!.arrayBuffer())).toEqual(
        Uint8Array.of(0, 255)
    );
    expect(readLegacyInlineContent({ ...file, data: "" })?.size).toBe(0);
    expect(readLegacyInlineContent({ ...file, deleted: true })).toBeUndefined();
    expect(() => readLegacyInlineContent({ ...file, data: "not!Base64" })).toThrow();
});
