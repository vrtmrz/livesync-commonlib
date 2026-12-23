import { IDPrefixes, type DocumentID, type EntryDoc, type EntryLeaf } from "@lib/common/types.ts";
import { escapeNewLineFromString, NEWLINE_ESCAPE_PREFIX, unescapeNewLineFromString } from "@lib/common/utils.ts";

const RECORD_SPLIT = `\n`;
const UNIT_SPLIT = `\u001f`;
const te = new TextEncoder();

export type ProcessingEntry = PouchDB.Core.PutDocument<EntryDoc> & PouchDB.Core.GetMeta;

function parseJournalRecord(value: string): ProcessingEntry {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new TypeError("Invalid Journal record");
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record._id !== "string" || record._id.length === 0) {
        throw new TypeError("Invalid Journal document identifier");
    }
    if (record._id.startsWith(IDPrefixes.Chunk)) {
        if (
            record._id.length <= IDPrefixes.Chunk.length ||
            typeof record._rev !== "string" ||
            typeof record.data !== "string"
        ) {
            throw new TypeError("Invalid Journal Chunk record");
        }
    } else if (typeof record._rev !== "string" || record._rev.length === 0) {
        throw new TypeError("Invalid Journal Metadata revision");
    }
    return parsed as ProcessingEntry;
}

type DecodedJournalRecord =
    | { ok: true; doc: ProcessingEntry; rawCandidate?: string }
    | { ok: false; stage: "decode" | "parse" };

/** A literal marker without a line break would be consumed by older V1 readers (#1439). */
function requiresJsonChunkEncoding(data: string): boolean {
    return data.startsWith(NEWLINE_ESCAPE_PREFIX) && !data.includes("\n") && !data.includes("\r");
}

/**
 * V1 reused the newline escape prefix for unescaped text such as LaTeX \frac (#1439).
 * Re-encoding rules out an escaped reading unless an older writer left CR unescaped
 * while escaping LF (before 0.24.26). Keep both readings in that case too.
 * Only the receiver can disambiguate them using the original Chunk ID.
 */
function decodeCompactData(raw: string): { data: string; rawCandidate?: string } {
    const decoded = unescapeNewLineFromString(raw);
    if (decoded === raw) return { data: raw };
    if (escapeNewLineFromString(decoded) === raw || (raw.includes("\r") && decoded.includes("\n"))) {
        return { data: decoded, rawCandidate: raw };
    }
    return { data: raw };
}

function decodeCompactJournalRecord(value: string): DecodedJournalRecord {
    const separatorIndex = value.indexOf(UNIT_SPLIT);
    if (separatorIndex === -1) {
        return { ok: false, stage: "parse" };
    }
    const idPart = value.substring(1, separatorIndex);
    if (!idPart.startsWith(IDPrefixes.Chunk) || idPart.length <= IDPrefixes.Chunk.length) {
        return { ok: false, stage: "parse" };
    }
    const rawData = value.substring(separatorIndex + 1);
    const { data, rawCandidate } = decodeCompactData(rawData);
    return {
        ok: true,
        doc: {
            _id: idPart as DocumentID,
            data,
            type: "leaf",
            _rev: "",
        },
        rawCandidate,
    };
}

function decodeJournalRecordFrame(frame: Uint8Array, decoder: TextDecoder): DecodedJournalRecord {
    let value: string;
    try {
        value = decoder.decode(frame);
    } catch {
        return { ok: false, stage: "decode" };
    }

    if (value.startsWith("~")) {
        return decodeCompactJournalRecord(value);
    }
    try {
        return { ok: true, doc: parseJournalRecord(value) };
    } catch {
        return { ok: false, stage: "parse" };
    }
}

export function serializeDoc(doc: EntryDoc): Uint8Array {
    if (doc._id.startsWith(IDPrefixes.Chunk)) {
        const data = (doc as EntryLeaf).data;
        // Older V1 readers strip the leading \f from compact text such as \frac.
        // A JSON leaf preserves the text and keeps the same empty revision as a compact Chunk.
        if (requiresJsonChunkEncoding(data)) {
            return te.encode(JSON.stringify({ _id: doc._id, _rev: "", type: "leaf", data }) + RECORD_SPLIT);
        }
        const writeData = escapeNewLineFromString(data);
        return te.encode(`~${doc._id}${UNIT_SPLIT}${writeData}${RECORD_SPLIT}`);
    }
    return te.encode(JSON.stringify(doc) + RECORD_SPLIT);
}

/** Key by record identity so repeated IDs and JSON leaves cannot share a candidate. */
export type RawChunkCandidates = ReadonlyMap<ProcessingEntry, string>;

/** Parse a complete V1 pack synchronously. Keep raw candidates for ID checks during receipt. */
export function decodeJournalRecords(
    data: Uint8Array
):
    | { ok: true; docs: ProcessingEntry[]; rawCandidates?: RawChunkCandidates }
    | { ok: false; stage: "decode" | "parse" } {
    if (data.length === 0) {
        return { ok: true, docs: [] };
    }
    if (data[data.length - 1] !== 0x0a) {
        return { ok: false, stage: "parse" };
    }

    const decoder = new TextDecoder("utf-8", { fatal: true });
    let idxFrom = 0;
    const result: ProcessingEntry[] = [];
    let rawCandidates: Map<ProcessingEntry, string> | undefined;
    while (idxFrom < data.length) {
        const idxTo = data.indexOf(0x0a, idxFrom);
        if (idxTo === -1 || idxTo === idxFrom) {
            return { ok: false, stage: "parse" };
        }
        const record = decodeJournalRecordFrame(data.slice(idxFrom, idxTo), decoder);
        if (record.ok === false) {
            return record;
        }
        if (record.rawCandidate !== undefined) {
            rawCandidates ??= new Map();
            rawCandidates.set(record.doc, record.rawCandidate);
        }
        result.push(record.doc);
        idxFrom = idxTo + 1;
    }
    return { ok: true, docs: result, rawCandidates };
}
