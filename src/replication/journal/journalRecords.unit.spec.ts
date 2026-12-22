import { describe, expect, it, vi } from "vitest";
import type { DocumentID, EntryDoc } from "@lib/common/types.ts";
import { decodeJournalRecords, serializeDoc } from "./journalRecords.ts";
import { prepareChunksToSave } from "./journalReceive.ts";

const encoder = new TextEncoder();

describe("serializeDoc", () => {
    const metadata = {
        _id: "notes/journal.md",
        _rev: "3-current",
        _revisions: { start: 3, ids: ["current", "parent", "root"] },
        type: "plain",
        path: "notes/journal.md",
        children: ["h:chunk"],
        customField: { retained: true },
    } as EntryDoc;
    const chunk = {
        _id: "h:chunk",
        _rev: "1-chunk",
        type: "leaf",
        data: "first\nsecond\rthird\\fourth",
    } as EntryDoc;

    it.each([
        ["Metadata JSON", metadata, `${JSON.stringify(metadata)}\n`],
        ["compact Chunk with escaped newlines", chunk, "~h:chunk\u001f\\ffirst\\nsecond\\rthird\\\\fourth\n"],
    ])("serialises %s", (_name, doc, expected) => {
        expect(serializeDoc(doc)).toEqual(encoder.encode(expected));
    });

    it("round trips Metadata fields and revision ancestry", () => {
        expect(decodeJournalRecords(serializeDoc(metadata))).toEqual({ ok: true, docs: [metadata] });
    });
});

describe("decodeJournalRecords", () => {
    const jsonChunk = {
        _id: "h:json-chunk",
        _rev: "2-json",
        type: "leaf",
        data: "raw chunk data",
        isCorrupted: false,
    };
    const metadata = {
        _id: "notes/journal.md",
        _rev: "2-parent",
        _revisions: { start: 2, ids: ["parent", "root"] },
        type: "plain",
        path: "notes/journal.md",
        children: ["h:json-chunk"],
    };
    const compactChunk = {
        _id: "h:compact-chunk",
        data: "line one\nline two\rwith \\ slash",
        type: "leaf",
        _rev: "",
    };

    it.each([
        ["empty input", new Uint8Array(), { ok: true, docs: [] }],
        [
            "Metadata JSON and revision ancestry",
            encoder.encode(`${JSON.stringify(metadata)}\n`),
            { ok: true, docs: [metadata] },
        ],
        ["JSON Chunk", encoder.encode(`${JSON.stringify(jsonChunk)}\n`), { ok: true, docs: [jsonChunk] }],
        [
            "compact Chunk and escaped newlines",
            encoder.encode("~h:compact-chunk\u001f\\fline one\\nline two\\rwith \\\\ slash\n"),
            { ok: true, docs: [compactChunk] },
        ],
        ["empty frame", encoder.encode("\n"), { ok: false, stage: "parse" }],
        ["malformed JSON", encoder.encode('{"_id":\n'), { ok: false, stage: "parse" }],
        ["non-object JSON", encoder.encode("null\n"), { ok: false, stage: "parse" }],
        ["missing document identity", encoder.encode('{"_rev":"1-a"}\n'), { ok: false, stage: "parse" }],
        ["empty document identity", encoder.encode('{"_id":"","_rev":"1-a"}\n'), { ok: false, stage: "parse" }],
        ["missing Metadata revision", encoder.encode('{"_id":"notes/journal.md"}\n'), { ok: false, stage: "parse" }],
        [
            "empty Metadata revision",
            encoder.encode('{"_id":"notes/journal.md","_rev":""}\n'),
            { ok: false, stage: "parse" },
        ],
        [
            "malformed JSON Chunk fields",
            encoder.encode('{"_id":"h:chunk","_rev":"1-a"}\n'),
            { ok: false, stage: "parse" },
        ],
        ["compact frame without separator", encoder.encode("~h:chunk\n"), { ok: false, stage: "parse" }],
        ["compact frame with invalid identity", encoder.encode("~h:\u001fdata\n"), { ok: false, stage: "parse" }],
        ["truncated final frame", encoder.encode(`${JSON.stringify(metadata)}`), { ok: false, stage: "parse" }],
        ["invalid UTF-8", new Uint8Array([0xff, 0x0a]), { ok: false, stage: "decode" }],
        [
            "valid record followed by an invalid record",
            encoder.encode(`${JSON.stringify(metadata)}\n{bad json}\n`),
            { ok: false, stage: "parse" },
        ],
    ] as const)("decodes %s", (_name, input, expected) => {
        const result = decodeJournalRecords(input);
        if (result.ok) expect({ ok: result.ok, docs: result.docs }).toEqual(expected);
        else expect(result).toEqual(expected);
        if (expected.ok === false) {
            expect(result).not.toHaveProperty("docs");
        }
    });
});

