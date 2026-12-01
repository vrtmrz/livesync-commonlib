import { DOCID_SYNC_PARAMETERS, type EntryDoc, type RemoteDBSettings } from "../common/types.ts";
import { isObfuscatedEntry, parseHeaderValues } from "../common/utils.ts";
import { getConfiguredFunctionsForEncryption, isEncryptedMeta } from "../pouchdb/encryption.ts";
import { PouchDB } from "../pouchdb/pouchdb-http.ts";
import { matchesRevisionIdentity } from "../pouchdb/revisionIdentity.ts";
import { isUnencryptedContentRejectedError } from "../replication/UnencryptedContentRejectedError.ts";
import { isPathProbablyObfuscated } from "octagonal-wheels/encryption/encryption";
import { decompressDoc } from "../pouchdb/compress.ts";
import { AuthorizationHeaderGenerator, generateCredentialObject } from "../replication/httplib.ts";
import { base64ToArrayBuffer } from "../string_and_binary/convert.ts";
import { DIAGNOSTIC_LEAF_PAGE_SIZE, enumerateDiagnosticLeaves } from "./documentLeaves.ts";
import {
    DiagnosticReadError,
    type DiagnosticDatabaseSource,
    type DiagnosticDocumentReadResult,
    type DiagnosticRevisionReadResult,
    type DiagnosticRevisionRequest,
} from "./types.ts";

const MAX_BULK_DOCUMENTS = 64;
const MAX_BULK_URL_LENGTH = 6000;

