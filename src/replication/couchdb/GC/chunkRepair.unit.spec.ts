import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, E2EEAlgorithms, HashAlgorithms, IDPrefixes } from "@lib/common/types.ts";
import type { DocumentID, EntryDoc, EntryLeaf, RemoteDBSettings } from "@lib/common/types.ts";
import { HashManager } from "@lib/managers/HashManager/HashManager.ts";
import { MARK_SHIFT_COMPRESSED, replicationFilter } from "@lib/pouchdb/compress.ts";
import { enableEncryption } from "@lib/pouchdb/encryption.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-http.ts";
import type { ISettingService } from "@lib/services/base/IService.ts";
import { createGcChunkVerifier, readCurrentGcChunks, reconcileGcChunks } from "./chunkRepair.ts";

const CHUNK = "h:requested" as DocumentID;
const OTHER = "h:other" as DocumentID;
const DELETED = "2-deleted";

type WireDoc = {
    _id: string;
    _rev?: string;
    _deleted?: boolean;
    _conflicts?: readonly string[];
    type?: string;
    data?: string;
    e_?: boolean;
    isCorrupted?: boolean;
    _revisions?: { start: number; ids: readonly string[] };
};
type WireRow =
    | { key: string; error: "not_found" }
    | { key: string; id: string; value: { rev: string | undefined; deleted?: boolean }; doc: WireDoc | null };
type RevisionRequest = { id: string; rev: string };
type WireWrite = { docs: WireDoc[]; new_edits: boolean };

function localChunk(id = CHUNK, data = "original bytes"): EntryLeaf {
    return { _id: id, _rev: "1-known-ancestor", type: "leaf", data };
}

function remoteFixture(
    documents: ReadonlyMap<string, WireDoc> = new Map(),
    afterWrite?: (stored: Map<string, WireDoc>, write: WireWrite) => Response,
    siblingRevisions: readonly WireDoc[] = [],
    exactRevisions: readonly WireDoc[] = []
) {
    const stored = new Map(documents);
    const reads: string[][] = [];
    const revisionReads: RevisionRequest[][] = [];
    const exactReads: RevisionRequest[] = [];
    const writes: WireWrite[] = [];
    const db = new PouchDB<EntryDoc>("https://gc.example.test/vault", {
        adapter: "http",
        skip_setup: true,
        fetch: async (request, options) => {
            const url = new URL(typeof request === "string" ? request : request.url);
            const method = options?.method ?? (typeof request === "string" ? undefined : request.method);
            if (url.pathname === "/vault/_all_docs") {
                expect(options?.method).toBe("POST");
                expect(url.searchParams.get("include_docs")).toBe("true");
                expect(url.searchParams.get("conflicts")).toBe("true");
                const { keys } = JSON.parse(String(options?.body)) as { keys: string[] };
                reads.push(keys);
                const rows = keys.map<WireRow>((key) => {
                    const doc = stored.get(key);
                    if (!doc) {
                        return { key, error: "not_found" };
                    }
                    if (doc._deleted) {
                        return { key, id: key, value: { rev: doc._rev, deleted: true }, doc: null };
                    }
                    return { key, id: key, value: { rev: doc._rev }, doc };
                });
                return Response.json({ total_rows: rows.length, offset: 0, rows });
            }
            if (url.pathname === "/vault/_bulk_get") {
                expect(options?.method).toBe("POST");
                const { docs } = JSON.parse(String(options?.body)) as { docs: RevisionRequest[] };
                revisionReads.push(docs);
                const results = docs.map(({ id, rev }) => {
                    const doc = siblingRevisions.find((sibling) => sibling._id === id && sibling._rev === rev);
                    return {
                        id,
                        docs: [doc ? { ok: doc } : { error: { id, rev, error: "not_found", reason: "missing" } }],
                    };
                });
                return Response.json({ results });
            }
            if ((method === undefined || method === "GET") && !url.pathname.endsWith("/_all_docs")) {
                const id = decodeURIComponent(url.pathname.slice("/vault/".length));
                const rev = url.searchParams.get("rev") ?? "";
                exactReads.push({ id, rev });
                const doc = exactRevisions.find((candidate) => candidate._id === id && candidate._rev === rev);
                return doc
                    ? Response.json(doc)
                    : Response.json({ error: "not_found", reason: "missing" }, { status: 404 });
            }
            if (url.pathname !== "/vault/_bulk_docs") {
                throw new Error(`Unexpected request to ${url.pathname}`);
            }
            expect(options?.method).toBe("POST");
            const write = JSON.parse(String(options?.body)) as WireWrite;
            writes.push(write);
            expect(write.new_edits).toBe(true);
            const results = write.docs.map((doc) => {
                if (doc._deleted) {
                    expect(doc._rev).toBeDefined();
                    const current = stored.get(doc._id);
                    expect(current?._conflicts).toContain(doc._rev);
                    const remaining = current?._conflicts?.filter((rev) => rev !== doc._rev);
                    stored.set(doc._id, { ...current, _conflicts: remaining });
                    const generation = Number(doc._rev?.split("-")[0]) + 1;
                    return { id: doc._id, rev: `${generation}-closed`, ok: true };
                }
                expect(doc).not.toHaveProperty("_rev");
                if (!stored.get(doc._id)?._deleted) {
                    return { id: doc._id, error: "conflict", reason: "Document update conflict" };
                }
                const rev = "3-recreated";
                stored.set(doc._id, { ...doc, _rev: rev });
                return { id: doc._id, rev, ok: true };
            });
            return afterWrite ? afterWrite(stored, write) : Response.json(results, { status: 201 });
        },
    });
    return { db, reads, revisionReads, exactReads, writes, stored };
}