describe("V1 literal marker (#1439)", () => {
    it("compatibility: preserves a literal marker in an existing compact record", () => {
        const data = "\\frac{1}{2}$";
        expect(decodeJournalRecords(encoder.encode(`~h:old\u001f${data}\n`))).toEqual({
            ok: true,
            docs: [{ _id: "h:old", _rev: "", type: "leaf", data }],
        });
    });

    it.each(["\\f", "\\frac{1}{2}$", "\\frac{1}{2}\\neq 0", "\\f\\\\雪\\r\\n"])(
        "sends %j as a JSON leaf readable by V1 clients",
        (data) => {
            const doc = { _id: "h:chunk", _rev: "", type: "leaf", data };
            const bytes = serializeDoc({ ...doc, _rev: "1-local" } as EntryDoc);
            expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(doc);
            expect(decodeJournalRecords(bytes)).toMatchObject({ ok: true, docs: [doc] });
        }
    );
});

async function prepareFrame(frame: Uint8Array, compute?: (piece: string) => Promise<string>) {
    const result = decodeJournalRecords(frame);
    if (!result.ok) throw new Error(result.stage);
    return prepareChunksToSave(
        result.docs,
        [],
        result.rawCandidates,
        compute && (async (piece) => `h:${await compute(piece)}` as DocumentID)
    );
}

describe("compatibility: ambiguous V1 records", () => {
    const stored = "\\frac{a}{b}\\neq 0";
    const decoded = "rac{a}{b}\neq 0";
    const frame = encoder.encode(`~h:match\u001f${stored}\n`);

    it.each([
        ["raw candidate only", "match", "other", stored, 0],
        ["decoded only", "other", "match", decoded, 0],
        ["neither candidate", "different", "other", decoded, 1],
        ["both candidates", "match", "match", decoded, 1],
    ])("selects the expected text when the ID matches %s", async (_label, rawID, decodedID, expected, count) => {
        const result = await prepareFrame(frame, async (piece) => (piece === stored ? rawID : decodedID));
        expect(result.saveChunks).toEqual([{ _id: "h:match", _rev: undefined, type: "leaf", data: expected }]);
        expect(result.inconclusiveCount).toBe(count);
    });

    it("keeps the decoded text when ID calculation is unavailable", async () => {
        const result = await prepareFrame(frame);
        expect(result.saveChunks).toMatchObject([{ data: decoded }]);
        expect(result.inconclusiveCount).toBe(1);
    });

    it("keeps candidates separate from JSON leaves with the same ID", async () => {
        const json = { _id: "h:match", _rev: "", type: "leaf", data: "unchanged" };
        const bytes = new Uint8Array([...frame, ...encoder.encode(JSON.stringify(json) + "\n")]);
        const result = decodeJournalRecords(bytes);
        if (!result.ok) throw new Error(result.stage);
        expect(result.rawCandidates?.size).toBe(1);
        expect(result.rawCandidates?.get(result.docs[0])).toBe(stored);
        const compute = vi.fn(async (piece: string) => (piece === stored ? "h:match" : "h:other") as DocumentID);
        const { saveChunks } = await prepareChunksToSave(result.docs, [], result.rawCandidates, compute);
        expect(compute).toHaveBeenCalledTimes(2);
        expect(saveChunks).toEqual([
            { ...json, _rev: undefined, data: stored },
            { ...json, _rev: undefined },
        ]);
        expect(result.docs[0]).toMatchObject({ data: decoded });
    });

    it("keeps the decoded text if one ID check fails after the raw candidate matched", async () => {
        const result = await prepareFrame(frame, async (piece) => {
            if (piece === stored) return "match";
            throw new Error("ID unavailable");
        });
        expect(result.saveChunks).toEqual([{ _id: "h:match", _rev: undefined, type: "leaf", data: decoded }]);
        expect(result.inconclusiveCount).toBe(1);
    });

    it.each(["plain", "before\\frac", "\\frac\n", "\\f\r\n", "\\f\r"])(
        "keeps the compact representation of %j",
        (data) => {
            const doc = { _id: "h:chunk", _rev: "", type: "leaf", data };
            const bytes = serializeDoc(doc as EntryDoc);
            expect(bytes[0]).toBe("~".charCodeAt(0));
            expect(decodeJournalRecords(bytes)).toMatchObject({ ok: true, docs: [doc] });
        }
    );
});

// V1 before 0.24.26 escaped only LF and stored CR raw, so re-encoding the
// decoded text with the current escape does not reproduce the stored record.
describe("compatibility: pre-0.24.26 V1 records with a raw CR (#1439)", () => {
    const raw = "\\fA\r\\nB";
    const decoded = "A\r\nB";
    const frame = encoder.encode(`~h:match\u001f${raw}\n`);

    it.each([
        ["decoded only", "other", "match", decoded, 0],
        ["neither candidate", "other", "different", decoded, 1],
        ["raw candidate only", "match", "other", raw, 0],
    ])("selects the expected text when the ID matches %s", async (_label, rawID, decodedID, expected, count) => {
        const result = await prepareFrame(frame, async (piece) => (piece === raw ? rawID : decodedID));
        expect(result.saveChunks).toEqual([{ _id: "h:match", _rev: undefined, type: "leaf", data: expected }]);
        expect(result.inconclusiveCount).toBe(count);
    });
});
