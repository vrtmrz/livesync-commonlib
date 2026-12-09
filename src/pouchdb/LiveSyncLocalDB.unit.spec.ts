import { promiseWithResolvers } from "octagonal-wheels/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import replication from "pouchdb-replication";
import { DEFAULT_SETTINGS, type DocumentID, type EntryDoc } from "@lib/common/types";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { LOG_LEVEL_VERBOSE } from "@lib/common/logger";
import { LiveSyncLocalDB } from "./LiveSyncLocalDB";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import { DatabaseResetVetoError } from "@lib/common/LSError.ts";
import { assertLocalGCResetAllowed, LOCAL_GC_POSITION_ID } from "@lib/replication/GC/localGenerationState.ts";

const allowReset = async () => true;
async function allowResetWithoutOwnedRun({ database }: { database: PouchDB.Database }) {
    await assertLocalGCResetAllowed(database);
    return true;
}

const missingCheckpoint = () => Promise.reject({ status: 404, name: "not_found" });

const managerLifecycle = vi.hoisted(() => ({
    initialise: vi.fn(async () => undefined),
    teardown: vi.fn(async () => undefined),
}));

vi.mock("@lib/managers/LiveSyncManagers.ts", () => ({
    LiveSyncManagers: class {
        changeManager = { restartWatch: vi.fn() };
        chunkManager = { emitEvent: vi.fn() };
        initialise = managerLifecycle.initialise;
        teardownManagers = managerLifecycle.teardown;
        clearCaches = vi.fn();
        prepareHashFunction = vi.fn(async () => undefined);
    },
}));

PouchDB.plugin(MemoryAdapter);
PouchDB.plugin(replication);

let databaseSequence = 0;

function chunk(id: string, data = id): EntryDoc {
    return {
        _id: id as DocumentID,
        type: "leaf",
        data,
    };
}

function revision(id: string, rev: string, history: string[], children: string[]): EntryDoc {
    return {
        _id: id as DocumentID,
        _rev: rev,
        _revisions: {
            start: Number(rev.split("-")[0]),
            ids: history,
        },
        type: "plain",
        path: id,
        children,
        ctime: 1,
        mtime: 1,
        size: children.length,
        eden: {},
    } as unknown as EntryDoc;
}

function subjectFor(database: PouchDB.Database<EntryDoc>): LiveSyncLocalDB {
    const subject = Object.create(LiveSyncLocalDB.prototype) as LiveSyncLocalDB;
    Object.assign(subject, { localDatabase: database });
    return subject;
}

it("passes a raw document and options directly to the adapter for putRawUnguarded", async () => {
    const result = { ok: true, id: "raw", rev: "1-test" };
    const put = vi.fn().mockResolvedValue(result);
    const subject = subjectFor({ put } as unknown as PouchDB.Database<EntryDoc>);
    const withWrite = vi.spyOn(subject, "withDatabaseWrite");
    const document = { _id: "raw", payload: "test" };
    const options: PouchDB.Core.PutOptions = { force: true };

    await expect(subject.putRawUnguarded(document, options)).resolves.toBe(result);
    expect(put).toHaveBeenCalledWith(document, options);
    expect(withWrite).not.toHaveBeenCalled();
});

it.each(["h:chunk", "_local/sync-parameters"])("takes a shared write turn for putRaw with %s", async (id) => {
    const database = new PouchDB<EntryDoc>(`raw-write-${++databaseSequence}`, { adapter: "memory" });
    const subject = subjectFor(database);
    const withWrite = vi.spyOn(subject, "withDatabaseWrite");
    const document = chunk(id, "test");

    try {
        await expect(subject.putRaw(document)).resolves.toMatchObject({ ok: true, id });
        expect(withWrite).toHaveBeenCalledTimes(1);
        await expect(database.get(id)).resolves.toMatchObject(document);
    } finally {
        await database.destroy();
    }
});

