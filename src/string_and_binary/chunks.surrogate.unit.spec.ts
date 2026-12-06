import { describe, expect, it } from "vitest";

import { splitPiecesTextV1 } from "./chunks";

function expectCompleteSurrogatePairs(pieces: string[]): void {
    for (const piece of pieces) {
        for (let i = 0; i < piece.length; i++) {
            const code = piece.charCodeAt(i);
            if (code >= 0xd800 && code <= 0xdbff) {
                expect(i + 1).toBeLessThan(piece.length);
                expect(piece.charCodeAt(i + 1)).toBeGreaterThanOrEqual(0xdc00);
                expect(piece.charCodeAt(i + 1)).toBeLessThanOrEqual(0xdfff);
                i++;
            } else {
                expect(code).toBeLessThan(0xdc00);
            }
        }
    }
}

describe("splitPiecesTextV1 surrogate boundaries", () => {
    it("grows a non-plain piece when the boundary is inside an emoji", () => {
        const text = "aaa🙂z";
        const pieces = [...splitPiecesTextV1(text, 4, false, 0)];

        expect(pieces).toEqual(["aaa🙂", "z"]);
        expectCompleteSurrogatePairs(pieces);
        expect(pieces.join("")).toBe(text);
    });

    it("preserves an emoji at the reported 102400-code-unit boundary", () => {
        const text = "a".repeat(102399) + "🙂" + "z";
        const pieces = [...splitPiecesTextV1(text, 102400, false, 20)];

        expect(pieces).toHaveLength(2);
        expect(pieces[0]).toHaveLength(102401);
        expectCompleteSurrogatePairs(pieces);
        expect(pieces.join("")).toBe(text);
    });
});
