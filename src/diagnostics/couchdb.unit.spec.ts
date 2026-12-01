import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, E2EEAlgorithms, type EntryDoc, type RemoteDBSettings } from "../common/types.ts";
import { compressDoc } from "../pouchdb/compress.ts";
import { getConfiguredFunctionsForEncryption } from "../pouchdb/encryption.ts";
import { createCouchDBDiagnosticSource } from "./couchdb.ts";
import { UnencryptedContentRejectedError } from "../replication/UnencryptedContentRejectedError.ts";

const settings: RemoteDBSettings = {
    ...DEFAULT_SETTINGS,
    couchDB_URI: "https://private.invalid",
    couchDB_DBNAME: "diagnostic",
    couchDB_USER: "user",
    couchDB_PASSWORD: "private-password",
    couchDB_CustomHeaders: "",
    encrypt: false,
};

const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("CouchDB diagnostic reader", () => {
    it("preserves bare tombstones and decodes body-bearing deletion revisions in one exact batch", async () => {
        const salt = new Uint8Array(16).fill(7);
        const encryptedSettings = {
            ...settings,
            couchDB_CustomHeaders: "X-Diagnostic: configured",
            encrypt: true,
            passphrase: "test-only",
            E2EEAlgorithm: E2EEAlgorithms.V2,
        };
        const encrypt = getConfiguredFunctionsForEncryption(
            encryptedSettings.passphrase,
            false,
            false,
            async () => salt,
            E2EEAlgorithms.V2
        ).incoming;
        const id = `f:${"a".repeat(64)}`;
        const tombstone = {
            _id: id,
            _rev: "3-tombstone",
            _deleted: true,
            _revisions: { start: 3, ids: ["tombstone", "removed", "missing"] },
        };
        const metadata = {
            _id: id,
            _rev: "2-removed",
            _deleted: true,
            _revisions: { start: 2, ids: ["removed", "missing"] },
            type: "plain",
            path: "private-file.md",
            ctime: 1,
            mtime: 2,
            size: 7,
            children: ["h:+retained-chunk"],
        } as EntryDoc;
        const encrypted = await encrypt(metadata);
        expect(encrypted).toMatchObject({ children: [] });
        const fetch = vi.fn(async (request: string, options: RequestInit) => {
            const url = new URL(request);
            const headers = new Headers(options.headers);
            expect(headers.get("authorization")).toBe(
                `Basic ${Buffer.from("user:private-password").toString("base64")}`
            );
            expect(headers.get("x-diagnostic")).toBe("configured");
            expect(options.cache).toBe("no-store");
            if (url.pathname.endsWith("/_local/obsidian_livesync_sync_parameters")) {
                expect(options.method).toBe("GET");
                return json({ pbkdf2salt: Buffer.from(salt).toString("base64") });
            }
            expect(url.pathname).toBe("/diagnostic/_bulk_get");
            expect(options.method).toBe("POST");
            expect(url.searchParams.get("revs")).toBe("true");
            expect(JSON.parse(String(options.body))).toEqual({
                docs: [
                    { id, rev: "3-tombstone" },
                    { id, rev: "2-removed" },
                    { id, rev: "1-missing" },
                ],
            });
            return json({
                results: [
                    {
                        id,
                        docs: [
                            { error: { id, rev: "1-missing", error: "not_found", reason: "missing" } },
                            { ok: encrypted },
                            { ok: tombstone },
                        ],
                    },
                ],
            });
        });
        const source = createCouchDBDiagnosticSource({ settings: encryptedSettings, fetch });
        const requests = [tombstone._rev, metadata._rev, "1-missing", tombstone._rev].map((rev) => ({ id, rev }));
        try {
            const results = await source.getRevisions!(requests);
            expect(results).toMatchObject([
                { id, rev: tombstone._rev, document: tombstone },
                { id, rev: metadata._rev, document: metadata },
                { id, rev: "1-missing", error: { reason: "document-unreadable", missing: true } },
                { id, rev: tombstone._rev, document: tombstone },
            ]);
            expect(fetch.mock.calls.map(([, { method }]) => method)).toEqual(["POST", "GET"]);
        } finally {
            await source.close();
        }
    });

    it("retains decodable exact rows when other rows are corrupt, duplicated, mismatched, or omitted", async () => {
        const id = "h:chunk";
        const data = "chunk text to compress ".repeat(128);
        const document = { _id: id, _rev: "7-good", type: "leaf", data } as EntryDoc;
        const compressed = await compressDoc({ ...document });
        expect(compressed).not.toHaveProperty("data", data);
        const revs = [
            "7-good",
            "6-corrupt",
            "5-duplicate",
            "4-mismatched",
            "3-omitted",
            "2-wrong-error",
            "1-other-reason",
            "9-ambiguous-error",
        ];
        const result = {
            id,
            docs: [
                { ok: { ...document, _rev: "6-corrupt", e_: true } },
                { error: { id, rev: "5-duplicate", error: "not_found", reason: "missing" } },
                { ok: { ...document, _rev: "5-duplicate" } },
                { ok: { ...document, _id: "h:someone-else", _rev: "4-mismatched" } },
                { error: { id: "h:someone-else", rev: "2-wrong-error", error: "not_found", reason: "missing" } },
                { error: { id, rev: "1-other-reason", error: "not_found", reason: "private failure details" } },
                {
                    error: { id, rev: "9-ambiguous-error", error: "not_found", reason: "missing" },
                    missing: "9-ambiguous-error",
                },
                { ok: compressed },
            ],
        };
        const fetch = vi.fn(async () => json({ results: [result] }));
        const source = createCouchDBDiagnosticSource({ settings, fetch });
        try {
            expect(await source.getRevisions!(revs.map((rev) => ({ id, rev })))).toMatchObject([
                { id, rev: "7-good", document },
                ...revs.slice(1).map((rev) => ({
                    id,
                    rev,
                    error: { message: "document-unreadable", missing: false },
                })),
            ]);
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            await source.close();
        }
    });

    it("keeps exact GET fallback results while treating an endpoint failure as unreadable", async () => {
        const document = { _id: "file", _rev: "2-current", path: "file.md", type: "plain", children: [] };
        const fetch = vi.fn(async (request: string, options: RequestInit) => {
            const url = new URL(request);
            if (url.pathname.endsWith("/_bulk_get")) {
                expect(options.method).toBe("POST");
                return json({ error: "forbidden", reason: "private failure details" }, 403);
            }
            expect(options.method).toBe("GET");
            if (url.pathname.endsWith("/file")) {
                expect(JSON.parse(url.searchParams.get("open_revs")!)).toEqual(["2-current", "1-missing"]);
                return json([{ ok: document }, { missing: "1-missing" }]);
            }
            expect(url.pathname).toBe("/diagnostic/unreadable");
            return json({ id: "unreadable", rev: "1-other", error: "not_found", reason: "missing" }, 404);
        });
        const source = createCouchDBDiagnosticSource({
            settings: { ...settings, couchDB_URI: "https://fallback.invalid" },
            fetch,
        });
        try {
            expect(
                await source.getRevisions!([
                    { id: "file", rev: "2-current" },
                    { id: "unreadable", rev: "1-other" },
                    { id: "file", rev: "1-missing" },
                ])
            ).toMatchObject([
                { id: "file", rev: "2-current", document },
                { id: "unreadable", rev: "1-other", error: { message: "document-unreadable", missing: false } },
                { id: "file", rev: "1-missing", error: { message: "document-unreadable", missing: true } },
            ]);
            expect(fetch.mock.calls.map(([, { method }]) => method)).toEqual(["POST", "GET", "GET"]);
        } finally {
            await source.close();
        }
    });

    it("stops exact revision batches when an in-flight native response arrives after cancellation", async () => {
        const controller = new AbortController();
        const fetch = vi.fn(async (_request: string, options: RequestInit) => {
            expect(options.method).toBe("POST");
            expect(JSON.parse(String(options.body)).docs).toHaveLength(64);
            controller.abort();
            expect(options.signal?.aborted).toBe(true);
            return json({ results: [] });
        });
        const source = createCouchDBDiagnosticSource({
            settings: { ...settings, couchDB_URI: "https://cancelled.invalid" },
            fetch,
            signal: controller.signal,
        });
        const requests = Array.from({ length: 65 }, (_, i) => ({ id: `file-${i}`, rev: "1-leaf" }));
        try {
            await expect(source.getRevisions!(requests)).rejects.toMatchObject({ name: "AbortError" });
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            await source.close();
        }
    });

    it("reads actual IDs and exact revisions using only GET requests and closes its request scope", async () => {
        const id = "f:private/path 日本語";
        const fetch = vi.fn(async (request: string, options: RequestInit) => {
            const url = new URL(request);
            expect(options.method).toBe("GET");
            expect(options.cache).toBe("no-store");
            if (url.pathname.endsWith("/_all_docs")) return json({ rows: [{ id, value: { rev: "2-current" } }] });
            if (url.pathname === "/diagnostic") return json({ update_seq: "5-seq", doc_count: 1 });
            expect(decodeURIComponent(url.pathname)).toBe(`/diagnostic/${id}`);
            expect(url.searchParams.get("rev")).toBe("1-private-revision");
            return json({ _id: id, _rev: "1-private-revision", type: "plain", path: "private.md", children: [] });
        });
        const source = createCouchDBDiagnosticSource({ settings, fetch });
        expect(await source.info()).toEqual({ update_seq: "5-seq", doc_count: 1 });
        const ids = [];
        for await (const entry of source.enumerateIds()) ids.push(entry);
        expect(ids).toEqual([id]);
        expect(await source.get(id, { rev: "1-private-revision" })).toMatchObject({ _id: id, path: "private.md" });
        const requestSignal = fetch.mock.calls[0][1].signal!;
        expect(requestSignal.aborted).toBe(false);
        await source.close();
        await source.close();
        expect(requestSignal.aborted).toBe(true);
        await expect(source.info()).rejects.toMatchObject({ name: "AbortError" });
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("decrypts encrypted Metadata and Chunks with an existing seed without writing synchronisation parameters", async () => {
        const salt = new Uint8Array(16).fill(7);
        const encryptedSettings = {
            ...settings,
            encrypt: true,
            passphrase: "test-only",
            E2EEAlgorithm: E2EEAlgorithms.V2,
        };
        const encrypt = getConfiguredFunctionsForEncryption(
            "test-only",
            false,
            false,
            async () => salt,
            E2EEAlgorithms.V2
        ).incoming;
        const metadata = {
            _id: "f:wrong-id",
            _rev: "1-meta",
            type: "plain",
            path: "private-file.md",
            ctime: 1,
            mtime: 2,
            size: 7,
            children: ["h:+chunk"],
        } as EntryDoc;
        const chunk = { _id: "h:+chunk", _rev: "1-chunk", type: "leaf", data: "private-content" } as EntryDoc;
        const encrypted = new Map([
            [metadata._id, await encrypt(metadata as Parameters<typeof encrypt>[0])],
            [chunk._id, await encrypt(chunk as Parameters<typeof encrypt>[0])],
        ]);
        expect(encrypted.get(chunk._id)).not.toHaveProperty("data", "private-content");
        expect(encrypted.get(metadata._id)).not.toHaveProperty("path", "private-file.md");
        const fetch = vi.fn(async (request: string, options: RequestInit) => {
            expect(options.method).toBe("GET");
            const path = decodeURIComponent(new URL(request).pathname);
            if (path.endsWith("/_local/obsidian_livesync_sync_parameters")) {
                return json({ pbkdf2salt: Buffer.from(salt).toString("base64") });
            }
            return json(encrypted.get(path.slice("/diagnostic/".length) as EntryDoc["_id"]));
        });
        const source = createCouchDBDiagnosticSource({ settings: encryptedSettings, fetch });
        try {
            expect(await source.get(metadata._id)).toMatchObject(metadata);
            expect(await source.get(chunk._id)).toMatchObject(chunk);
            expect(fetch.mock.calls.filter(([request]) => request.includes("_local/"))).toHaveLength(1);
        } finally {
            await source.close();
        }
        const missingSeedFetch = vi.fn(async (request: string, options: RequestInit) => {
            expect(options.method).toBe("GET");
            return request.includes("_local/") ? json({ error: "not_found" }, 404) : json(encrypted.get(metadata._id));
        });
        const missing = createCouchDBDiagnosticSource({ settings: encryptedSettings, fetch: missingSeedFetch });
        try {
            await expect(missing.get(metadata._id)).rejects.toMatchObject({ reason: "security-seed-unavailable" });
            expect(missingSeedFetch).toHaveBeenCalledTimes(2);
        } finally {
            await missing.close();
        }
    });

    it("preserves the typed plaintext rejection through direct and bulk diagnostic reads", async () => {
        const id = "h:+diagnostic-plaintext";
        const document = { _id: id, _rev: "1-plaintext", type: "leaf", data: "plaintext body" };
        const encryptedSettings = {
            ...settings,
            encrypt: true,
            passphrase: "diagnostic-policy-secret",
            E2EEAlgorithm: E2EEAlgorithms.V2,
            acceptUnencryptedContent: false,
        };
        const source = createCouchDBDiagnosticSource({
            settings: encryptedSettings,
            fetch: async (request) => {
                if (new URL(request).pathname.endsWith("/_all_docs")) {
                    return json({ rows: [{ key: id, id, doc: document }] });
                }
                return json(document);
            },
        });
        try {
            await expect(source.get(id)).rejects.toBeInstanceOf(UnencryptedContentRejectedError);
            const results = await source.getMany!([id]);
            expect(results[0]?.error).toBeInstanceOf(UnencryptedContentRejectedError);
            expect(results[0]?.error).toMatchObject({
                documentId: id,
                contentKind: "chunk",
                code: "UNENCRYPTED_CONTENT_REJECTED",
            });
        } finally {
            await source.close();
        }
    });

    it("discards an in-flight native response after cancellation and issues no later request", async () => {
        const controller = new AbortController();
        const fetch = vi.fn(async () => {
            controller.abort();
            return json({ update_seq: "1" });
        });
        const source = createCouchDBDiagnosticSource({ settings, fetch, signal: controller.signal });
        await expect(source.info()).rejects.toMatchObject({ name: "AbortError" });
        await expect(source.get("private-id")).rejects.toMatchObject({ name: "AbortError" });
        await source.close();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("reports encrypted documents as unreadable when encryption is disabled", async () => {
        for (const doc of [
            { _id: "h:+encrypted", _rev: "1-chunk", type: "leaf", e_: true, data: "%=ciphertext" },
            { _id: "f:encrypted", _rev: "1-meta", type: "plain", path: "/\\:ciphertext", children: [] },
        ]) {
            const source = createCouchDBDiagnosticSource({ settings, fetch: async () => json(doc) });
            try {
                await expect(source.get(doc._id)).rejects.toMatchObject({ reason: "document-unreadable" });
            } finally {
                await source.close();
            }
        }
    });

    it("discards response text and distinguishes HTTP absence from unreadability", async () => {
        for (const status of [404, 403, 500]) {
            const source = createCouchDBDiagnosticSource({
                settings,
                fetch: async () => new Response("private-server-error-and-password", { status }),
            });
            await expect(source.get("private-id")).rejects.toMatchObject({
                reason: "document-unreadable",
                message: "document-unreadable",
                missing: status === 404,
            });
            await source.close();
        }
    });

    it("requires an explicit missing revision when a caller uses individual GETs", async () => {
        for (const [reason, missing] of [
            ["missing", true],
            ["Database does not exist.", false],
        ] as const) {
            const source = createCouchDBDiagnosticSource({
                settings,
                fetch: async () => json({ error: "not_found", reason }, 404),
            });
            try {
                await expect(source.get("file.md", { rev: "1-old" })).rejects.toMatchObject({
                    reason: "document-unreadable",
                    missing,
                });
            } finally {
                await source.close();
            }
        }
    });

    it("rejects encrypted Metadata left undecoded when its stored ID has lost the encryption prefix", async () => {
        const doc = { _id: "wrong-id", _rev: "1-meta", type: "plain", path: "/\\:ciphertext", children: [] };
        const source = createCouchDBDiagnosticSource({
            settings: { ...settings, encrypt: true, passphrase: "test-only", E2EEAlgorithm: E2EEAlgorithms.V2 },
            fetch: async () => json(doc),
        });
        try {
            await expect(source.get(doc._id)).rejects.toMatchObject({ reason: "document-unreadable" });
        } finally {
            await source.close();
        }
    });
});
