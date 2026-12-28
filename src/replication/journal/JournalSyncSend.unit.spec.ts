import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import {
    DEFAULT_SETTINGS,
    type DocumentID,
    type EntryDoc,
    type EntryLeaf,
    type PlainEntry,
} from "@lib/common/types.ts";
import { type SimpleStore, pickBucketSyncSettings } from "@lib/common/utils.ts";
import { JournalSyncCore } from "./JournalSyncCore.ts";
import type { LiveSyncJournalReplicatorEnv } from "./LiveSyncJournalReplicatorEnv.ts";
import type { IJournalStorage } from "./objectstore/JournalStorageAdapter.ts";
import { CheckPointInfoDefault, type CheckPointInfo } from "./JournalSyncTypes.ts";
import { decodeJournalRecords } from "./journalRecords.ts";
import { wrappedInflate } from "@lib/pouchdb/compress.ts";
import { createServiceContext } from "@lib/services/base/ServiceBase.ts";
import * as pathIdentity from "@lib/pouchdb/pathIdentityCompatibility.ts";

PouchDB.plugin(MemoryAdapter);

type UploadAttempt = { key: string; data: Uint8Array; accepted: boolean };

function cloneCheckpoint(checkpoint: CheckPointInfo): CheckPointInfo {
    return {
        ...checkpoint,
        knownIDs: new Set(checkpoint.knownIDs),
        sentIDs: new Set(checkpoint.sentIDs),
        receivedFiles: new Set(checkpoint.receivedFiles),
        sentFiles: new Set(checkpoint.sentFiles),
    };
}

function metadata(id: string): PlainEntry {
    return {
        _id: id as DocumentID,
        type: "plain",
        path: `${id}.md` as PlainEntry["path"],
        children: [],
        ctime: 1,
        mtime: 2,
        size: 0,
        eden: {},
    };
}

function createCore(
    db: PouchDB.Database<EntryDoc>,
    store: SimpleStore<CheckPointInfo>,
    storage: IJournalStorage,
    settings = { ...DEFAULT_SETTINGS }
): JournalSyncCore {
    const env = {
        services: {
            context: createServiceContext(),
            database: { localDatabase: { localDatabase: db } },
            setting: { currentSettings: () => settings },
            replicator: {
                dispatchState: vi.fn(),
                replicationStatics: {
                    value: {
                        sent: 0,
                        arrived: 0,
                        maxPullSeq: 0,
                        maxPushSeq: 0,
                        lastSyncPullSeq: 0,
                        lastSyncPushSeq: 0,
                        syncStatus: "NOT_CONNECTED" as const,
                    },
                },
            },
        },
    } as unknown as LiveSyncJournalReplicatorEnv;
    const core = new JournalSyncCore(pickBucketSyncSettings(settings), store, env, storage);
    core.processReplication = async () => true;
    return core;
}

function createFixture(initialCheckpoint: Partial<CheckPointInfo> = {}) {
    const dbName = `journal_send_${++fixtureCount}`;
    const db = new PouchDB<EntryDoc>(dbName, { adapter: "memory" });
    const checkpoint = cloneCheckpoint({
        ...CheckPointInfoDefault,
        knownIDs: new Set(),
        sentIDs: new Set(),
        receivedFiles: new Set(),
        sentFiles: new Set(),
        ...initialCheckpoint,
    });
    let persistedCheckpoint = checkpoint;
    let checkpointWritesToFail = 0;
    const checkpointWrites: CheckPointInfo[] = [];
    const store = {
        get: vi.fn(async () => cloneCheckpoint(persistedCheckpoint)),
        set: vi.fn(async (_key: string, value: CheckPointInfo) => {
            if (checkpointWritesToFail > 0) {
                checkpointWritesToFail--;
                throw new Error("checkpoint write failed");
            }
            persistedCheckpoint = cloneCheckpoint(value);
            checkpointWrites.push(cloneCheckpoint(value));
        }),
        keys: vi.fn(async () => []),
        delete: vi.fn(async () => {}),
    } as unknown as SimpleStore<CheckPointInfo>;
    const virtualStorage = new Map<string, Uint8Array>();
    const uploadAttempts: UploadAttempt[] = [];
    const failedUploadAttempts = new Set<number>();
    const storage = {
        applyNewConfig: vi.fn(),
        upload: vi.fn(async (key: string, data: Uint8Array) => {
            const attempt = uploadAttempts.length + 1;
            const accepted = !failedUploadAttempts.has(attempt);
            uploadAttempts.push({ key, data, accepted });
            if (accepted) virtualStorage.set(key, data);
            return accepted;
        }),
        download: vi.fn(async () => false),
        downloadWithResult: vi.fn(async () => ({ status: "not-found" as const })),
        listFiles: vi.fn(async () => []),
        deleteFile: vi.fn(async () => {}),
    } as unknown as IJournalStorage;

    return {
        db,
        store,
        storage,
        virtualStorage,
        uploadAttempts,
        failedUploadAttempts,
        checkpointWrites,
        createCore: () => createCore(db, store, storage),
        get checkpoint() {
            return cloneCheckpoint(persistedCheckpoint);
        },
        failNextCheckpointWrites(count = 1) {
            checkpointWritesToFail += count;
        },
        setCheckpoint(value: Partial<CheckPointInfo>) {
            persistedCheckpoint = cloneCheckpoint({ ...persistedCheckpoint, ...value });
        },
    };
}

