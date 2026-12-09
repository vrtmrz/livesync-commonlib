import { describe, expect, it } from "vitest";

import { splitPiecesTextV1 } from "./chunks";

function expectCompleteSurrogatePairs(pieces: string[]): void {
    for (const piece of pieces) {
        expect(piece).not.toMatch(/[\uD800-\uDFFF]/u);
    }
}

describe("splitPiecesTextV1 surrogate boundaries", () => {
    it("grows a non-plain piece when the boundary is inside an emoji", () => {
        const text = "aaa🙂Ａz";
        const pieces = [...splitPiecesTextV1(text, 4, false, 0)()];

        expect(pieces).toEqual(["aaa🙂", "Ａz"]);
        expectCompleteSurrogatePairs(pieces);
        expect(pieces.join("")).toBe(text);
    });

    it("preserves an emoji at the reported 102400-code-unit boundary", () => {
        const text = "a".repeat(102399) + "🙂" + "z";
        const pieces = [...splitPiecesTextV1(text, 102400, false, 20)()];

        expect(pieces).toHaveLength(2);
        expect(pieces[0]).toHaveLength(102401);
        expectCompleteSurrogatePairs(pieces);
        expect(pieces.join("")).toBe(text);
    });
});