describe("LiveSyncLocalDB.allChunks", () => {
    let database: PouchDB.Database<EntryDoc>;
    let subject: LiveSyncLocalDB;

    beforeEach(() => {
        databaseSequence++;
        database = new PouchDB(`all-chunks-${databaseSequence}`, { adapter: "memory" });
        subject = subjectFor(database);
    });

    afterEach(async () => {
        await database.destroy();
    });

    it("marks a chunk which is referenced only by an obsolete linear revision as collectible", async () => {
        await database.bulkDocs([chunk("h:old"), chunk("h:current")]);
        const firstRevision = revision("note.md", "1-base", ["base"], ["h:old"]);
        delete firstRevision._rev;
        delete firstRevision._revisions;
        await database.put(firstRevision);
        await database.put({
            ...(await database.get("note.md")),
            children: ["h:current"],
        });

        const { used, existing } = await subject.allChunks();

        expect([...existing.keys()]).toEqual(expect.arrayContaining(["h:old", "h:current"]));
        expect(used).toEqual(new Set(["h:current"]));
    });

    it("keeps a shared chunk while another live document still references it", async () => {
        await database.bulkDocs([chunk("h:shared"), chunk("h:replacement")]);
        const firstRevision = revision("first.md", "1-first", ["first"], ["h:shared"]);
        delete firstRevision._rev;
        delete firstRevision._revisions;
        await database.put(firstRevision);
        await database.put({
            ...(await database.get("first.md")),
            children: ["h:replacement"],
        });
        await database.put(revision("second.md", "1-second", ["second"], ["h:shared"]), {
            new_edits: false,
        } as PouchDB.Core.PutOptions);

        const { used } = await subject.allChunks();

        expect(used).toEqual(new Set(["h:replacement", "h:shared"]));
    });

    it("keeps every live conflict leaf and their nearest available shared ancestor", async () => {
        await database.bulkDocs([
            chunk("h:base"),
            chunk("h:left"),
            chunk("h:middle"),
            chunk("h:right"),
            chunk("h:unreachable"),
        ]);
        await database.bulkDocs(
            [
                revision("conflicted.md", "1-base", ["base"], ["h:base"]),
                revision("conflicted.md", "2-left", ["left", "base"], ["h:left"]),
                revision("conflicted.md", "2-middle", ["middle", "base"], ["h:middle"]),
                revision("conflicted.md", "2-right", ["right", "base"], ["h:right"]),
            ],
            { new_edits: false }
        );

        const conflicted = await database.get("conflicted.md", { conflicts: true });
        expect(conflicted._conflicts).toHaveLength(2);

        const { used } = await subject.allChunks();

        expect(used).toEqual(new Set(["h:base", "h:left", "h:middle", "h:right"]));
        expect(used.has("h:unreachable")).toBe(false);
    });

    it("releases the losing branch and shared ancestor after the conflict is resolved", async () => {
        await database.bulkDocs([chunk("h:base"), chunk("h:left"), chunk("h:right")]);
        await database.bulkDocs(
            [
                revision("resolved.md", "1-base", ["base"], ["h:base"]),
                revision("resolved.md", "2-left", ["left", "base"], ["h:left"]),
                revision("resolved.md", "2-right", ["right", "base"], ["h:right"]),
            ],
            { new_edits: false }
        );
        const conflicted = await database.get("resolved.md", { conflicts: true });
        const losingRevision = conflicted._conflicts?.[0];
        expect(losingRevision).toBeDefined();
        await database.remove("resolved.md", losingRevision!);

        const resolved = await database.get("resolved.md", { conflicts: true });
        expect(resolved._conflicts).toBeUndefined();

        const { used } = await subject.allChunks();

        expect(used).toEqual(new Set(resolved.children));
        expect(used.has("h:base")).toBe(false);
    });

    it("replicates collection safely and later replicates a recreated chunk", async () => {
        const target = new PouchDB<EntryDoc>(`all-chunks-target-${databaseSequence}`, { adapter: "memory" });
        try {
            await database.bulkDocs([chunk("h:obsolete"), chunk("h:current"), chunk("h:shared")]);
            const firstRevision = revision("first.md", "1-first", ["first"], ["h:obsolete"]);
            delete firstRevision._rev;
            delete firstRevision._revisions;
            await database.put(firstRevision);
            await database.put({
                ...(await database.get("first.md")),
                children: ["h:current"],
            });
            const secondRevision = revision("second.md", "1-second", ["second"], ["h:shared"]);
            delete secondRevision._rev;
            delete secondRevision._revisions;
            await database.put(secondRevision);

            const { used, existing } = await subject.allChunks();
            const unused = [...existing.entries()].filter(([id]) => !used.has(id));
            expect(unused.map(([id]) => id)).toEqual(["h:obsolete"]);
            await database.bulkDocs(
                unused.map(([id, entry]) => ({
                    _id: id as DocumentID,
                    _rev: entry._rev,
                    _deleted: true,
                }))
            );

            await database.replicate.to(target);

            await expect(target.get("h:obsolete")).rejects.toMatchObject({ status: 404 });
            await expect(target.get("h:current")).resolves.toMatchObject({ type: "leaf" });
            await expect(target.get("h:shared")).resolves.toMatchObject({ type: "leaf" });
            await expect(target.get("second.md")).resolves.toMatchObject({ children: ["h:shared"] });

            await database.put(chunk("h:obsolete"));
            await database.replicate.to(target);

            await expect(target.get("h:obsolete")).resolves.toMatchObject({
                _id: "h:obsolete",
                type: "leaf",
            });
        } finally {
            await target.destroy();
        }
    });
});