let fixtureCount = 0;
let installDateClock = false;
let dateClock = 0;

async function readUploadedDocuments(attempt: UploadAttempt): Promise<EntryDoc[]> {
    const inflated = await wrappedInflate(attempt.data as Uint8Array<ArrayBuffer>, {});
    const decoded = decodeJournalRecords(inflated);
    if (decoded.ok === false) throw new Error(`Could not decode test Journal (${decoded.stage})`);
    return decoded.docs as EntryDoc[];
}

describe("JournalSyncCore send checkpoint recovery", () => {
    const fixtures: ReturnType<typeof createFixture>[] = [];

    beforeEach(() => {
        fixtureCount = 0;
        dateClock = 0;
        installDateClock = false;
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        installDateClock = false;
        await Promise.all(fixtures.splice(0).map(async (fixture) => fixture.db.destroy()));
    });

    function fixture(initialCheckpoint: Partial<CheckPointInfo> = {}) {
        if (!installDateClock) {
            vi.spyOn(Date, "now").mockImplementation(() => 1_700_000_000_000 + dateClock++);
            installDateClock = true;
        }
        const created = createFixture(initialCheckpoint);
        fixtures.push(created);
        return created;
    }

    it("resumes a 300-row send after the second Journal fails, from the last complete read batch", async () => {
        const f = fixture();
        const docs = Array.from({ length: 300 }, (_, index) => metadata(`row-${index + 1}`));
        await f.db.bulkDocs(docs);
        f.failedUploadAttempts.add(2);

        const interrupted = f.createCore();
        await expect(interrupted.sendLocalJournal()).resolves.toBe(false);
        expect(interrupted.env.services.replicator.dispatchState).not.toHaveBeenCalled();
        expect(f.checkpoint.lastLocalSeq).toBe(200);
        expect(f.checkpoint.sentIDs.size).toBe(251);
        expect((await readUploadedDocuments(f.uploadAttempts[0])).map((doc) => doc._id)).toHaveLength(251);

        f.failedUploadAttempts.clear();
        const restart = f.createCore();
        const firstRetry = f.uploadAttempts.length;
        await expect(restart.sendLocalJournal()).resolves.toBe(true);
        expect(restart.env.services.replicator.dispatchState).toHaveBeenCalledWith("push-confirmed", { seq: 300 });

        const retried = await Promise.all(f.uploadAttempts.slice(firstRetry).map(readUploadedDocuments));
        expect(retried.flat().map((doc) => doc._id)).toEqual(docs.slice(251).map((doc) => doc._id));
        expect(f.checkpoint.lastLocalSeq).toBe(300);
        expect(f.checkpoint.sentIDs.size).toBe(300);
    });

    it("recovers only the 49 unsent rows behind a legacy checkpoint on explicit rescan", async () => {
        const f = fixture();
        const docs = Array.from({ length: 300 }, (_, index) => metadata(`legacy-${index + 1}`));
        const writes = await f.db.bulkDocs(docs);
        const sentIDs = new Set(docs.slice(0, 251).map((doc, index) => `${doc._id}-${writes[index].rev}`));
        f.setCheckpoint({ lastLocalSeq: 300, sentIDs });

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        expect(f.uploadAttempts).toHaveLength(0);
        await expect(f.createCore().rescanJournal("send")).resolves.toBe(true);
        expect(f.uploadAttempts).toHaveLength(1);
        const recovered = await readUploadedDocuments(f.uploadAttempts[0]);
        expect(recovered.map((doc) => doc._id)).toEqual(docs.slice(251).map((doc) => doc._id));
        expect(f.checkpoint.sentIDs.size).toBe(300);
        expect(f.checkpoint.lastLocalSeq).toBe(300);

        await expect(f.createCore().rescanJournal("send")).resolves.toBe(true);
        expect(f.uploadAttempts).toHaveLength(1);
        expect(f.checkpoint.lastLocalSeq).toBe(300);
    });

    it("does not start sending when the rescan position cannot be saved", async () => {
        const f = fixture({ lastLocalSeq: 1 });
        await f.db.put(metadata("missed"));
        const core = f.createCore();
        vi.spyOn(core, "receiveRemoteJournal").mockResolvedValue(true);
        f.failNextCheckpointWrites();

        await expect(core.rescanJournal("send")).rejects.toThrow("checkpoint write failed");
        expect(f.uploadAttempts).toHaveLength(0);
        expect(f.checkpoint.lastLocalSeq).toBe(1);
    });

    it("does not advance past the prior changes batch when a byte-limit split fails mid-batch", async () => {
        const f = fixture();
        const largeData = "x".repeat(5 * 1024 * 1024 + 8);
        const docs: EntryLeaf[] = [
            { _id: "h:large-a" as DocumentID, type: "leaf", data: largeData } satisfies EntryLeaf,
            { _id: "h:large-b" as DocumentID, type: "leaf", data: largeData } satisfies EntryLeaf,
            { _id: "h:small" as DocumentID, type: "leaf", data: "small" } satisfies EntryLeaf,
        ];
        await f.db.bulkDocs(docs);
        f.failedUploadAttempts.add(2);

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(false);
        expect(f.checkpoint.lastLocalSeq).toBe(0);
        expect(f.checkpoint.sentIDs).toEqual(new Set(["h:large-a", "h:large-b"]));

        f.failedUploadAttempts.clear();
        const firstRetry = f.uploadAttempts.length;
        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        expect((await Promise.all(f.uploadAttempts.slice(firstRetry).map(readUploadedDocuments))).flat()).toMatchObject(
            [{ _id: "h:small" }]
        );
        expect(f.checkpoint.lastLocalSeq).toBe(3);
    });

    it("can checkpoint a byte-limit split on the last row of a changes batch", async () => {
        const f = fixture();
        await f.db.bulkDocs(Array.from({ length: 99 }, (_, index) => metadata(`small-${index + 1}`)));
        await f.db.put({ _id: "h:large-final" as DocumentID, type: "leaf", data: "x".repeat(11 * 1024 * 1024) });
        await f.db.put(metadata("after-first-batch"));
        f.failedUploadAttempts.add(2);

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(false);
        expect(f.checkpoint.lastLocalSeq).toBe(100);
        expect(f.checkpoint.sentIDs.size).toBe(100);
    });

    it("selects unknown conflict leaves and tombstones while omitting known revisions and chunks", async () => {
        const f = fixture({
            knownIDs: new Set(["note-2-known", "h:known"]),
            sentIDs: new Set(["note-2-sent"]),
        });
        const makeMetadata = (rev: string, deleted = false): EntryDoc =>
            ({
                _id: "note" as DocumentID,
                _rev: rev,
                _revisions: { start: 2, ids: [rev.slice(2), "root"] },
                type: "plain",
                path: "note.md",
                children: [],
                ctime: 1,
                mtime: 2,
                size: 0,
                eden: {},
                ...(deleted ? { _deleted: true } : {}),
            }) as unknown as EntryDoc;
        const rows: EntryDoc[] = [
            makeMetadata("2-known"),
            makeMetadata("2-sent"),
            makeMetadata("2-new"),
            makeMetadata("2-deleted", true),
            { _id: "h:known" as DocumentID, _rev: "1-chunk", type: "leaf", data: "known" } as EntryLeaf,
            { _id: "h:new" as DocumentID, _rev: "1-chunk", type: "leaf", data: "new" } as EntryLeaf,
        ];
        const selectedChanges = {
            results: [
                {
                    id: "note",
                    seq: 1,
                    changes: rows.slice(0, 4).map((row) => ({ rev: row._rev! })),
                },
                ...rows.slice(4).map((row, index) => ({
                    id: row._id,
                    seq: index + 2,
                    changes: [{ rev: row._rev! }],
                })),
            ],
            last_seq: 3,
            pending: 0,
        };
        vi.spyOn(f.db, "changes")
            .mockResolvedValueOnce(selectedChanges as never)
            .mockResolvedValue({ results: [], last_seq: 3, pending: 0 } as never);
        vi.spyOn(f.db, "bulkGet").mockImplementation(
            async ({ docs: requested }) =>
                ({
                    results: requested.map(({ id, rev }) => ({
                        id,
                        docs: [{ ok: rows.find((row) => row._id === id && row._rev === rev)! }],
                    })),
                }) as never
        );
        vi.spyOn(f.db, "info").mockResolvedValue({
            db_name: "send-selection",
            doc_count: 2,
            update_seq: 3,
        } as PouchDB.Core.DatabaseInfo);

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        const sentRows = (await Promise.all(f.uploadAttempts.map(readUploadedDocuments))).flat();
        expect(sentRows.map((row) => [row._id, row._id.startsWith("h:") ? "" : row._rev])).toEqual([
            ["note", "2-new"],
            ["note", "2-deleted"],
            ["h:new", ""],
        ]);
        expect(sentRows[1]).toMatchObject({ _deleted: true });
    });

    it.each([
        ["missing", []],
        ["individual error", [{ id: "row-1", docs: [{ error: { error: "not_found", status: 404 } }] }]],
    ] as const)("stops without advancing when bulkGet returns a %s revision", async (_case, results) => {
        const f = fixture();
        await f.db.put(metadata("row-1"));
        vi.spyOn(f.db, "bulkGet").mockResolvedValue({ results } as never);

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(false);
        expect(f.uploadAttempts).toHaveLength(0);
        expect(f.checkpoint.lastLocalSeq).toBe(0);
        expect(f.checkpoint.sentIDs).toEqual(new Set());
    });

    it("persists the last checked sequence when every row is already known", async () => {
        const docs = Array.from({ length: 250 }, (_, index) => metadata(`known-${index + 1}`));
        const f = fixture();
        const writes = await f.db.bulkDocs(docs);
        const knownIDs = new Set(docs.map((doc, index) => `${doc._id}-${writes[index].rev}`));
        f.setCheckpoint({ knownIDs });

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);

        expect(f.uploadAttempts).toHaveLength(0);
        expect(f.checkpoint.lastLocalSeq).toBe(250);
    });

    it("does not checkpoint an edit added after the final changes read", async () => {
        const f = fixture();
        const first = await f.db.put(metadata("already-known"));
        f.setCheckpoint({ knownIDs: new Set([`already-known-${first.rev}`]) });
        const originalInfo = f.db.info.bind(f.db);
        let infoCalls = 0;
        vi.spyOn(f.db, "info").mockImplementation(async () => {
            const info = await originalInfo();
            infoCalls++;
            if (infoCalls === 2) await f.db.put(metadata("arrived-after-read"));
            return info;
        });

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        expect(f.uploadAttempts).toHaveLength(0);
        expect(f.checkpoint.lastLocalSeq).toBe(1);

        const retryStart = f.uploadAttempts.length;
        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        const retried = (await Promise.all(f.uploadAttempts.slice(retryStart).map(readUploadedDocuments))).flat();
        expect(retried.map((doc) => doc._id)).toEqual(["arrived-after-read"]);
        expect(f.checkpoint.lastLocalSeq).toBe(2);
    });

    it("keeps the checkpoint unchanged when an upload succeeds but its history write fails", async () => {
        const f = fixture();
        await f.db.put(metadata("row-1"));
        f.failNextCheckpointWrites();

        await expect(f.createCore().sendLocalJournal()).resolves.toBe(false);
        expect(f.uploadAttempts).toHaveLength(1);
        expect(f.uploadAttempts[0].accepted).toBe(true);
        expect(f.checkpoint.lastLocalSeq).toBe(0);
        expect(f.checkpoint.sentIDs).toEqual(new Set());

        const firstRetry = f.uploadAttempts.length;
        await expect(f.createCore().sendLocalJournal()).resolves.toBe(true);
        expect(f.uploadAttempts).toHaveLength(firstRetry + 1);
        expect(f.checkpoint.lastLocalSeq).toBe(1);
    });

    it("honours Stop while the asynchronous path-identity check is pending", async () => {
        const f = fixture();
        let signalStarted!: () => void;
        let releaseIdentity!: () => void;
        const started = new Promise<void>((resolve) => (signalStarted = resolve));
        const gate = new Promise<void>((resolve) => (releaseIdentity = resolve));
        vi.spyOn(pathIdentity, "assertDatabasePathIdentity").mockImplementation(async () => {
            signalStarted();
            await gate;
        });

        const sending = f.createCore();
        const task = sending.sendLocalJournal();
        await started;
        sending.requestStop();
        releaseIdentity();

        await expect(task).resolves.toBe(false);
        expect(f.uploadAttempts).toHaveLength(0);
        expect(f.checkpoint.lastLocalSeq).toBe(0);
    });

    it("does not share a different Journal client's in-flight send result", async () => {
        const first = fixture();
        const second = fixture();
        await first.db.put(metadata("first-row"));
        await second.db.put(metadata("second-row"));
        const originalInfo = first.db.info.bind(first.db);
        let signalStarted!: () => void;
        let releaseInfo!: () => void;
        const started = new Promise<void>((resolve) => (signalStarted = resolve));
        const gate = new Promise<void>((resolve) => (releaseInfo = resolve));
        vi.spyOn(first.db, "info").mockImplementation(async () => {
            signalStarted();
            await gate;
            return await originalInfo();
        });
        const firstCore = first.createCore();

        const firstSend = firstCore.sendLocalJournal();
        await started;
        const secondSend = second.createCore().sendLocalJournal();
        releaseInfo();
        await expect(firstSend).resolves.toBe(true);
        await expect(secondSend).resolves.toBe(true);
        expect(first.uploadAttempts).toHaveLength(1);
        expect(second.uploadAttempts).toHaveLength(1);
    });
});
