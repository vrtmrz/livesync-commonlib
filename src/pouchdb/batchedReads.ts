import { throwIfAborted } from "@lib/common/cancellation.ts";
import type PouchDB from "pouchdb-core";

const DOCUMENT_READ_BATCH_SIZE = 100;

type AllDocsKeyRows<T extends object> = PouchDB.Core.AllDocsWithKeysResponse<T>["rows"];
type AllDocsRangeRows<T extends object> = PouchDB.Core.AllDocsResponse<T>["rows"];
type AllDocsRangeRow<T extends object> = AllDocsRangeRows<T>[number];

/**
 * Yield consecutive batches without changing key order.
 * @param keys - The source keys.
 * @returns An iterator whose batches contain at most 100 keys each.
 */
export function* documentReadBatches<T>(keys: readonly T[]): Generator<T[]> {
    for (let offset = 0; offset < keys.length; offset += DOCUMENT_READ_BATCH_SIZE) {
        yield keys.slice(offset, offset + DOCUMENT_READ_BATCH_SIZE);
    }
}

/**
 * Read requested documents in bounded requests, including missing or deleted rows.
 * @param database - The database to read.
 * @param keys - The requested document identifiers, in result order.
 * @param options - Whether to fetch conflicts along with document bodies.
 * @returns The rows collected across the bounded requests.
 */
export async function readBatchedDocumentRows<T extends object>(
    database: Pick<PouchDB.Database, "allDocs">,
    keys: readonly string[],
    options: { conflicts?: boolean } = {}
): Promise<AllDocsKeyRows<T>> {
    const rows: AllDocsKeyRows<T> = [];
    for (const batch of documentReadBatches(keys)) {
        const result = await database.allDocs<T>({ keys: batch, include_docs: true, ...options });
        rows.push(...result.rows);
    }
    return rows;
}

type AllDocsPageOptions = PouchDB.Core.AllDocsWithinRangeOptions & { limit: number };
type BulkGetRevision = { id: string; rev: string };

/**
 * Read an ascending range a page at a time, checking for cancellation before and after each request.
 * @param database - The database to scan.
 * @param options - An ascending key range and a positive page size.
 * @param signal - Cancels reading further pages.
 * @returns An async iterator over the non-empty pages.
 */
export async function* iterateAllDocsPages<T extends object>(
    database: Pick<PouchDB.Database, "allDocs">,
    options: AllDocsPageOptions,
    signal: AbortSignal
): AsyncGenerator<AllDocsRangeRows<T>> {
    const { limit } = options;
    if (!Number.isSafeInteger(limit) || limit <= 0 || options.descending) {
        throw new RangeError("An ascending scan requires a positive page size.");
    }
    let startkey = options.startkey;
    let skip = options.skip ?? 0;
    while (!signal.aborted) {
        const { rows } = await database.allDocs<T>({ ...options, startkey, skip });
        if (signal.aborted) {
            break;
        }
        const last = rows[rows.length - 1];
        if (!last) {
            return;
        }
        yield rows;
        if (rows.length < limit) {
            return;
        }
        // The next range includes the cursor, so skip the row just yielded.
        startkey = last.key;
        skip = 1;
    }
    throwIfAborted(signal);
}

/**
 * Flatten the paged range without retaining document bodies from earlier pages.
 * @param database - The database to scan.
 * @param options - An ascending key range and page size.
 * @param signal - Cancels reading or processing further rows.
 * @returns An async iterator over matching rows.
 */
export async function* iterateAllDocsRows<T extends object>(
    database: Pick<PouchDB.Database, "allDocs">,
    options: AllDocsPageOptions,
    signal: AbortSignal
): AsyncGenerator<AllDocsRangeRow<T>> {
    for await (const page of iterateAllDocsPages<T>(database, options, signal)) {
        for (const row of page) {
            throwIfAborted(signal);
            yield row;
        }
    }
}

/**
 * Read exact revisions in bounded batches. Missing or unrelated results are omitted.
 * @param database - The database that owns the revisions.
 * @param revisions - Requested document IDs and exact revisions.
 * @returns An async iterator over successful, matching revisions.
 */
export async function* iterateBulkGetDocs<T extends object>(
    database: Pick<PouchDB.Database, "bulkGet">,
    revisions: readonly BulkGetRevision[]
): AsyncGenerator<T & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta> {
    for (const docs of documentReadBatches(revisions)) {
        const requested = new Map<string, Set<string>>();
        for (const { id, rev } of docs) {
            const revs = requested.get(id) ?? new Set<string>();
            revs.add(rev);
            requested.set(id, revs);
        }
        const result = await database.bulkGet<T & PouchDB.Core.IdMeta>({ docs });
        for (const { id, docs: entries } of result.results) {
            for (const entry of entries) {
                if ("ok" in entry && entry.ok._id === id && requested.get(id)?.has(entry.ok._rev)) {
                    yield entry.ok;
                }
            }
        }
    }
}