export interface CouchDBDiagnosticSourceOptions {
    settings: RemoteDBSettings;
    fetch(request: string, options: RequestInit): Promise<Response>;
    signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function revisionKey({ id, rev }: DiagnosticRevisionRequest): string {
    return JSON.stringify([id, rev]);
}

function unreadableRevision({ id, rev }: DiagnosticRevisionRequest, missing = false): DiagnosticRevisionReadResult {
    return { id, rev, error: new DiagnosticReadError("document-unreadable", missing) };
}

function isMissingRevisionError(error: unknown): boolean {
    return isRecord(error) && error.error === "not_found" && error.reason === "missing";
}

function matchRevisionRows(
    batch: PouchDB.Core.BulkGetResponse<EntryDoc>,
    requested: ReadonlyMap<string, DiagnosticRevisionRequest>,
    transformOutcomes: WeakMap<EntryDoc, DiagnosticRevisionReadResult["error"]>
): Map<string, DiagnosticRevisionReadResult> {
    const matched = new Map<string, DiagnosticRevisionReadResult>();
    if (!isRecord(batch) || !Array.isArray(batch.results)) {
        return matched;
    }
    for (const result of batch.results) {
        if (!isRecord(result) || typeof result.id !== "string" || !Array.isArray(result.docs)) {
            continue;
        }
        // CouchDB returns an error object. PouchDB's open_revs fallback can return { missing: rev }.
        const rows: readonly { ok?: EntryDoc; error?: unknown; missing?: string }[] = result.docs;
        for (const row of rows) {
            if (!isRecord(row)) {
                continue;
            }
            const error = isRecord(row.error) ? row.error : undefined;
            const document = isRecord(row.ok) ? row.ok : undefined;
            const rev = document?._rev ?? error?.rev ?? row.missing;
            if (typeof rev !== "string") {
                continue;
            }
            const key = revisionKey({ id: result.id, rev });
            const request = requested.get(key);
            if (!request) {
                continue;
            }
            if (matched.has(key)) {
                matched.set(key, unreadableRevision(request));
                continue;
            }
            if (matchesRevisionIdentity(document, request)) {
                const transformError = transformOutcomes.get(document);
                matched.set(key, transformError ? { ...request, error: transformError } : { ...request, document });
                continue;
            }
            const missing =
                !("ok" in row) &&
                ((!("missing" in row) && error?.id === request.id && isMissingRevisionError(error)) ||
                    (!("error" in row) && row.missing === request.rev));
            matched.set(key, unreadableRevision(request, missing));
        }
    }
    return matched;
}

/**
 * Open an operation-owned HTTP reader. Exact batches use POST /_bulk_get.
 * Other reads, including the lookup of an existing Security Seed, use GET.
 */
export function createCouchDBDiagnosticSource({
    settings: originalSettings,
    fetch,
    signal,
}: CouchDBDiagnosticSourceOptions): DiagnosticDatabaseSource & { close(): Promise<void> } {
    const settings = { ...originalSettings };
    const root = `${settings.couchDB_URI.replace(/\/+$/, "")}/${encodeURIComponent(settings.couchDB_DBNAME)}`;
    const url = new URL(root);
    if (!settings.couchDB_DBNAME || !["https:", "http:"].includes(url.protocol) || url.search || url.hash) {
        throw new DiagnosticReadError("source-unavailable");
    }
    if (settings.encrypt && !settings.passphrase && !settings.permitEmptyPassphrase) {
        throw new DiagnosticReadError("source-unavailable");
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const auth = new AuthorizationHeaderGenerator();
    const credentials = generateCredentialObject(settings);
    const customHeaders = new Headers(parseHeaderValues(settings.couchDB_CustomHeaders));
    const checkCancelled = () => {
        if (controller.signal.aborted) throw new DOMException("Diagnostic cancelled", "AbortError");
    };
    const requestURL = (path: string, parameters: Record<string, string> = {}) => {
        const requestURL = new URL(`${root}${path}`);
        for (const [key, value] of Object.entries(parameters)) requestURL.searchParams.set(key, value);
        return requestURL.toString();
    };
    const fetchRead = async (request: string, options: RequestInit): Promise<Response> => {
        checkCancelled();
        const headers = new Headers(options.headers);
        customHeaders.forEach((value, key) => headers.set(key, value));
        headers.set("authorization", await auth.getAuthorizationHeader(credentials));
        checkCancelled();
        const response = await fetch(request, {
            ...options,
            headers,
            cache: "no-store",
            signal: controller.signal,
        });
        checkCancelled();
        return response;
    };
    const readJSON = async (path: string, parameters: Record<string, string> = {}): Promise<unknown> => {
        const response = await fetchRead(requestURL(path, parameters), { method: "GET" });
        if (!response.ok) {
            let missing = response.status === 404;
            if (missing && parameters.rev !== undefined) {
                const error: unknown = await response.json().catch((): undefined => undefined);
                checkCancelled();
                missing = isMissingRevisionError(error);
            }
            throw new DiagnosticReadError("document-unreadable", missing);
        }
        const result: unknown = await response.json();
        checkCancelled();
        return result;
    };
    let salt: Promise<Uint8Array<ArrayBuffer>> | undefined;
    const readSalt = () =>
        (salt ??= (async () => {
            try {
                const parameters = (await readJSON(`/${DOCID_SYNC_PARAMETERS}`)) as { pbkdf2salt?: unknown };
                if (typeof parameters.pbkdf2salt !== "string" || !parameters.pbkdf2salt) {
                    throw new DiagnosticReadError("security-seed-unavailable");
                }
                const bytes = new Uint8Array(base64ToArrayBuffer(parameters.pbkdf2salt));
                if (!bytes.length) throw new DiagnosticReadError("security-seed-unavailable");
                return bytes;
            } catch {
                checkCancelled();
                throw new DiagnosticReadError("security-seed-unavailable");
            }
        })());
    const decrypt = settings.encrypt
        ? getConfiguredFunctionsForEncryption(
              settings.passphrase,
              settings.useDynamicIterationCount,
              false,
              readSalt,
              settings.E2EEAlgorithm,
              false,
              () => {},
              settings.acceptUnencryptedContent
          ).outgoing
        : async (doc: EntryDoc) => doc;
    const decodeDocument = async (document: EntryDoc): Promise<EntryDoc> => {
        const decoded = await decompressDoc(await decrypt(document));
        if (
            ("e_" in decoded && decoded.e_ === true) ||
            ("path" in decoded &&
                typeof decoded.path === "string" &&
                (isEncryptedMeta(decoded) || (isObfuscatedEntry(decoded) && isPathProbablyObfuscated(decoded.path))))
        )
            throw new DiagnosticReadError("document-unreadable");
        return decoded;
    };
    const decode = async (id: string, value: unknown): Promise<EntryDoc> => {
        if (
            !value ||
            typeof value !== "object" ||
            !("_id" in value) ||
            value._id !== id ||
            !("_rev" in value) ||
            typeof value._rev !== "string"
        ) {
            throw new DiagnosticReadError("document-unreadable");
        }
        const decoded = await decodeDocument(value as EntryDoc);
        checkCancelled();
        return decoded;
    };
    let revisionDB: PouchDB.Database<EntryDoc> | undefined;
    const transformOutcomes = new WeakMap<EntryDoc, DiagnosticRevisionReadResult["error"]>();
    const openRevisionDB = () => {
        const db = new PouchDB<EntryDoc>(root, {
            adapter: "http",
            skip_setup: true,
            fetch: async (input, options) => {
                const request = typeof input === "string" ? input : input.url;
                const target = new URL(request);
                const method = options?.method ?? "GET";
                const isBulkRead = method === "POST" && target.pathname === `${url.pathname}/_bulk_get`;
                const isRevisionRead =
                    method === "GET" &&
                    target.pathname.startsWith(`${url.pathname}/`) &&
                    target.searchParams.has("open_revs");
                if (target.origin !== url.origin || !(isBulkRead || isRevisionRead)) {
                    throw new DiagnosticReadError("document-unreadable");
                }
                const response = await fetchRead(request, {
                    method,
                    headers: options?.headers,
                    body: options?.body,
                });
                // The adapter can fall back to GET with open_revs. Its shim expects an array.
                if (!response.ok || (method === "GET" && !Array.isArray(await response.clone().json()))) {
                    throw new DiagnosticReadError("document-unreadable");
                }
                checkCancelled();
                return response;
            },
        });
        db.transform({
            async outgoing(document: EntryDoc) {
                // The bulkGet shim may already have transformed a document through get().
                if (transformOutcomes.has(document)) {
                    return document;
                }
                try {
                    checkCancelled();
                    const decoded = await decodeDocument(document);
                    transformOutcomes.set(decoded, undefined);
                    return decoded;
                } catch (error) {
                    // Keep the failed row associated with its revision without rejecting the whole batch.
                    transformOutcomes.set(
                        document,
                        error instanceof DiagnosticReadError || isUnencryptedContentRejectedError(error)
                            ? error
                            : new DiagnosticReadError("document-unreadable")
                    );
                    return document;
                }
            },
        });
        return db;
    };
    const source: DiagnosticDatabaseSource & { close(): Promise<void> } = {
        async info() {
            const { update_seq, purge_seq, doc_count } = (await readJSON("")) as Awaited<
                ReturnType<DiagnosticDatabaseSource["info"]>
            >;
            return { update_seq, doc_count, ...(purge_seq === undefined ? {} : { purge_seq }) };
        },
        enumerateLeaves: () =>
            enumerateDiagnosticLeaves((since) =>
                readJSON("/_changes", {
                    since: String(since),
                    limit: String(DIAGNOSTIC_LEAF_PAGE_SIZE),
                    style: "all_docs",
                })
            ),
        async *enumerateIds() {
            let previous: string | undefined;
            while (true) {
                const parameters: Record<string, string> = { limit: "256" };
                if (previous !== undefined) {
                    parameters.startkey = JSON.stringify(previous);
                    parameters.skip = "1";
                }
                const page = (await readJSON("/_all_docs", parameters)) as {
                    rows?: { id: string; value?: { deleted?: boolean } }[];
                };
                if (!Array.isArray(page.rows)) throw new DiagnosticReadError("source-unavailable");
                if (page.rows.length === 0) return;
                for (const row of page.rows) {
                    checkCancelled();
                    if (typeof row.id !== "string") throw new DiagnosticReadError("source-unavailable");
                    if (!row.value?.deleted) yield row.id;
                }
                const last = page.rows.at(-1)!.id;
                if (last === previous) throw new DiagnosticReadError("source-unavailable");
                previous = last;
                if (page.rows.length < 256) return;
            }
        },
        async get(id, options = {}) {
            const parameters: Record<string, string> = {};
            if (options.rev !== undefined) parameters.rev = options.rev;
            if (options.conflicts) parameters.conflicts = "true";
            if (options.revs) parameters.revs = "true";
            if (options.revs_info) parameters.revs_info = "true";
            return await decode(id, await readJSON(`/${encodeURIComponent(id)}`, parameters));
        },
        async getMany(ids, options = {}) {
            const result: DiagnosticDocumentReadResult[] = [];
            const parameters = (keys: string[]) => ({
                keys: JSON.stringify(keys),
                include_docs: "true",
                ...(options.conflicts ? { conflicts: "true" } : {}),
            });
            const readBatch = async (keys: string[]) => {
                if (!keys.length) return;
                let rows: {
                    key?: string;
                    id?: string;
                    error?: unknown;
                    value?: { deleted?: boolean };
                    doc?: unknown;
                }[];
                try {
                    const page = (await readJSON("/_all_docs", parameters(keys))) as { rows?: typeof rows };
                    if (!Array.isArray(page.rows)) throw new DiagnosticReadError("document-unreadable");
                    rows = page.rows;
                } catch {
                    checkCancelled();
                    // An endpoint failure does not establish that any requested document is absent.
                    result.push(...keys.map((id) => ({ id, error: new DiagnosticReadError("document-unreadable") })));
                    return;
                }
                for (let offset = 0; offset < keys.length; offset += 4) {
                    checkCancelled();
                    const decoded = await Promise.allSettled(
                        keys.slice(offset, offset + 4).map(async (id, index): Promise<DiagnosticDocumentReadResult> => {
                            try {
                                const row = rows[offset + index];
                                if (!row || row.key !== id) throw new DiagnosticReadError("document-unreadable");
                                if (row.error === "not_found" || row.value?.deleted)
                                    throw new DiagnosticReadError("document-unreadable", true);
                                if (row.error || row.id !== id) throw new DiagnosticReadError("document-unreadable");
                                return { id, document: await decode(id, row.doc) };
                            } catch (error) {
                                checkCancelled();
                                return {
                                    id,
                                    error:
                                        error instanceof DiagnosticReadError || isUnencryptedContentRejectedError(error)
                                            ? error
                                            : new DiagnosticReadError("document-unreadable"),
                                };
                            }
                        })
                    );
                    checkCancelled();
                    for (const outcome of decoded) {
                        if (outcome.status === "rejected") throw outcome.reason;
                        result.push(outcome.value);
                    }
                }
            };
            let pending: string[] = [];
            for (const id of ids) {
                checkCancelled();
                if (
                    pending.length >= MAX_BULK_DOCUMENTS ||
                    requestURL("/_all_docs", parameters([...pending, id])).length > MAX_BULK_URL_LENGTH
                ) {
                    await readBatch(pending);
                    pending = [];
                }
                if (requestURL("/_all_docs", parameters([id])).length > MAX_BULK_URL_LENGTH) {
                    try {
                        result.push({ id, document: await source.get(id, options) });
                    } catch (error) {
                        checkCancelled();
                        result.push({ id, error });
                    }
                } else pending.push(id);
            }
            await readBatch(pending);
            checkCancelled();
            return result;
        },
        async getRevisions(requests) {
            checkCancelled();
            const results: DiagnosticRevisionReadResult[] = [];
            for (let offset = 0; offset < requests.length; offset += MAX_BULK_DOCUMENTS) {
                const pending = requests.slice(offset, offset + MAX_BULK_DOCUMENTS);
                const unique = new Map(pending.map(({ id, rev }) => [revisionKey({ id, rev }), { id, rev }]));
                try {
                    revisionDB ??= openRevisionDB();
                    const batch = await revisionDB.bulkGet({ docs: [...unique.values()], revs: true });
                    const matched = matchRevisionRows(batch, unique, transformOutcomes);
                    results.push(
                        ...pending.map((request) => matched.get(revisionKey(request)) ?? unreadableRevision(request))
                    );
                } catch {
                    results.push(...pending.map((request) => unreadableRevision(request)));
                }
                checkCancelled();
            }
            return results;
        },
        async close() {
            signal?.removeEventListener("abort", abort);
            controller.abort();
            const db = revisionDB;
            revisionDB = undefined;
            await db?.close();
        },
    };
    return source;
}