function fixtureHashManager(setting: RemoteDBSettings) {
    return new HashManager({ settingService: { currentSettings: () => setting } as ISettingService });
}

function fixtureSources() {
    return {
        readLocalChunk: vi.fn(async (id: DocumentID) => localChunk(id)),
        verifyChunk: vi.fn(async (_id: DocumentID, data: string) => data === "original bytes"),
    };
}

describe("reconcileGcChunks", () => {
    it("recognises the published GC tombstone when another deleted leaf wins", async () => {
        const winner = { _id: CHUNK, _rev: "3-other-deletion", _deleted: true };
        const exact = {
            _id: CHUNK,
            _rev: DELETED,
            _deleted: true,
            _revisions: { start: 2, ids: ["deleted", "parent"] },
        };
        const { db, reads, exactReads, writes } = remoteFixture(new Map([[CHUNK, winner]]), undefined, [], [exact]);

        const current = await readCurrentGcChunks(db, [{ id: CHUNK, rev: DELETED }], fixtureSources());

        expect(current.get(CHUNK)).toEqual({ kind: "deleted" });
        expect(reads).toEqual([[CHUNK]]);
        expect(exactReads).toEqual([{ id: CHUNK, rev: DELETED }]);
        expect(writes).toEqual([]);
    });

    it("leaves unreferenced tombstones alone and makes no Chunk requests", async () => {
        const { db, reads, revisionReads, writes } = remoteFixture();
        const sources = fixtureSources();
        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [OTHER], sources);
        expect(reads).toEqual([]);
        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([]);
        expect(sources.readLocalChunk).not.toHaveBeenCalled();
        expect(sources.verifyChunk).not.toHaveBeenCalled();
    });

    it("reads each matched winner once and recreates only the exact tombstone as a new edit", async () => {
        const { db, reads, revisionReads, writes } = remoteFixture(
            new Map<string, WireDoc>([
                [CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }],
                [OTHER, localChunk(OTHER)],
            ])
        );
        const sources = fixtureSources();
        await reconcileGcChunks(
            db,
            new Map([
                [CHUNK, DELETED],
                [OTHER, DELETED],
                ["h:unused", DELETED],
            ]),
            [CHUNK, OTHER, CHUNK, "h:unlisted"],
            sources
        );
        expect(reads).toEqual([[CHUNK, OTHER], [CHUNK]]);
        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([{ new_edits: true, docs: [{ _id: CHUNK, type: "leaf", data: "original bytes" }] }]);
        expect(sources.readLocalChunk.mock.calls).toEqual([[CHUNK]]);
    });

    it("accepts the live winner and closes its exact loser without fetching either body", async () => {
        const loser = "1-11111111";
        const winner = { ...localChunk(), _rev: "3-33333333", _conflicts: [loser] };
        const { db, reads, revisionReads, writes } = remoteFixture(new Map([[CHUNK, winner]]));
        const sources = fixtureSources();

        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], sources);

        expect(reads).toEqual([[CHUNK], [CHUNK]]);
        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([{ new_edits: true, docs: [{ _id: CHUNK, _rev: loser, _deleted: true }] }]);
        expect(sources.readLocalChunk).not.toHaveBeenCalled();
    });

    it("closes exact losing revisions from the live winner without fetching their bodies", async () => {
        const winner = { ...localChunk(), _rev: "3-cccccccc", _conflicts: ["2-aaaaaaaa", "2-bbbbbbbb"] };
        const { db, revisionReads, writes, reads } = remoteFixture(new Map([[CHUNK, winner]]));

        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], fixtureSources());

        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([
            {
                new_edits: true,
                docs: [
                    { _id: CHUNK, _rev: "2-aaaaaaaa", _deleted: true },
                    { _id: CHUNK, _rev: "2-bbbbbbbb", _deleted: true },
                ],
            },
        ]);
        expect(reads).toEqual([[CHUNK], [CHUNK]]);
    });

    it("accepts the verified winner after a concurrent conflict appears during loser settlement", async () => {
        const loser = "2-aaaaaaaa";
        const winner = { ...localChunk(), _rev: "3-cccccccc", _conflicts: [loser] };
        const afterWrite = (stored: Map<string, WireDoc>) => {
            stored.set(CHUNK, { ...stored.get(CHUNK), _conflicts: ["2-bbbbbbbb"] });
            return Response.json([{ id: CHUNK, error: "conflict", status: 409 }], { status: 201 });
        };
        const { db, reads, revisionReads, writes } = remoteFixture(new Map([[CHUNK, winner]]), afterWrite);
        const sources = fixtureSources();

        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], sources);

        expect(reads).toEqual([[CHUNK], [CHUNK]]);
        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([{ new_edits: true, docs: [{ _id: CHUNK, _rev: loser, _deleted: true }] }]);
        expect(sources.readLocalChunk).not.toHaveBeenCalled();
    });

    it("keeps read-only current-state inspection free of writes and sibling-body fetches", async () => {
        const winner = { ...localChunk(), _rev: "3-cccccccc", _conflicts: ["2-aaaaaaaa"] };
        const { db, revisionReads, writes } = remoteFixture(new Map([[CHUNK, winner]]));

        const current = await readCurrentGcChunks(db, [{ id: CHUNK, rev: DELETED }], fixtureSources());

        expect(current.get(CHUNK)).toEqual({ kind: "live", data: "original bytes", conflicts: ["2-aaaaaaaa"] });
        expect(revisionReads).toEqual([]);
        expect(writes).toEqual([]);
    });

    it.each([
        ["missing winner", undefined],
        ["different deletion", { _id: CHUNK, _rev: "3-other-deletion", _deleted: true }],
        ["unrelated live document", { _id: CHUNK, _rev: "3-live", type: "plain", data: "original bytes" }],
        ["incorrect live bytes", { ...localChunk(CHUNK, "unexpected bytes"), _rev: "3-live" }],
        ["malformed live conflict list", { ...localChunk(), _rev: "3-live", _conflicts: ["invalid-rev"] }],
    ] as const)("rereads %s before holding its reference", async (_description, doc) => {
        const { db, reads, writes } = remoteFixture(doc ? new Map([[CHUNK, { ...doc }]]) : undefined);
        const sources = fixtureSources();
        await expect(reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], sources)).rejects.toThrow(CHUNK);
        expect(reads).toEqual([[CHUNK], [CHUNK]]);
        expect(writes).toEqual([]);
        expect(sources.readLocalChunk).not.toHaveBeenCalled();
    });

    it.each([false, localChunk(CHUNK, "wrong bytes"), { ...localChunk(), isCorrupted: true }] satisfies (
        | false
        | EntryLeaf
    )[])("holds the reference when the local body cannot be verified", async (doc) => {
        const { db, writes } = remoteFixture(new Map([[CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }]]));
        const { verifyChunk } = fixtureSources();
        await expect(
            reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], {
                readLocalChunk: async () => doc,
                verifyChunk,
            })
        ).rejects.toThrow(CHUNK);
        expect(writes).toEqual([]);
    });

    it("uses a verified local live winner as the restore source even when local siblings remain", async () => {
        const { db, writes } = remoteFixture(new Map([[CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }]]));
        const sources = fixtureSources();
        sources.readLocalChunk.mockResolvedValue({ ...localChunk(), _conflicts: ["2-local-loser"] });

        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], sources);

        expect(writes).toEqual([{ new_edits: true, docs: [{ _id: CHUNK, type: "leaf", data: "original bytes" }] }]);
    });

    it("requests recovery for each exact tombstone without verified local bytes and keeps catch-up pending", async () => {
        const { db, reads, writes } = remoteFixture(
            new Map([
                [CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }],
                [OTHER, { _id: OTHER, _rev: DELETED, _deleted: true }],
            ])
        );
        const requestRepair = vi.fn(async (_deletion: { id: string; rev: string }) => {});
        await expect(
            reconcileGcChunks(
                db,
                new Map([
                    [CHUNK, DELETED],
                    [OTHER, DELETED],
                ]),
                [CHUNK, OTHER],
                {
                    ...fixtureSources(),
                    readLocalChunk: async () => false,
                    requestRepair,
                }
            )
        ).rejects.toThrow(CHUNK);
        expect(requestRepair.mock.calls).toEqual([[{ id: CHUNK, rev: DELETED }], [{ id: OTHER, rev: DELETED }]]);
        expect(reads).toEqual([[CHUNK, OTHER]]);
        expect(writes).toEqual([]);
    });

    it.each(["lost response", "conflict"] as const)("verifies the current bytes after a %s", async (outcome) => {
        const { db, reads, writes } = remoteFixture(
            new Map([[CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }]]),
            () => {
                if (outcome === "lost response") {
                    throw new TypeError("Connection closed after the write");
                }
                return Response.json([{ id: CHUNK, error: "conflict", reason: "Document update conflict" }], {
                    status: 201,
                });
            }
        );
        await reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], fixtureSources());
        expect(writes).toHaveLength(1);
        expect(reads).toEqual([[CHUNK], [CHUNK]]);
    });

    it("holds the reference if the post-write winner does not contain the original bytes", async () => {
        const { db, reads } = remoteFixture(
            new Map([[CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }]]),
            (stored) => {
                stored.set(CHUNK, { _id: CHUNK, _rev: "4-peer", type: "leaf", data: "different bytes" });
                return Response.json([{ id: CHUNK, rev: "3-recreated", ok: true }], { status: 201 });
            }
        );
        await expect(
            reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], {
                ...fixtureSources(),
                verifyChunk: async () => true,
            })
        ).rejects.toThrow(CHUNK);
        expect(reads).toEqual([[CHUNK], [CHUNK]]);
    });

    it("stops before the remote write if the session ends while reading the local bytes", async () => {
        const { db, reads, writes } = remoteFixture(new Map([[CHUNK, { _id: CHUNK, _rev: DELETED, _deleted: true }]]));
        const controller = new AbortController();
        await expect(
            reconcileGcChunks(db, new Map([[CHUNK, DELETED]]), [CHUNK], {
                ...fixtureSources(),
                checkActive: () => controller.signal.throwIfAborted(),
                readLocalChunk: async () => {
                    controller.abort(new Error("Session ended"));
                    return localChunk();
                },
            })
        ).rejects.toThrow("Session ended");
        expect(reads).toEqual([[CHUNK]]);
        expect(writes).toEqual([]);
    });

    it("verifies the decoded body after a compressed repair write", async () => {
        const settings = { ...DEFAULT_SETTINGS, encrypt: false };
        const manager = fixtureHashManager(settings);
        await manager.initialise();
        const data = "repeated bytes 水".repeat(120);
        const id = `${IDPrefixes.Chunk}${await manager.computeHash(data)}` as DocumentID;
        const { db, stored } = remoteFixture(new Map([[id, { _id: id, _rev: DELETED, _deleted: true }]]));
        replicationFilter(db, true);
        await reconcileGcChunks(db, new Map([[id, DELETED]]), [id], {
            readLocalChunk: async () => localChunk(id, data),
            verifyChunk: createGcChunkVerifier(settings, manager),
        });
        expect(stored.get(id)?.data?.startsWith(MARK_SHIFT_COMPRESSED)).toBe(true);
    });

    it.each([E2EEAlgorithms.V1, E2EEAlgorithms.V2, E2EEAlgorithms.ForceV1])(
        "uses the configured encryption for repair and verifies decoded readback (%s)",
        async (algorithm) => {
            const settings: RemoteDBSettings = {
                ...DEFAULT_SETTINGS,
                encrypt: true,
                passphrase: "test vault",
                E2EEAlgorithm: algorithm,
            };
            const hashManager = fixtureHashManager(settings);
            await hashManager.initialise();
            const data = "original bytes";
            const id = `${IDPrefixes.Chunk}${await hashManager.computeHash(data)}` as DocumentID;
            const { db, stored } = remoteFixture(new Map([[id, { _id: id, _rev: DELETED, _deleted: true }]]));
            enableEncryption(db, settings.passphrase, false, false, async () => new Uint8Array(32), algorithm);
            await reconcileGcChunks(db, new Map([[id, DELETED]]), [id], {
                readLocalChunk: async () => localChunk(id, data),
                verifyChunk: createGcChunkVerifier(settings, hashManager),
            });
            expect(stored.get(id)).toMatchObject({ _id: id, _rev: "3-recreated", type: "leaf", e_: true });
            expect(stored.get(id)?.data).not.toBe(data);
        }
    );
});

