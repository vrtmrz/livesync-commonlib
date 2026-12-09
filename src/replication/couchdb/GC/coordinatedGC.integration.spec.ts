import { GCCatchUpRequiredError } from "@lib/replication/GC/errors.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
    DEFAULT_SETTINGS,
    E2EEAlgorithms,
    IDPrefixes,
    MILESTONE_DOCID,
    type EntryDoc,
    type FilePath,
    type RemoteDBSettings,
} from "@lib/common/types.ts";
import { bumpRemoteVersion } from "@lib/pouchdb/negotiation.ts";
import { replicationFilter } from "@lib/pouchdb/compress.ts";
import { enableEncryption } from "@lib/pouchdb/encryption.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { path2id_base } from "@lib/string_and_binary/path.ts";
import { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { applyCouchDBGCCatchUp, createGCPinCodecForSettings, physicalDatabaseId } from "@lib/replication/index.ts";
import { useGCPins } from "@lib/serviceFeatures/gcPins.ts";
import { useGCUnsentChunkRefs } from "@lib/serviceFeatures/gcUnsentChunkRefs.ts";
import {
    LiveSyncCouchDBReplicator,
    type LiveSyncCouchDBReplicatorEnv,
} from "@lib/replication/couchdb/LiveSyncReplicator.ts";
import { assertLocalGCResetAllowed, readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { verifyCouchDBGCAcceptance, couchDBPushOptions, readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { enforceChunkDeletionGeneration, installChunkDeletionGate } from "./chunkDeletionGate.ts";
import { publishCouchDBGCPins } from "./pins.ts";
import { prepareGCConfirmedPush, isSuccessfulGCTransfer } from "./confirmedPush.ts";
import { runCouchDBGCCollection, type GCCollectorContext } from "./collector.ts";
import { readCouchDBGCControl } from "./controlDocument.ts";
import { enrolGCDevice } from "./enrolledDevices.ts";
import { gcPinStore } from "./pinStore.ts";
import { createCouchDBGCTransferParticipant } from "./transferCoordinator.ts";
import { createServiceContext } from "@lib/services/base/ServiceBase.ts";
import { InjectableDatabaseEventService } from "@lib/services/implements/injectable/InjectableDatabaseEventService.ts";

const hostname = process.env.hostname || "http://127.0.0.1:5989/";
const username = process.env.username || "admin";
const password = process.env.password || "testpassword";
const auth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
const chunk = (_id: string, data = _id) => ({ _id, type: "leaf" as const, data });
const note = (_id: string, path: string, ...children: string[]) => ({
    _id,
    path,
    type: "plain" as const,
    children,
    mtime: 1,
    ctime: 1,
    size: 1,
});
const missing = { status: 404 };
const getSalt = async () => new Uint8Array(16).fill(7);

const localDBs: PouchDB.Database<EntryDoc>[] = [];
const remoteDBs: PouchDB.Database<EntryDoc>[] = [];
let remoteUrl: URL | undefined;

function http(url: URL | string, method = "GET") {
    return fetch(url, { method, headers: { Authorization: auth } });
}

afterEach(async () => {
    try {
        await Promise.all([
            ...localDBs.splice(0).map((db) => db.destroy()),
            ...remoteDBs.splice(0).map((db) => db.close()),
        ]);
    } finally {
        if (remoteUrl) {
            const response = await http(remoteUrl, "DELETE");
            expect([200, 202, 404]).toContain(response.status);
            remoteUrl = undefined;
        }
    }
});

it.each([false, true])(
    "replicates an unobfuscated file named livesync-gc-control-v1 over CouchDB (GC enabled: %s)",
    async (enabled) => {
        const dbUrl = new URL(`livesync-gc-${crypto.randomUUID()}`, hostname);
        remoteUrl = dbUrl;
        expect((await http(new URL(`${dbUrl}?n=1`), "PUT")).ok).toBe(true);
        const remote = new PouchDB<EntryDoc>(dbUrl.toString(), { adapter: "http", auth: { username, password } });
        remoteDBs.push(remote);
        const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
        const receiver = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
        localDBs.push(local, receiver);
        const path = "livesync-gc-control-v1" as FilePath;
        const id = await path2id_base(path, false, false);
        expect(id).toBe(path);
        const leaf = chunk("h:+gc-control-name", "Vault file content");
        const metadata = note(id, path, leaf._id);
        const ordinaryPath = "notes/ordinary.md" as FilePath;
        const ordinaryId = await path2id_base(ordinaryPath, false, false);
        const ordinaryLeaf = chunk("h:+ordinary-note", "Ordinary note content");
        const ordinaryMetadata = note(ordinaryId, ordinaryPath, ordinaryLeaf._id);
        await (local as PouchDB.Database).bulkDocs([leaf, metadata, ordinaryLeaf, ordinaryMetadata]);
        if (enabled) {
            await (remote as PouchDB.Database).put({ _id: MILESTONE_DOCID, type: "milestoneinfo", created: 1 });
            await enrolGCDevice(
                { remote, remoteId: (await readCouchDBGCRemoteId(remote))!, local },
                { deviceId: "local", databaseId: await physicalDatabaseId(local) }
            );
        }

        const owned = { db: remote, info: await remote.info(), close: () => remote.close() };
        const settings = { ...DEFAULT_SETTINGS, useCoordinatedGC: enabled, readChunksOnline: false };
        await verifyCouchDBGCAcceptance(owned, settings, local, "local");
        expect(isSuccessfulGCTransfer(await local.replicate.to(remote, couchDBPushOptions()), "pushOnly")).toBe(true);
        await verifyCouchDBGCAcceptance(owned, settings, receiver, "receiver");
        expect(isSuccessfulGCTransfer(await receiver.replicate.from(remote), "pullOnly")).toBe(true);

        await expect(receiver.get(id)).resolves.toMatchObject(metadata);
        await expect(receiver.get(leaf._id)).resolves.toMatchObject(leaf);
        await expect(receiver.get(ordinaryId)).resolves.toMatchObject(ordinaryMetadata);
        await expect(receiver.get(ordinaryLeaf._id)).resolves.toMatchObject(ordinaryLeaf);
        if (enabled) {
            const expectedControl = { _id: "/sys:gc:control-v1", state: "open" };
            await expect(readCouchDBGCControl(remote)).resolves.toMatchObject(expectedControl);
            await expect(readCouchDBGCControl(receiver)).resolves.toMatchObject(expectedControl);
        } else {
            await expect(readCouchDBGCControl(remote)).resolves.toBeUndefined();
        }
    }
);

it.each([
    { name: "plaintext", encrypted: false },
    { name: "strict E2EE V2", encrypted: true },
])(
    "coordinates four devices over real CouchDB 3.5.0 with $name",
    async ({ encrypted }) => {
        expect(await (await http(hostname)).json()).toMatchObject({ version: "3.5.0" });
        const dbUrl = new URL(`livesync-gc-${crypto.randomUUID()}`, hostname);
        remoteUrl = dbUrl;
        expect((await http(new URL(`${dbUrl}?n=1`), "PUT")).ok).toBe(true);
        const settings = {
            ...DEFAULT_SETTINGS,
            versionUpFlash: "",
            couchDB_URI: hostname,
            couchDB_DBNAME: dbUrl.pathname.slice(1),
            usePathObfuscation: false,
            encrypt: encrypted,
            passphrase: "gc-integration-passphrase",
            E2EEAlgorithm: E2EEAlgorithms.V2,
            acceptUnencryptedContent: false,
            useCoordinatedGC: true,
            readChunksOnline: false,
            useEden: false,
        } as RemoteDBSettings;
        const wire = { bulkGet: 0, revsDiff: 0, conflicts: 0 };
        let interrupt = false;
        let interruptedPage: string[] = [];
        function openRemote() {
            const remote = new PouchDB<EntryDoc>(dbUrl.toString(), {
                adapter: "http",
                auth: { username, password },
                fetch: async (url, options) => {
                    const endpoint = new URL(url.toString()).pathname.split("/").at(-1);
                    const response = await fetch(url, options);
                    if (endpoint === "_bulk_get") {
                        wire.bulkGet++;
                    }
                    if (endpoint === "_revs_diff") {
                        wire.revsDiff++;
                    }
                    if (endpoint === "_bulk_docs" && response.ok) {
                        const results: { id: string; ok?: boolean; error?: string }[] = await response.clone().json();
                        wire.conflicts += results.filter(({ error }) => error === "conflict").length;
                        if (interrupt) {
                            interrupt = false;
                            interruptedPage = results.filter(({ ok }) => ok).map(({ id }) => id);
                            throw new Error("Connection lost after CouchDB wrote the first deletion page.");
                        }
                    }
                    return response;
                },
            });
            replicationFilter(remote, false);
            if (encrypted) {
                enableEncryption(remote, settings.passphrase, false, false, getSalt, E2EEAlgorithms.V2, false, false);
            }
            remoteDBs.push(remote);
            return remote;
        }

        const remote = openRemote();
        const setGCPullGuard = installChunkDeletionGate(remote);
        const originalPhysicalId = await physicalDatabaseId(remote);
        const originalMilestone = 3500;
        expect(await bumpRemoteVersion(remote)).toBe(true);
        await (remote as PouchDB.Database).put({
            _id: MILESTONE_DOCID, type: "milestoneinfo", created: originalMilestone,
            locked: false, accepted_nodes: [], tweak_values: {},
        });
        const remoteId = (await readCouchDBGCRemoteId(remote))!;
        const owned = { db: remote, info: await remote.info(), close: () => remote.close() };
        const pinCodec = createGCPinCodecForSettings(settings, getSalt);
        const pins = gcPinStore(remote, remoteId, encrypted, pinCodec);
        const hooks = {
            collectGCRetainedRefs: createGCRetainedRefContributors().collectGCRetainedRefs,
        };
        useGCPins(hooks);
        useGCUnsentChunkRefs(hooks);

        async function device(deviceId: string) {
            const local = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
            localDBs.push(local);
            const member = { deviceId, databaseId: await physicalDatabaseId(local) };
            await enrolGCDevice({ remote, remoteId, local }, member);
            const checked = await verifyCouchDBGCAcceptance(owned, settings, local, deviceId);
            await checked.bindGCPosition!();
            const clearCaches = vi.fn();
            const databaseEvents = new InjectableDatabaseEventService(createServiceContext());
            databaseEvents.onBeforeResetDatabase.addHandler(async ({ database }) => {
                await assertLocalGCResetAllowed(database);
                return true;
            });
            const owner: LiveSyncLocalDB = Object.assign(Object.create(LiveSyncLocalDB.prototype), {
                env: { services: { databaseEvents } },
                localDatabase: local,
                readFromDatabase: <T>(read: (db: PouchDB.Database<EntryDoc>) => Promise<T>) => read(local),
                _managers: { chunkManager: { clearCaches } },
            });
            Object.defineProperty(owner, "closeSignal", { value: new AbortController().signal });
            const replication = {
                parseSynchroniseResult: async () => true,
                suspendPeerTransport: async () => [async () => {}],
            };
            const remoteService = {
                couchDBTransferParticipant: createCouchDBGCTransferParticipant(replication, undefined, () => {}),
                openCouchDBConnection: async () => ({ ...owned, info: await remote.info(), close: async () => {} }),
            };
            const replicator = new LiveSyncCouchDBReplicator({
                services: {
                    API: {
                        addLog: () => {},
                        isMobile: () => false,
                        getAppVersion: () => "test",
                        getPluginVersion: () => "test",
                        getPlatform: () => "test",
                    },
                    vault: { vaultName: () => "test", getVaultName: () => deviceId },
                    database: { localDatabase: owner, localDatabaseDirect: owner },
                    replication,
                    remote: remoteService,
                    replicator: { replicationStatics: {}, runFiniteReplicationActivity: (task: () => Promise<unknown>) => task() },
                },
            } as unknown as LiveSyncCouchDBReplicatorEnv);
            replicator.nodeid = deviceId;
            vi.spyOn(replicator, "ensurePBKDF2Salt").mockResolvedValue(true);

            async function admitPush() {
                const policy = await remoteService.couchDBTransferParticipant
                    .prepareConnection(owned, settings, local, deviceId);
                const session = await policy.prepareTransfer({
                    localOwner: owner, settings, mode: "pushOnly", continuous: false,
                    getSecuritySeed: getSalt, log: () => {},
                });
                await session.close();
            }

            async function catchUp() {
                const control = await readCouchDBGCControl(remote);
                assert.ok(control);
                return await replicator.runMaintenancePull(settings, (processPull, connection) =>
                    applyCouchDBGCCatchUp(remoteService, {
                        localOwner: owner, connection, settings, remoteId, member,
                        expectedControlRev: control._rev, processPull,
                        getSecuritySeed: getSalt,
                    })
                );
            }

            async function pull() {
                expect(isSuccessfulGCTransfer(await local.replicate.from(remote), "pullOnly")).toBe(true);
            }

            async function publishPins() {
                await publishCouchDBGCPins(local, remote, remoteId, settings, getSalt, (error) => {
                    throw error;
                });
            }

            async function push() {
                await admitPush();
                const control = await readCouchDBGCControl(remote);
                const confirmation = await prepareGCConfirmedPush(local, remote, remoteId, control?._rev, "pushOnly", (error) => {
                    throw error;
                });
                const transfer = await local.replicate.to(remote, couchDBPushOptions());
                expect(isSuccessfulGCTransfer(transfer, "pushOnly")).toBe(true);
                const diffs = wire.revsDiff;
                await confirmation!.complete(Promise.resolve(transfer));
                return wire.revsDiff - diffs;
            }

            return { local, member, owner, replicator, admitPush, catchUp, pull, push, publishPins, clearCaches };
        }

        const a = await device("A");
        const b = await device("B");
        const c = await device("C");
        const d = await device("D");
        expect(await readCouchDBGCControl(remote)).toMatchObject({
            state: "open",
            completedGeneration: 0,
            members: [a.member, b.member, c.member, d.member],
        });
        await expect(verifyCouchDBGCAcceptance(owned, { readChunksOnline: true }, a.local, "A")).rejects.toThrow(
            "Fetch chunks on demand"
        );
        await expect(verifyCouchDBGCAcceptance(owned, { useEden: true }, a.local, "A")).rejects.toThrow(
            "Incubate Chunks in Document"
        );
        await expect(a.replicator.sendChunks(settings, remote, false)).rejects.toThrow("Sending all chunks directly");

        const chunkId = (suffix: string) => `${encrypted ? IDPrefixes.EncryptedChunk : IDPrefixes.Chunk}${suffix}`;
        const orphan = (index: number) => chunkId(`orphan-${String(index).padStart(3, "0")}`);
        const shared = note("f:shared-id", "private/shared-note.md", chunkId("shared"));
        const oldD = note("f:offline-d", "private/offline-d.md", chunkId("d-old"));
        const conflict = note("f:conflict", "private/conflict.md", chunkId("merge-base"));
        const history = note("f:history", "private/history.md", chunkId("history"));
        const editA = note("f:edited-a", "private/edit-a.md", orphan(100));
        const editB = note("f:edited-b", "private/edit-b.md", orphan(0));
        const storage = remote as PouchDB.Database;
        await storage.bulkDocs([
            ...[
                chunkId("shared"),
                chunkId("d-old"),
                chunkId("merge-base"),
                chunkId("branch-a"),
                chunkId("branch-b"),
                chunkId("history"),
            ].map((id) => chunk(id)),
            ...Array.from({ length: 101 }, (_, index) => chunk(orphan(index))),
            shared,
            oldD,
        ]);
        const base = await storage.put(conflict);
        await storage.bulkDocs(
            ["a", "b"].map((branch) => ({
                ...conflict,
                children: [chunkId(`branch-${branch}`)],
                _rev: `2-${branch.repeat(32)}`,
                _revisions: { start: 2, ids: [branch.repeat(32), base.rev.split("-")[1]] },
            })),
            { new_edits: false }
        );
        expect((await storage.get(conflict._id, { conflicts: true }))._conflicts).toHaveLength(1);
        await expect(storage.get(conflict._id, { rev: base.rev })).resolves.toMatchObject({
            children: [chunkId("merge-base")],
        });

        await d.pull();
        await d.publishPins();
        await storage.put({ ...(await storage.get(oldD._id)), children: [chunkId("shared")] });

        const oldHistory = await storage.put(history);
        for (const target of [a, b, c]) {
            await target.pull();
            await target.publishPins();
        }
        await storage.put({ ...(await storage.get(history._id)), children: [chunkId("shared")] });
        for (const target of [a, b, c]) {
            await target.pull();
            await target.publishPins();
        }
        expect(await pins.read("summary", d.member)).toContainEqual({
            id: oldD._id,
            rev: (await d.local.get(oldD._id))._rev,
        });
        expect(await pins.read("history", a.member)).toContainEqual({
            id: history._id,
            rev: oldHistory.rev,
            expiresAt: expect.any(Number),
        });

        async function rawDocument(id: string) {
            const path = id.startsWith("_local/")
                ? `_local/${encodeURIComponent(id.slice(7))}`
                : encodeURIComponent(id);
            const response = await http(`${dbUrl}/${path}`);
            expect(response.ok).toBe(true);
            return await response.json();
        }
        for (const kind of ["summary", "history"] as const) {
            const id = `_local/livesync-gc-pin-v1-${kind}-${encodeURIComponent(JSON.stringify(["A", a.member.databaseId]))}`;
            const doc = await rawDocument(id);
            if (encrypted) {
                expect(doc).toMatchObject({ ciphertext: expect.any(String) });
                expect(doc).not.toHaveProperty("refs");
                const body = JSON.stringify(doc);
                for (const secret of [history._id, history.path, shared._id, shared.path]) {
                    expect(body).not.toContain(secret);
                }
            } else {
                expect(doc.refs).toEqual(expect.arrayContaining([expect.objectContaining({ id: history._id })]));
            }
        }
        const expired = { id: shared._id, rev: (await a.local.get(shared._id))._rev, expiresAt: 1 };
        await pins.recordHistory(a.member, [expired], 0);
        expect(await pins.read("history", a.member)).toContainEqual(expired);
        await publishCouchDBGCPins(a.local, remote, remoteId, settings, getSalt, (error) => { throw error; });
        expect(await pins.read("history", a.member)).not.toContainEqual(expired);

        const rawChunk = await rawDocument(orphan(0));
        if (encrypted) {
            expect(rawChunk).toMatchObject({ e_: true });
        }
        expect(rawChunk.data === orphan(0)).toBe(!encrypted);

        const streamingRemote = openRemote();
        const setGuard = installChunkDeletionGate(streamingRemote);
        const live = b.local.replicate.from(streamingRemote, { live: true, retry: true });
        enforceChunkDeletionGeneration(setGuard, live, 0);
        const stopped = b.replicator
            .processSync(live, false, 0, 0, "pullOnly", false, false)
            .catch((error: unknown) => error);
        try {
            const witness = note("f:live-witness", "private/witness.md", chunkId("shared"));
            await storage.put(witness);
            await vi.waitFor(
                async () => {
                    await expect(b.local.get(witness._id)).resolves.toMatchObject({ children: witness.children });
                },
                { timeout: 5_000 }
            );
            await (b.local as PouchDB.Database).put(editB);
            const bChunk = await b.local.get(orphan(0));

            const collection: GCCollectorContext = {
                local: a.local,
                remote,
                member: a.member,
                remoteId,
                encrypted,
                pinCodec,
                stopLocalTransfers: async () => {},
                pauseP2P: async () => undefined,
                collectGCRetainedRefs: hooks.collectGCRetainedRefs,
            };
            const reads = wire.bulkGet;
            interrupt = true;
            await expect(runCouchDBGCCollection(collection, new AbortController().signal)).rejects.toThrow("Connection lost");
            expect(interruptedPage).toHaveLength(100);
            expect(interruptedPage).toContain(orphan(0));
            expect(wire.bulkGet).toBeGreaterThan(reads);
            const locked = await readCouchDBGCControl(remote);
            assert(locked?.state === "deleting");
            expect(locked).toMatchObject({ owner: a.member, targetGeneration: 1, pages: 2 });
            expect((await readLocalGCPosition(a.local))?.activeRun).toEqual({ remoteId, runId: locked.runId });
            await expect(a.owner.resetDatabase()).rejects.toThrow(
                "unfinished Coordinated GC run"
            );
            await expect(remote.get(orphan(100))).resolves.toMatchObject({ data: orphan(100) });

            await (a.local as PouchDB.Database).put(editA);
            await storage.put(chunk(orphan(1), "concurrently restored body"));
            await expect(runCouchDBGCCollection(collection, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
            expect(wire.conflicts).toBeGreaterThan(0);
            await expect(remote.get(orphan(1))).resolves.toMatchObject({ data: "concurrently restored body" });
            await expect(remote.get(orphan(100))).rejects.toMatchObject(missing);
            expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 1 });
            expect(await readLocalGCPosition(a.local)).toMatchObject({ lastAppliedGC: 0 });
            expect((await readLocalGCPosition(a.local))?.activeRun).toBeUndefined();

            await expect(stopped).resolves.toBeInstanceOf(GCCatchUpRequiredError);
            await expect(b.local.get(orphan(0))).resolves.toMatchObject({ _rev: bChunk._rev, data: orphan(0) });
            const deleted = await storage.get(orphan(0), { open_revs: "all" });
            expect(deleted).toEqual([{ ok: expect.objectContaining({ _deleted: true, gcGeneration: 1 }) }]);
            const tombstone = deleted[0];
            if (!("ok" in tombstone)) {
                throw new Error("The remote GC tombstone could not be read.");
            }
            const revision = tombstone.ok._rev;
            expect(await b.local.revsDiff({ [orphan(0)]: [revision] })).toEqual({
                [orphan(0)]: { missing: [revision] },
            });
            for (const id of [
                chunkId("shared"),
                chunkId("d-old"),
                chunkId("merge-base"),
                chunkId("branch-a"),
                chunkId("branch-b"),
                chunkId("history"),
            ]) {
                await expect(remote.get(id)).resolves.toMatchObject({ data: id });
            }

            expect(await a.catchUp()).toBe(true);
            expect(a.clearCaches).toHaveBeenCalledOnce();
            await expect(remote.get(orphan(100))).resolves.toMatchObject({ data: orphan(100) });
            await expect(a.local.get(orphan(3))).rejects.toMatchObject({ status: 404, reason: "deleted" });
            expect(await readLocalGCPosition(a.local)).toMatchObject({ lastAppliedGC: 1 });
            await a.push();

            expect(await b.catchUp()).toBe(true);
            expect(await readLocalGCPosition(b.local)).toMatchObject({ lastAppliedGC: 1 });
            await expect(remote.get(orphan(0))).resolves.toMatchObject({ data: orphan(0) });
            const previous = (await readLocalGCPosition(b.local))?.lastConfirmedPushSeq ?? 0;
            expect(await b.push()).toBeGreaterThan(0);
            expect(Number((await readLocalGCPosition(b.local))?.lastConfirmedPushSeq)).toBeGreaterThan(
                Number(previous)
            );

            expect(await c.catchUp()).toBe(true);
            expect(await readLocalGCPosition(c.local)).toMatchObject({ lastAppliedGC: 1 });
            await c.push();
            expect(await readLocalGCPosition(d.local)).toMatchObject({ lastAppliedGC: 0 });
            await expect(d.admitPush()).rejects.toBeInstanceOf(GCCatchUpRequiredError);
            expect(await d.catchUp()).toBe(true);
            expect(await readLocalGCPosition(d.local)).toMatchObject({ lastAppliedGC: 1 });
            for (const entry of [
                shared,
                { ...oldD, children: [chunkId("shared")] },
                { ...history, children: [chunkId("shared")] },
                witness,
                editA,
                editB,
            ]) {
                await expect(d.local.get(entry._id)).resolves.toMatchObject({
                    path: entry.path,
                    children: entry.children,
                });
                for (const id of entry.children) {
                    await expect(d.local.get(id)).resolves.toMatchObject({ data: id });
                }
            }
            expect((await d.local.get(conflict._id, { conflicts: true }))._conflicts).toHaveLength(1);
        } finally {
            live.cancel();
            await stopped;
            await live.catch(() => {});
        }

        expect((await http(dbUrl, "DELETE")).ok).toBe(true);
        expect((await http(new URL(`${dbUrl}?n=1`), "PUT")).ok).toBe(true);
        const recreated = openRemote();
        await (recreated as PouchDB.Database).put({ _id: MILESTONE_DOCID, created: originalMilestone + 1 });
        expect(await physicalDatabaseId(recreated)).toBe(originalPhysicalId);
        expect(await readCouchDBGCRemoteId(recreated)).not.toBe(remoteId);
        await expect(verifyCouchDBGCAcceptance({ ...owned, db: recreated }, settings, a.local, "A")).rejects.toThrow(
            "bound to another CouchDB remote"
        );
    },
    30_000
);