describe("LiveSyncLocalDB reset lifecycle", () => {
    it("refuses destruction while the selected physical database owns a GC run", async () => {
        const get = vi.fn(async () => ({
            remoteId: "current",
            deviceId: "device",
            databaseId: "local",
            lastAppliedGC: 0,
            activeRun: { remoteId: "previous", runId: "run" },
        }));
        const destroy = vi.fn();
        const subject = subjectFor({ get, destroy } as never);
        subject.isReady = true;
        Object.assign(subject, {
            env: { services: { databaseEvents: { onBeforeResetDatabase: allowResetWithoutOwnedRun } } },
        });

        await expect(subject.resetDatabase()).rejects.toThrow("owns an unfinished Coordinated GC run");
        expect(get).toHaveBeenCalledExactlyOnceWith(LOCAL_GC_POSITION_ID);
        expect(destroy).not.toHaveBeenCalled();
        expect(subject.isReady).toBe(true);
    });

    it("turns a false pre-reset decision into a typed veto before stopping replication", async () => {
        const destroy = vi.fn();
        const onCloseActiveReplication = vi.fn(async () => true);
        const onBeforeResetDatabase = vi.fn(async () => false);
        const subject = subjectFor({ destroy } as never);
        Object.assign(subject, {
            isReady: true,
            env: { services: {
                databaseEvents: { onBeforeResetDatabase },
                replicator: { onCloseActiveReplication },
            } },
        });
        await expect(subject.resetDatabase()).rejects.toBeInstanceOf(DatabaseResetVetoError);
        expect(onBeforeResetDatabase).toHaveBeenCalledWith({ database: subject.localDatabase, owner: subject });
        expect(onCloseActiveReplication).not.toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();
        expect(subject.isReady).toBe(true);
    });

    it("restores the Replicator after a concurrent run reservation vetoes reset", async () => {
        const database = new PouchDB<EntryDoc>("reset-run-guard", { adapter: "memory" });
        await database.info();
        const subject = subjectFor(database);
        const reads = vi.spyOn(database, "get");
        const teardownManagers = vi.fn(async () => {});
        let startReservation!: () => void;
        const reservationStarted = new Promise<void>((resolve) => { startReservation = resolve; });
        let finishReservation!: () => void;
        const finish = new Promise<void>((resolve) => { finishReservation = resolve; });
        let reserved!: Promise<void>;
        let published = true;
        const onCloseActiveReplication = vi.fn(async () => {
            published = false;
            reserved = withExclusivePhysicalDatabaseWrite(database, async () => {
                startReservation();
                await finish;
                await (database as PouchDB.Database).put({
                    _id: LOCAL_GC_POSITION_ID,
                    remoteId: "remote",
                    deviceId: "device",
                    databaseId: "local",
                    lastAppliedGC: 0,
                    activeRun: { remoteId: "remote", runId: "run" },
                });
            });
            await reservationStarted;
            return true;
        });
        const onResetDatabase = vi.fn(async () => true);
        // The new publication must be able to acquire the physical lock.
        const onDatabaseHasReady = vi.fn(() => withExclusivePhysicalDatabaseWrite(database, async () => {
            expect(subject.isReady).toBe(true);
            published = true;
            return true;
        }));
        Object.assign(subject, {
            isReady: true,
            _log: vi.fn(),
            _managers: { teardownManagers },
            env: { services: {
                databaseEvents: { onBeforeResetDatabase: allowResetWithoutOwnedRun, onResetDatabase, onDatabaseHasReady },
                replicator: { onCloseActiveReplication },
            } },
        });
        try {
            const resetting = subject.resetDatabase();
            const refused = expect(resetting).rejects.toThrow("owns an unfinished Coordinated GC run");
            await reservationStarted;
            await onCloseActiveReplication.mock.results[0].value;
            expect(published).toBe(false);
            expect(onDatabaseHasReady).not.toHaveBeenCalled();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(reads.mock.calls.filter(([id]) => id === LOCAL_GC_POSITION_ID)).toHaveLength(1);
            expect(onResetDatabase).not.toHaveBeenCalled();
            expect(teardownManagers).not.toHaveBeenCalled();
            finishReservation();
            await reserved;
            await refused;
            expect(published).toBe(true);
            expect(onDatabaseHasReady).toHaveBeenCalledOnce();
            expect(onResetDatabase).not.toHaveBeenCalled();
            expect(teardownManagers).not.toHaveBeenCalled();
            expect(subject.isReady).toBe(true);
            const checkpoint = await database.get(LOCAL_GC_POSITION_ID);
            expect(checkpoint).toHaveProperty("activeRun.runId", "run");
            await database.remove(checkpoint);
            onCloseActiveReplication.mockResolvedValueOnce(true);
            onResetDatabase.mockResolvedValueOnce(false);
            await expect(subject.resetDatabase()).resolves.toBe(false);
            expect(onCloseActiveReplication).toHaveBeenCalledTimes(2);
        } finally {
            finishReservation();
            await database.destroy();
        }
    });

    it("preserves the database and reports it unready when Replicator republication fails after a reset veto", async () => {
        const database = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
        const subject = subjectFor(database);
        const veto = new DatabaseResetVetoError("The reset was refused.");
        const onBeforeResetDatabase = vi.fn<() => Promise<boolean>>()
            .mockResolvedValueOnce(true)
            .mockRejectedValueOnce(veto);
        const onCloseActiveReplication = vi.fn(async () => true);
        const onDatabaseHasReady = vi.fn(async () => false);
        const onResetDatabase = vi.fn();
        const log = vi.fn();
        Object.assign(subject, {
            isReady: true,
            _log: log,
            env: { services: {
                databaseEvents: { onBeforeResetDatabase, onDatabaseHasReady, onResetDatabase },
                replicator: { onCloseActiveReplication },
            } },
        });
        try {
            const id = "h:retained" as DocumentID;
            await database.put({ _id: id, type: "leaf", data: "retained" });
            await expect(subject.resetDatabase()).rejects.toBe(veto);

            expect(onBeforeResetDatabase).toHaveBeenCalledTimes(2);
            expect(onCloseActiveReplication).toHaveBeenCalledOnce();
            expect(onDatabaseHasReady).toHaveBeenCalledOnce();
            expect(onResetDatabase).not.toHaveBeenCalled();
            expect(subject.isReady).toBe(false);
            expect(subject.localDatabase).toBe(database);
            expect(log).toHaveBeenCalledWith(expect.stringContaining("restore replication"), expect.any(Number));
            await expect(database.get(id)).resolves.toMatchObject({ data: "retained" });
        } finally {
            await database.destroy();
        }
    });

    it("does not restore readiness when a veto-shaped error is thrown during teardown", async () => {
        const database = new PouchDB<EntryDoc>("reset-teardown-veto", { adapter: "memory" });
        const subject = subjectFor(database);
        const failure = new DatabaseResetVetoError("Teardown was interrupted.");
        const onDatabaseHasReady = vi.fn(async () => true);
        const teardownManagers = vi.fn(async () => { throw failure; });
        Object.assign(subject, {
            isReady: true,
            _log: vi.fn(),
            _managers: { teardownManagers },
            env: { services: {
                databaseEvents: {
                    onBeforeResetDatabase: async () => true,
                    onResetDatabase: async () => true,
                    onDatabaseHasReady,
                },
                replicator: { onCloseActiveReplication: async () => true },
            } },
        });
        try {
            await expect(subject.resetDatabase()).rejects.toBe(failure);
            expect(teardownManagers).toHaveBeenCalledOnce();
            expect(onDatabaseHasReady).not.toHaveBeenCalled();
            expect(subject.isReady).toBe(false);
        } finally {
            await database.destroy();
        }
    });

    it("retires database consumers before tearing down managers", async () => {
        const order: string[] = [];
        const subject = Object.create(LiveSyncLocalDB.prototype) as LiveSyncLocalDB;
        Object.assign(subject, {
            isReady: true,
            _managers: {
                teardownManagers: vi.fn(async () => {
                    order.push("managers");
                }),
            },
            env: {
                services: {
                    replicator: {
                        onCloseActiveReplication: vi.fn(async () => {
                            order.push("replication");
                        }),
                        getActiveReplicator: vi.fn(() => {
                            order.push("replication");
                            return { closeReplication: vi.fn() };
                        }),
                    },
                    databaseEvents: {
                        onBeforeResetDatabase: allowReset,
                        onResetDatabase: vi.fn(async () => {
                            order.push("reset");
                            return true;
                        }),
                    },
                },
            },
            localDatabase: {
                id: async () => "reset-db",
                get: vi.fn(missingCheckpoint),
                destroy: vi.fn(async () => {
                    order.push("destroy");
                }),
            },
            initializeDatabase: vi.fn(async () => {
                order.push("initialise");
                return true;
            }),
            _log: vi.fn(),
        });

        await expect(subject.resetDatabase()).resolves.toBe(true);

        expect(order).toEqual(["replication", "reset", "managers", "destroy", "initialise"]);
    });

    it("uses the Replicator owner boundary and waits for retirement before dependent teardown", async () => {
        const order: string[] = [];
        let releaseRetirement!: () => void;
        const retirement = new Promise<void>((resolve) => {
            releaseRetirement = resolve;
        });
        const onCloseActiveReplication = vi.fn(async () => {
            order.push("retirement-started");
            await retirement;
            order.push("retirement-finished");
            return true;
        });
        const getActiveReplicator = vi.fn(() => undefined);
        const teardownManagers = vi.fn(async () => {
            order.push("managers");
        });
        const destroy = vi.fn(async () => {
            order.push("destroy");
        });
        const subject = Object.create(LiveSyncLocalDB.prototype) as LiveSyncLocalDB;
        Object.assign(subject, {
            isReady: true,
            _managers: { teardownManagers },
            env: {
                services: {
                    replicator: { onCloseActiveReplication, getActiveReplicator },
                    databaseEvents: {
                        onBeforeResetDatabase: allowReset,
                        onResetDatabase: vi.fn(async () => {
                            order.push("reset");
                            return true;
                        }),
                    },
                },
            },
            localDatabase: { destroy, id: async () => "reset-db", get: vi.fn(missingCheckpoint) },
            initializeDatabase: vi.fn(async () => {
                order.push("initialise");
                return true;
            }),
            _log: vi.fn(),
        });

        const reset = subject.resetDatabase();
        await vi.waitFor(() => expect(onCloseActiveReplication).toHaveBeenCalledOnce());
        expect(getActiveReplicator).not.toHaveBeenCalled();
        expect(teardownManagers).not.toHaveBeenCalled();
        expect(destroy).not.toHaveBeenCalled();
        expect(order).toEqual(["retirement-started"]);

        releaseRetirement();
        await expect(reset).resolves.toBe(true);

        expect(order).toEqual([
            "retirement-started",
            "retirement-finished",
            "reset",
            "managers",
            "destroy",
            "initialise",
        ]);
    });

    it("clears physical readiness when a reset hook rejects the transition", async () => {
        const destroy = vi.fn(async () => undefined);
        const onCloseActiveReplication = vi.fn(async () => true);
        const subject = Object.create(LiveSyncLocalDB.prototype) as LiveSyncLocalDB;
        Object.assign(subject, {
            isReady: true,
            _managers: {
                teardownManagers: vi.fn(async () => undefined),
            },
            env: {
                services: {
                    replicator: {
                        onCloseActiveReplication,
                        getActiveReplicator: vi.fn(() => undefined),
                    },
                    databaseEvents: {
                        onBeforeResetDatabase: allowReset,
                        onResetDatabase: vi.fn(async () => false),
                    },
                },
            },
            localDatabase: {
                id: async () => "reset-db",
                get: vi.fn(missingCheckpoint),
                destroy,
            },
            _log: vi.fn(),
        });

        await expect(subject.resetDatabase()).resolves.toBe(false);

        expect(subject.isReady).toBe(false);
        expect(destroy).not.toHaveBeenCalled();
        await expect(subject.resetDatabase()).resolves.toBe(false);
        expect(onCloseActiveReplication).toHaveBeenCalledTimes(2);
    });

    it("reports failure when the destroyed database cannot be reinitialised", async () => {
        const initialise = vi.fn(async () => false);
        const destroy = vi.fn(async () => undefined);
        const subject = Object.create(LiveSyncLocalDB.prototype) as LiveSyncLocalDB;
        Object.assign(subject, {
            _managers: {
                teardownManagers: vi.fn(async () => undefined),
            },
            env: {
                services: {
                    replicator: {
                        onCloseActiveReplication: vi.fn(async () => true),
                        getActiveReplicator: vi.fn(() => undefined),
                    },
                    databaseEvents: {
                        onBeforeResetDatabase: allowReset,
                        onResetDatabase: vi.fn(async () => true),
                    },
                },
            },
            localDatabase: {
                id: async () => "reset-db",
                get: vi.fn(missingCheckpoint),
                destroy,
            },
            initializeDatabase: initialise,
            _log: vi.fn(),
        });

        await expect(subject.resetDatabase()).resolves.toBe(false);

        expect(destroy).toHaveBeenCalledOnce();
        expect(initialise).toHaveBeenCalledOnce();
    });
});