describe("createGcChunkVerifier", () => {
    it("holds encrypted Chunk IDs when the CouchDB transport disables encryption for the legacy sentinel", async () => {
        const settings = { ...DEFAULT_SETTINGS, encrypt: true, passphrase: "false" };
        const manager = fixtureHashManager(settings);
        await manager.initialise();
        const data = "original bytes";
        const id = `${IDPrefixes.Chunk}${await manager.computeHash(data)}` as DocumentID;
        const { db, writes } = remoteFixture(new Map([[id, { _id: id, _rev: DELETED, _deleted: true }]]));
        await expect(
            reconcileGcChunks(db, new Map([[id, DELETED]]), [id], {
                readLocalChunk: async () => localChunk(id, data),
                verifyChunk: createGcChunkVerifier(settings, manager),
            })
        ).rejects.toThrow(id);
        expect(writes).toEqual([]);
    });
    it.each(Object.values(HashAlgorithms))(
        "verifies the configured legacy Chunk ID algorithm (%s)",
        async (hashAlg) => {
            const settings = { ...DEFAULT_SETTINGS, hashAlg, encrypt: true, passphrase: "test vault" };
            const manager = fixtureHashManager(settings);
            await manager.initialise();
            const data = "original bytes";
            const encryptedId = `${IDPrefixes.Chunk}${await manager.computeHash(data)}` as DocumentID;
            const plainId = `${IDPrefixes.Chunk}${await manager.computeHashWithoutEncryption(data)}` as DocumentID;
            const verify = createGcChunkVerifier(settings, manager);
            expect(await verify(encryptedId, data)).toBe(true);
            expect(await verify(encryptedId, "corrupt")).toBe(false);
            expect(await verify(plainId, data)).toBe(false);
            const verifyPlain = createGcChunkVerifier({ ...settings, acceptUnencryptedContent: true }, manager);
            expect(await verifyPlain(plainId, data)).toBe(true);
        }
    );

    it("verifies independent and legacy encrypted Chunk IDs in the same vault", async () => {
        const legacySettings = { ...DEFAULT_SETTINGS, encrypt: true, passphrase: "test vault" };
        const settings = {
            ...legacySettings,
            idDerivationVersion: 1 as const,
            idDerivationKey: "f3205cc41d24116d8c2484993c9d9a2e667373af338ba02f2ee71199adb82f2e",
        };
        const legacyManager = fixtureHashManager(legacySettings);
        const manager = fixtureHashManager(settings);
        await Promise.all([legacyManager.initialise(), manager.initialise()]);
        const data = "original bytes";
        const legacyId = `${IDPrefixes.Chunk}${await legacyManager.computeHash(data)}` as DocumentID;
        const derivedId = `${IDPrefixes.Chunk}${await manager.computeHash(data)}` as DocumentID;
        const verify = createGcChunkVerifier(settings, manager);
        expect(derivedId).not.toEqual(legacyId);
        expect(await verify(derivedId, data)).toBe(true);
        expect(await verify(legacyId, data)).toBe(true);
        expect(await verify(derivedId, "corrupt")).toBe(false);
    });
});
