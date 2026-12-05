import { describe, expect, it } from "vitest";
import { decodeChunkIds } from "./deviceSummaryValidation.ts";

describe("device summary chunk IDs", () => {
    it("accepts prefix-only h: IDs, removes duplicates, and sorts by code unit", () => {
        expect(decodeChunkIds(["h:z", "h:", "h:a", "h:z"])).toEqual(["h:", "h:a", "h:z"]);
    });

    it("rejects a value that is not a chunk ID list", () => {
        expect(() => decodeChunkIds(["f:metadata"])).toThrow("Invalid or unsupported device summary document");
    });
});