describe("LiveSyncLocalDB initialisation readiness", () => {
    function createDatabase() {
        let closeHandler: (() => void) | undefined;
        let closed = false;
        return {
            removeAllListeners: vi.fn(() => {
                closeHandler = undefined;
            }),
            close: vi.fn(async () => {
                if (!closed) {
                    closed = true;
                    closeHandler?.();
                }
            }),
            id: vi.fn(async () => "readiness"),
            info: vi.fn(async () => ({ db_name: "readiness" })),
            get: vi.fn(async (_id: string) => ({})),
            allDocs: vi.fn(async () => ({ rows: [] })),
            bulkDocs: vi.fn(async () => []),
            on: vi.fn((event: string, handler: () => void) => {
                if (event === "closed") {
                    closeHandler = handler;
                }
            }),
        };
    }

    function createSubject(
        onDatabaseHasReady: () => Promise<boolean>,
        onDatabaseInitialisation = vi.fn(async () => true)
    ) {
        const database = createDatabase();
        const createPouchDBInstance = vi.fn(() => database);
        const closeReplication = vi.fn();
        const onCloseActiveReplication = vi.fn(async () => true);
        const getActiveReplicator = vi.fn(() => ({ closeReplication }));
        const onCloseDatabase = vi.fn(async () => true);
        const onUnloadDatabase = vi.fn(async () => true);
        const onLocalDatabaseError = vi.fn(async () => true);
        const context = createServiceContext();
        const subject = new LiveSyncLocalDB("readiness", {
            services: {
                context,
                API: { addLog: vi.fn() } as never,
                setting: {
                    currentSettings: vi.fn(() => ({ ...DEFAULT_SETTINGS })),
                } as never,
                path: {} as never,
                database: {
                    createPouchDBInstance,
                    onLocalDatabaseError,
                } as never,
                databaseEvents: {
                    onDatabaseInitialisation,
                    onDatabaseHasReady,
                    onCloseDatabase,
                    onUnloadDatabase,
                } as never,
                replicator: {
                    finiteReplicationActivityCount: { value: 0 },
                    onCloseActiveReplication,
                    getActiveReplicator,
                } as never,
            },
        });
        return {
            closeReplication,
            createPouchDBInstance,
            database,
            getActiveReplicator,
            onCloseActiveReplication,
            onCloseDatabase,
            onDatabaseInitialisation,
            onLocalDatabaseError,
            onUnloadDatabase,
            subject,
        };
    }

    it.each([
        { useCoordinatedGC: false, revsLimit: 100 },
        { useCoordinatedGC: true, revsLimit: 1000 },
    ])("opens the local database with revision limit $revsLimit when Coordinated GC is $useCoordinatedGC", async ({
        useCoordinatedGC,
        revsLimit,
    }) => {
        const { subject, createPouchDBInstance } = createSubject(async () => true);
        vi.mocked(subject.env.services.setting.currentSettings).mockReturnValue({
            ...DEFAULT_SETTINGS,
            useCoordinatedGC,
        });

        await expect(subject.initializeDatabase()).resolves.toBe(true);

        expect(createPouchDBInstance).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
            auto_compaction: false,
            revs_limit: revsLimit,
            deterministic_revs: true,
        });
    });

    it("routes missing-revision diagnostics to the owning database logger", async () => {
        const first = createSubject(async () => true);
        const second = createSubject(async () => true);
        await first.subject.initializeDatabase();
        await second.subject.initializeDatabase();
        const firstLog = vi.mocked(first.subject.env.services.API.addLog);
        const secondLog = vi.mocked(second.subject.env.services.API.addLog);
        firstLog.mockClear();
        secondLog.mockClear();
        first.database.get.mockRejectedValue({ status: 404 });

        await expect(first.subject.removeRevision("note.md" as DocumentID, "1-missing")).resolves.toBe(false);

        expect(firstLog).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining("Remove revision: Missing target revision, note.md-1-missing"),
            LOG_LEVEL_VERBOSE,
            ""
        );
        expect(secondLog).not.toHaveBeenCalled();
    });

    beforeEach(() => {
        managerLifecycle.initialise.mockClear();
        managerLifecycle.teardown.mockClear();
    });

    it("rolls back physical readiness when a required ready handler rejects the transition", async () => {
        const onDatabaseHasReady = vi.fn(async () => false);
        const { closeReplication, database, getActiveReplicator, onCloseActiveReplication, onUnloadDatabase, subject } =
            createSubject(onDatabaseHasReady);

        await expect(subject.initializeDatabase()).resolves.toBe(false);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalled();
        expect(onCloseActiveReplication).toHaveBeenCalledOnce();
        expect(getActiveReplicator).not.toHaveBeenCalled();
        expect(closeReplication).not.toHaveBeenCalled();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);

        await subject.close();
        expect(onUnloadDatabase).toHaveBeenCalledOnce();
    });

    it("leaves raw Pouch errors with the caller without replacing its methods", async () => {
        const error = Object.assign(new Error("database context is invalid"), { name: "InvalidStateError" });
        const { database, onLocalDatabaseError, subject } = createSubject(async () => true);
        const get = database.get;
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        get.mockRejectedValueOnce(error);
        await expect(database.get("note.md")).rejects.toBe(error);
        expect(onLocalDatabaseError).not.toHaveBeenCalled();

        expect(onLocalDatabaseError).not.toHaveBeenCalled();
    });

    it("does not report database inspection errors before readiness", async () => {
        const error = Object.assign(new Error("database context is invalid"), { name: "InvalidStateError" });
        const { database, onLocalDatabaseError, subject } = createSubject(async () => true);
        database.info.mockRejectedValueOnce(error);

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(onLocalDatabaseError).not.toHaveBeenCalled();
    });

    it("does not report local database errors after an intentional close", async () => {
        const error = Object.assign(new Error("database context is invalid"), { name: "InvalidStateError" });
        const { database, onLocalDatabaseError, subject } = createSubject(async () => true);
        const get = database.get;
        await expect(subject.initializeDatabase()).resolves.toBe(true);
        await subject.close();

        get.mockRejectedValueOnce(error);
        await expect(database.get("note.md")).rejects.toBe(error);

        expect(onLocalDatabaseError).not.toHaveBeenCalled();
    });

    it("does not report local database errors after host unload", async () => {
        const error = Object.assign(new Error("database context is invalid"), { name: "InvalidStateError" });
        const { database, onLocalDatabaseError, subject } = createSubject(async () => true);
        const get = database.get;
        await expect(subject.initializeDatabase()).resolves.toBe(true);
        subject.onunload();

        get.mockRejectedValueOnce(error);
        await expect(database.get("note.md")).rejects.toBe(error);

        expect(onLocalDatabaseError).not.toHaveBeenCalled();
    });

    it("does not report errors from an old local database after replacement", async () => {
        const error = Object.assign(new Error("database context is invalid"), { name: "InvalidStateError" });
        const {
            createPouchDBInstance,
            database: oldDatabase,
            onLocalDatabaseError,
            subject,
        } = createSubject(async () => true);
        const oldGet = oldDatabase.get;
        await expect(subject.initializeDatabase()).resolves.toBe(true);
        await subject.close();

        const currentDatabase = createDatabase();
        const currentGet = currentDatabase.get;
        createPouchDBInstance.mockReturnValueOnce(currentDatabase);
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        oldGet.mockRejectedValueOnce(error);
        await expect(oldDatabase.get("note.md")).rejects.toBe(error);
        expect(onLocalDatabaseError).not.toHaveBeenCalled();

        currentGet.mockRejectedValueOnce(error);
        await expect(currentDatabase.get("note.md")).rejects.toBe(error);
        expect(onLocalDatabaseError).not.toHaveBeenCalled();
        expect(onLocalDatabaseError).not.toHaveBeenCalled();
    });

    it("runs physical lifecycle hooks without logical-store lifetime reasons", async () => {
        const { onCloseDatabase, onDatabaseInitialisation, onUnloadDatabase, subject } = createSubject(
            async () => true
        );

        await expect(subject.initializeDatabase()).resolves.toBe(true);
        await subject.close();

        expect(onDatabaseInitialisation).toHaveBeenCalledWith(subject);
        expect(onCloseDatabase).toHaveBeenCalledWith(subject);
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("notifies physical unload during failed-initialisation rollback", async () => {
        const error = new Error("manager initialisation failed");
        managerLifecycle.initialise.mockRejectedValueOnce(error);
        const { onUnloadDatabase, subject } = createSubject(async () => true);

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("rolls back physical readiness before propagating a required ready-handler error", async () => {
        const error = new Error("local node information could not be initialised");
        const { database, onUnloadDatabase, subject } = createSubject(async () => Promise.reject(error));

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalled();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("rolls back physical dependencies before propagating an initialisation-hook error", async () => {
        const error = new Error("key-value database could not be initialised");
        const onDatabaseInitialisation = vi.fn(async () => Promise.reject(error));
        const { database, onUnloadDatabase, subject } = createSubject(async () => true, onDatabaseInitialisation);

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("rejects physical readiness when an initialisation hook reports failure", async () => {
        const onDatabaseInitialisation = vi.fn(async () => false);
        const onDatabaseHasReady = vi.fn(async () => true);
        const { database, onUnloadDatabase, subject } = createSubject(onDatabaseHasReady, onDatabaseInitialisation);

        await expect(subject.initializeDatabase()).resolves.toBe(false);

        expect(subject.isReady).toBe(false);
        expect(onDatabaseHasReady).not.toHaveBeenCalled();
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("rolls back physical dependencies before propagating a manager initialisation error", async () => {
        const error = new Error("manager initialisation failed");
        managerLifecycle.initialise.mockRejectedValueOnce(error);
        const { database, onUnloadDatabase, subject } = createSubject(async () => true);

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("rolls back physical dependencies before propagating a database inspection error", async () => {
        const error = new Error("database information could not be read");
        const { database, onUnloadDatabase, subject } = createSubject(async () => true);
        database.info.mockRejectedValueOnce(error);

        await expect(subject.initializeDatabase()).rejects.toBe(error);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.initialise).not.toHaveBeenCalled();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onUnloadDatabase).toHaveBeenCalledWith(subject);
    });

    it("does not tear down dependencies twice when a ready handler closes the database", async () => {
        const onDatabaseHasReady = vi.fn<() => Promise<boolean>>();
        const { closeReplication, database, getActiveReplicator, onCloseActiveReplication, onUnloadDatabase, subject } =
            createSubject(onDatabaseHasReady);
        onDatabaseHasReady.mockImplementation(async () => {
            await database.close();
            return true;
        });

        let finishTeardown!: () => void;
        managerLifecycle.teardown.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishTeardown = resolve;
                })
        );
        let initializationFinished = false;
        const initialising = subject.initializeDatabase().then((result) => {
            initializationFinished = true;
            return result;
        });
        await vi.waitFor(() => expect(managerLifecycle.teardown).toHaveBeenCalledOnce());
        expect(initializationFinished).toBe(false);

        finishTeardown();
        await expect(initialising).resolves.toBe(false);

        expect(subject.isReady).toBe(false);
        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
        expect(onCloseActiveReplication).toHaveBeenCalledOnce();
        expect(getActiveReplicator).not.toHaveBeenCalled();
        expect(closeReplication).not.toHaveBeenCalled();
        expect(onUnloadDatabase).toHaveBeenCalledOnce();
    });

    it("notifies unload handlers once when host unload is followed by close", async () => {
        const { onUnloadDatabase, subject } = createSubject(async () => true);
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        subject.onunload();
        await subject.close();

        expect(onUnloadDatabase).toHaveBeenCalledOnce();
    });

    it("rejects pending read waits before replication retirement drains their callers", async () => {
        const { database, onCloseActiveReplication, subject } = createSubject(async () => true);
        await subject.initializeDatabase();
        let finishRead!: (value: object) => void;
        database.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRead = resolve;
                })
        );
        let outcome: "pending" | "resolved" | "rejected" = "pending";
        const read = subject.getRaw("note.md" as DocumentID).then(
            () => {
                outcome = "resolved";
            },
            () => {
                outcome = "rejected";
            }
        );
        onCloseActiveReplication.mockImplementationOnce(async () => {
            await read;
            return true;
        });
        const closing = subject.close();
        try {
            await vi.waitFor(() => expect(outcome).toBe("rejected"), { timeout: 150 });
            await closing;
        } finally {
            finishRead({});
            await closing;
        }
        expect(database.close).toHaveBeenCalledOnce();
    });

    it("keeps a started write pending while ending the old read wait", async () => {
        const { database, onCloseDatabase, subject } = createSubject(async () => true);
        await subject.initializeDatabase();
        let finishRead!: (value: object) => void;
        database.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRead = resolve;
                })
        );
        const read = subject.getRaw("pending.md" as DocumentID).then(
            () => "completed",
            () => "rejected"
        );
        let finishWrite!: (value: PouchDB.Core.Response) => void;
        Object.assign(database, {
            put: vi.fn(
                () =>
                    new Promise((resolve) => {
                        finishWrite = resolve;
                    })
            ),
        });
        let writeCompleted = false;
        const write = subject.putRaw(chunk("h:write")).then(() => {
            writeCompleted = true;
        });
        onCloseDatabase.mockImplementationOnce(async () => {
            await write;
            return true;
        });
        const closing = subject.close();
        try {
            await vi.waitFor(() => expect(onCloseDatabase).toHaveBeenCalledOnce());
            expect(await read).toBe("rejected");
            expect(writeCompleted).toBe(false);
            expect(database.close).not.toHaveBeenCalled();
        } finally {
            finishRead({});
            finishWrite({ ok: true, id: "h:write", rev: "1-write" });
            await closing;
        }
    });

    it("opens a fresh read lifetime without reviving the closed one", async () => {
        const { database, createPouchDBInstance, subject } = createSubject(async () => true);
        await subject.initializeDatabase();
        let finishRead!: (value: object) => void;
        database.get.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRead = resolve;
                })
        );
        const oldRead = subject.getRaw("pending.md" as DocumentID).then(
            () => "completed",
            () => "rejected"
        );
        await subject.close();
        expect(await oldRead).toBe("rejected");

        const replacement = createDatabase();
        createPouchDBInstance.mockReturnValueOnce(replacement);
        await expect(subject.initializeDatabase()).resolves.toBe(true);
        await expect(subject.getRaw("current.md" as DocumentID)).resolves.toEqual({});
        finishRead({});
        expect(await oldRead).toBe("rejected");
        expect(replacement.get).toHaveBeenCalledExactlyOnceWith("current.md", {});
        await subject.close();
    });

    it("settles close handlers before closing the physical database", async () => {
        const order: string[] = [];
        const { database, onCloseDatabase, subject } = createSubject(async () => true);
        onCloseDatabase.mockImplementationOnce(async () => {
            order.push("handler");
            return true;
        });
        database.close.mockImplementationOnce(async () => {
            order.push("database");
        });
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        await subject.close();

        expect(order).toEqual(["handler", "database"]);
    });

    it("waits for the physical close Promise after the closed event and manager cleanup", async () => {
        const { database, subject } = createSubject(async () => true);
        await subject.initializeDatabase();
        const closed = database.on.mock.calls.find(([event]) => event === "closed")?.[1];
        let finishClose!: () => void;
        database.close.mockImplementationOnce(() => {
            closed?.();
            return new Promise<void>((resolve) => {
                finishClose = resolve;
            });
        });
        let finished = false;
        const closing = subject.close().then(() => {
            finished = true;
        });
        await vi.waitFor(() => expect(managerLifecycle.teardown).toHaveBeenCalledOnce());
        expect(finished).toBe(false);
        finishClose();
        await closing;
        expect(finished).toBe(true);
    });

    it("awaits manager cleanup from PouchDB's closed event during normal close", async () => {
        const { database, subject } = createSubject(async () => true);
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        let finishTeardown!: () => void;
        managerLifecycle.teardown.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishTeardown = resolve;
                })
        );

        let closeFinished = false;
        const closing = subject.close().then(() => {
            closeFinished = true;
        });
        await vi.waitFor(() => expect(managerLifecycle.teardown).toHaveBeenCalledOnce());
        expect(closeFinished).toBe(false);

        finishTeardown();
        await closing;

        expect(database.close).toHaveBeenCalledOnce();
        expect(managerLifecycle.teardown).toHaveBeenCalledOnce();
    });

    it("uses owner retirement during close without probing for a missing active publication", async () => {
        const { closeReplication, getActiveReplicator, onCloseActiveReplication, subject } = createSubject(
            async () => true
        );
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        await subject.close();

        expect(onCloseActiveReplication).toHaveBeenCalledOnce();
        expect(getActiveReplicator).not.toHaveBeenCalled();
        expect(closeReplication).not.toHaveBeenCalled();
    });

    it("still closes the physical database when close cleanup reports failure", async () => {
        const { database, onCloseDatabase, subject } = createSubject(async () => true);
        onCloseDatabase.mockResolvedValueOnce(false);
        await expect(subject.initializeDatabase()).resolves.toBe(true);

        await subject.close();

        expect(onCloseDatabase).toHaveBeenCalledWith(subject);
        expect(database.close).toHaveBeenCalledOnce();
    });
});
