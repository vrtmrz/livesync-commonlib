import { describe, expect, it, vi } from "vitest";
import { HKDF_ENCRYPTED_PREFIX } from "octagonal-wheels/encryption/hkdf";
import { ENCRYPT_V2_PREFIX } from "octagonal-wheels/encryption/encryption";
import {
    DEFAULT_SETTINGS,
    DEFAULT_SYNC_PARAMETERS,
    DOCID_SYNC_PARAMETERS,
    E2EEAlgorithms,
    MILESTONE_DOCID,
    NODEINFO_DOCID,
    type DatabaseEntry,
    type DocumentID,
    type EntryDoc,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import { Logger } from "@lib/common/logger.ts";
import { enableEncryption } from "@lib/pouchdb/encryption.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-http.ts";
import { publishDeviceSyncSummary, publishDeviceSyncSummaryForReadmission } from "../index.ts";
import { LiveSyncCouchDBReplicator } from "./LiveSyncReplicator.ts";

const HEAD = "_local/0226942" as DocumentID;
const PAGE = "_local/3a8f52c" as DocumentID;
const MISSING = "_local/6cc649b" as DocumentID;
const OTHER = "_local/7f9f449" as DocumentID;
const DEVICE = "current-node";
const DATABASE = "local-db-1";
const READMISSION = {
    databaseId: DATABASE,
    through: 1,
    lastAppliedGC: 9,
    anchors: [{ id: "private-note", rev: "1-alpha" }],
};
const PAYLOAD = {
    deviceName: "Secret device",
    deviceId: DEVICE,
    fileId: "private/˜絵.md",
    chunks: ["obscure-chunk"],
    lastAppliedGC: 1,
};
const PBKDF2_SALT = new Uint8Array(32).fill(17);
const VAULT_ENCRYPTION = { followVaultEncryption: true } as const;

function createRemote(overrides: Partial<RemoteDBSettings> = {}, hostname = "private.example.test") {
    const setting: RemoteDBSettings = {
        ...DEFAULT_SETTINGS,
        encrypt: true,
        passphrase: "summary test passphrase",
        E2EEAlgorithm: E2EEAlgorithms.V2,
        encryptInternalMetadata: false,
        acceptUnencryptedContent: true,
        ...overrides,
    };
    const milestone = {
        _id: MILESTONE_DOCID,
        _rev: "0-3",
        type: "milestoneinfo",
        created: 123,
        locked: false,
        cleaned: false,
        accepted_nodes: [DEVICE],
        node_info: { "observed-node": { last_connected: 5 } },
    };
    const syncParameters = {
        ...DEFAULT_SYNC_PARAMETERS,
        _rev: "0-1",
        pbkdf2salt: Buffer.from(PBKDF2_SALT).toString("base64"),
    };
    const documents = new Map<string, Record<string, unknown>>([
        [MILESTONE_DOCID, milestone],
        [DOCID_SYNC_PARAMETERS, syncParameters],
    ]);
    const requests: { path: string; method: string; body: BodyInit | null | undefined }[] = [];
    const errors = new Map<string, { status: number; error: string; reason: string }>();
    const db = new PouchDB<EntryDoc>(`https://${hostname}/vault`, {
        adapter: "http",
        skip_setup: true,
        fetch: async (request, options) => {
            const url = new URL(typeof request === "string" ? request : request.url);
            const path = url.pathname;
            const method = options?.method ?? "GET";
            requests.push({ path, method, body: options?.body });
            if (path === "/") {
                return Response.json({ uuid: "couchdb-server-id" });
            }
            if (!path.startsWith("/vault/_local/")) {
                throw new Error(`Unexpected request ${method} ${path}`);
            }
            const id = decodeURIComponent(path.slice("/vault/".length));
            const error = errors.get(id);
            if (error) {
                return Response.json({ error: error.error, reason: error.reason }, { status: error.status });
            }
            if (method === "PUT") {
                const doc = JSON.parse(String(options?.body)) as Record<string, unknown>;
                const rev = documents.has(id) ? "0-2" : "0-1";
                documents.set(id, { ...doc, _rev: rev });
                return Response.json({ ok: true, id, rev }, { status: 201 });
            }
            if (method === "DELETE") {
                if (url.searchParams.get("rev") !== documents.get(id)?._rev) {
                    throw new Error("Delete revision was not supplied");
                }
                documents.delete(id);
                return Response.json({ ok: true, id, rev: "0-0" });
            }
            const doc = documents.get(id);
            return doc ? Response.json(doc) : Response.json({ error: "not_found", reason: "missing" }, { status: 404 });
        },
    });
    const ordinarySalt = vi.fn(async () => PBKDF2_SALT);
    if (setting.encrypt) {
        enableEncryption(
            db,
            setting.passphrase,
            setting.useDynamicIterationCount,
            false,
            ordinarySalt,
            setting.E2EEAlgorithm,
            setting.encryptInternalMetadata,
            setting.acceptUnencryptedContent
        );
    }
    const localDatabase = {
        get: vi.fn(async () => ({ _id: NODEINFO_DOCID, nodeid: DEVICE })),
        id: vi.fn(async () => DATABASE),
    };
    const close = vi.fn(() => db.close());
    const replicator = new LiveSyncCouchDBReplicator({
        services: {
            API: { isMobile: () => false, addLog: Logger },
            database: { localDatabase: { localDatabase } },
        },
    } as never);
    const connect = vi.spyOn(replicator, "connectRemoteCouchDBWithSetting").mockResolvedValue({ db, close } as never);
    return {
        close,
        connect,
        db,
        documents,
        errors,
        localDatabase,
        milestone,
        ordinarySalt,
        replicator,
        requests,
        setting,
        syncParameters,
    };
}

describe("CouchDB Device Sync Summary transport", () => {
    it.each([
        [E2EEAlgorithms.V1, ENCRYPT_V2_PREFIX],
        [E2EEAlgorithms.ForceV1, ENCRYPT_V2_PREFIX],
        [E2EEAlgorithms.V2, HKDF_ENCRYPTED_PREFIX],
    ] as const)(
        "prepares exact %s ciphertext for a direct PUT and checks every local GET",
        async (algorithm, prefix) => {
            const { close, connect, documents, ordinarySalt, replicator, requests, setting } = createRemote({
                E2EEAlgorithm: algorithm,
                useDynamicIterationCount: true,
            });

            await replicator.withDeviceSyncSummaryStore(setting, async ({ deviceId, deviceIds, store }) => {
                expect(deviceId).toBe(DEVICE);
                expect(deviceIds).toEqual([DEVICE, "observed-node"]);
                const draft = await store.prepare(HEAD, PAYLOAD, "0-1");
                expect(requests.every(({ method }) => method !== "PUT")).toBe(true);
                await draft.write();
                const put = requests.find(({ method }) => method === "PUT");
                const body = String(put?.body);
                expect(put?.path).toBe(`/vault/${HEAD}`);
                expect(draft.bytes).toBe(Buffer.byteLength(body));
                expect(JSON.parse(body)).toEqual({
                    _id: HEAD,
                    _rev: "0-1",
                    encryption: expect.any(String),
                    ciphertext: expect.stringMatching(prefix === "%" ? /^%[0-9a-f]/ : /^%=/),
                });
                expect(body).not.toContain(DEVICE);
                expect(body).not.toContain("Secret device");
                expect(body).not.toContain("obscure-chunk");
                expect(ordinarySalt).not.toHaveBeenCalled();
                documents.set(OTHER, { _id: OTHER, _rev: "0-1", payload: PAYLOAD });
                documents.set(PAGE, { ...documents.get(HEAD), _id: PAGE });
                await expect(
                    Promise.allSettled([store.read(HEAD), store.read(OTHER), store.read(PAGE), store.read(MISSING)])
                ).resolves.toEqual([
                    { status: "fulfilled", value: { payload: PAYLOAD, rev: "0-1" } },
                    { status: "rejected", reason: expect.any(Error) },
                    { status: "rejected", reason: expect.any(Error) },
                    { status: "fulfilled", value: undefined },
                ]);
            });

            expect(connect).toHaveBeenCalledWith(setting, false, false);
            expect(close).toHaveBeenCalledOnce();
            expect(requests.filter(({ path }) => path === `/vault/${DOCID_SYNC_PARAMETERS}`)).toHaveLength(
                algorithm === E2EEAlgorithms.V2 ? 1 : 0
            );
        }
    );

    it("keeps plaintext when encryption is disabled and removes only the requested revision", async () => {
        const { documents, replicator, requests, setting } = createRemote({ encrypt: false });
        await replicator.withDeviceSyncSummaryStore(setting, async ({ store }) => {
            const payload = { ...PAYLOAD };
            const draft = await store.prepare(PAGE, payload);
            payload.fileId = "different after prepare";
            await draft.write();
            const body = String(requests.find(({ method }) => method === "PUT")?.body);
            expect(draft.bytes).toBe(Buffer.byteLength(body));
            expect(JSON.parse(body)).toEqual({ _id: PAGE, payload: PAYLOAD });
            await expect(store.read(PAGE)).resolves.toEqual({ payload: PAYLOAD, rev: "0-1" });
            await store.remove(PAGE, "0-1");
            expect(documents.has(PAGE)).toBe(false);
        });
    });

    it("keeps the default Seed document transport and rejects authenticated reads with a wrong key", async () => {
        const { db, documents, replicator, setting, syncParameters } = createRemote();
        await expect(replicator.fetchRemoteDocument(setting, DOCID_SYNC_PARAMETERS, db)).resolves.toEqual(
            syncParameters
        );
        await replicator.putRemoteDocument<DatabaseEntry>(setting, syncParameters, db);
        expect(documents.get(DOCID_SYNC_PARAMETERS)).toMatchObject({ pbkdf2salt: syncParameters.pbkdf2salt });

        const summary = { _id: HEAD, payload: PAYLOAD };
        await replicator.putRemoteDocument<DatabaseEntry>(setting, summary, db, VAULT_ENCRYPTION);
        await expect(replicator.fetchRemoteDocument(setting, HEAD, db, VAULT_ENCRYPTION)).resolves.toMatchObject(
            summary
        );
        await expect(
            replicator.fetchRemoteDocument({ ...setting, passphrase: "wrong" }, HEAD, db, VAULT_ENCRYPTION)
        ).rejects.toThrow();
        await db.close();
    });

    it.each(["missing", "malformed"])("leaves the published Head alone if the configured Seed is %s", async (seed) => {
        const { db, documents, replicator, requests, setting, syncParameters } = createRemote();
        const summary = { _id: HEAD, payload: PAYLOAD };
        await replicator.putRemoteDocument<DatabaseEntry>(setting, summary, db, VAULT_ENCRYPTION);
        const published = documents.get(HEAD);
        expect(published).toHaveProperty("ciphertext");
        if (seed === "missing") {
            documents.delete(DOCID_SYNC_PARAMETERS);
        } else {
            documents.set(DOCID_SYNC_PARAMETERS, { ...syncParameters, pbkdf2salt: "bad" });
        }

        await expect(
            replicator.withDeviceSyncSummaryStore(setting, ({ store }) => store.prepare(HEAD, PAYLOAD, "0-1"))
        ).rejects.toThrow();
        expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(1);
        expect(documents.get(HEAD)).toEqual(published);
    });

    it("allows roster reads without enrolling a missing local participant", async () => {
        const { milestone, replicator, requests, setting } = createRemote({ encrypt: false });
        milestone.accepted_nodes = [];
        await replicator.withDeviceSyncSummaryStore(setting, async ({ deviceId, deviceIds, store }) => {
            expect(deviceId).toBe(DEVICE);
            expect(deviceIds).toEqual(["observed-node"]);
            await expect(store.read(MISSING)).resolves.toBeUndefined();
            await expect(store.prepare(HEAD, PAYLOAD)).rejects.toThrow(/not admitted/);
        });
        expect(requests.every(({ method }) => method !== "PUT")).toBe(true);
    });

    it("publishes only the encrypted owner Head when the owner is outside the Milestone roster", async () => {
        const { documents, milestone, replicator, requests, setting } = createRemote();
        milestone.accepted_nodes = [];
        const savedMilestone = structuredClone(milestone);
        await replicator.withDeviceSyncSummaryStore(setting, async (session) => {
            expect(session.deviceIds).toEqual(["observed-node"]);
            await expect(publishDeviceSyncSummary(session, READMISSION)).resolves.toBeUndefined();
            const first = await publishDeviceSyncSummaryForReadmission(session, READMISSION);
            expect(first).toMatchObject({ databaseId: DATABASE, publication: 1 });
            await expect(publishDeviceSyncSummaryForReadmission(session, READMISSION, first)).resolves.toEqual({
                ...first,
                publication: 2,
            });
        });
        const writes = requests.filter(({ method }) => method === "PUT");
        expect(writes).toHaveLength(2);
        const [{ path }] = writes;
        expect(path).toMatch(/^\/vault\/_local\/[\da-f]{64}$/);
        expect(writes.map((write) => write.path)).toEqual([path, path]);
        expect(writes.every(({ body }) => !String(body).includes("private-note"))).toBe(true);
        expect(requests.filter((request) => request.method === "GET" && request.path === path)).toHaveLength(4);
        expect(documents.get(MILESTONE_DOCID)).toEqual(savedMilestone);
    });

    it.each(["locked", "different database"])("rejects owner readmission when the binding is %s", async (failure) => {
        const { localDatabase, milestone, replicator, requests, setting } = createRemote({ encrypt: false });
        milestone.accepted_nodes = [];
        if (failure === "locked") {
            milestone.locked = true;
        } else {
            localDatabase.id.mockResolvedValue("other-db");
        }
        await expect(
            replicator.withDeviceSyncSummaryStore(setting, (session) =>
                publishDeviceSyncSummaryForReadmission(session, READMISSION)
            )
        ).resolves.toBeUndefined();
        expect(requests.every(({ method }) => method === "GET")).toBe(true);
    });

    it("checks retirement after binding reads and before issuing a management PUT", async () => {
        const { localDatabase, milestone, replicator, requests, setting } = createRemote({ encrypt: false });
        milestone.accepted_nodes = [];
        let retired = false;
        localDatabase.id.mockResolvedValueOnce(DATABASE).mockImplementationOnce(async () => {
            retired = true;
            return DATABASE;
        });
        await expect(
            replicator.withDeviceSyncSummaryStore(setting, (session) =>
                publishDeviceSyncSummaryForReadmission(session, READMISSION, undefined, () => {
                    if (retired) {
                        throw new Error("Exchange retired");
                    }
                })
            )
        ).resolves.toBeUndefined();
        expect(localDatabase.id).toHaveBeenCalledTimes(2);
        expect(requests.every(({ method }) => method === "GET")).toBe(true);
    });

    it("reports missing databases as failures and checks membership again before PUT", async () => {
        const { close, documents, errors, milestone, replicator, requests, setting } = createRemote({ encrypt: false });
        errors.set(OTHER, { status: 404, error: "not_found", reason: "no_db_file" });
        await expect(
            replicator.withDeviceSyncSummaryStore(setting, async ({ store }) => {
                await expect(store.read(OTHER)).rejects.toMatchObject({ status: 404, reason: "no_db_file" });
                const draft = await store.prepare(HEAD, PAYLOAD);
                milestone.locked = true;
                milestone.cleaned = true;
                milestone.accepted_nodes = [];
                await draft.write();
            })
        ).rejects.toThrow();
        expect(requests.every(({ method }) => method !== "PUT")).toBe(true);
        expect(documents.has(HEAD)).toBe(false);
        expect(close).toHaveBeenCalledOnce();
    });

    it("uses server identity across aliases and a fresh identity after remote recreation", async () => {
        const primary = createRemote();
        const alias = createRemote({}, "alias.example.test");
        const recreated = createRemote();
        recreated.milestone.created += 1;
        const getIdentity = ({ replicator, setting }: ReturnType<typeof createRemote>) =>
            replicator.withDeviceSyncSummaryStore(setting, ({ remoteId }) => Promise.resolve(remoteId));
        const [first, same, next] = await Promise.all([
            getIdentity(primary),
            getIdentity(alias),
            getIdentity(recreated),
        ]);
        expect(first).toEqual(same);
        expect(first).not.toEqual(next);
        expect(first).not.toContain("example.test");
    });
});
