import { LOG_LEVEL_NOTICE } from "@lib/common/logger.ts";
import { PASS_THROUGH_TEXT_CODEC } from "@lib/common/TextCodec.ts";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { DEFAULT_SETTINGS, MILESTONE_DOCID, type DocumentID } from "@lib/common/types.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import { withExclusivePhysicalDatabaseWrite, withPhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import { LOCAL_GC_POSITION_ID, readLocalGCPosition, type LocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import type { GCRetainedRefRequest } from "@lib/replication/GC/retainedRefs.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { readCouchDBGCControl } from "./controlDocument.ts";
import { enrolGCDevice } from "./enrolledDevices.ts";
import { createGCCollectionOwner } from "@lib/serviceFeatures/gcCollectionOwner.ts";
import { runCouchDBGCCollection } from "./collector.ts";
import { runCoordinatedGCCollection } from "./transferCoordinator.ts";
import type { CouchDBTransferParticipant } from "@lib/replication/couchdb/transferParticipant.ts";
import { runCouchDBGCCatchUp } from "./catchUp.ts";
import { scanLiveGCMetadata } from "./liveMetadata.ts";
import { prepareGCConfirmedPush } from "./confirmedPush.ts";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import { createServiceContext } from "@lib/services/base/ServiceBase.ts";
import { InjectableDatabaseEventService } from "@lib/services/implements/injectable/InjectableDatabaseEventService.ts";
import { handlers } from "@lib/services/lib/HandlerUtils.ts";
import type { IReplicationService } from "@lib/services/base/IService.ts";
import { useCoordinatedGCFeature } from "@lib/serviceFeatures/coordinatedGC.ts";
import { gcPinStore } from "./pinStore.ts";

const databases: PouchDB.Database[] = [];
const leaf = (id: string, data = id) => ({ _id: id, type: "leaf", data });
const note = (id: string, ...children: string[]) => ({ _id: id, type: "plain", children });
const db = () => {
    const database = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    databases.push(database);
    return database;
};

afterEach(async () => {
    await Promise.all(databases.splice(0).map((database) => database.destroy()));
});

// Boundary spies forward real operations without mutating the PouchDB instance.
function port(database: PouchDB.Database, overrides: object): PouchDB.Database {
    return {
        id: () => physicalDatabaseId(database),
        allDocs: database.allDocs.bind(database),
        get: database.get.bind(database),
        put: database.put.bind(database),
        info: database.info.bind(database),
        bulkDocs: database.bulkDocs.bind(database),
        bulkGet: database.bulkGet.bind(database),
        ...overrides,
    } as unknown as PouchDB.Database;
}

async function fixture(generation = 0) {
    const local = db();
    const peer = db();
    const remote = db();
    await remote.put({ _id: MILESTONE_DOCID, created: 1 });
    const remoteId = (await readCouchDBGCRemoteId(remote))!;
    const member = { deviceId: "A", databaseId: await physicalDatabaseId(local) };
    const peerMember = { deviceId: "B", databaseId: await physicalDatabaseId(peer) };
    for (const [database, identity] of [
        [local, member],
        [peer, peerMember],
    ] as const) {
        await enrolGCDevice({ remote, remoteId }, identity);
        await database.put({
            _id: LOCAL_GC_POSITION_ID,
            ...identity,
            remoteId,
            lastAppliedGC: 0,
            lastConfirmedPushSeq: 0,
        });
    }
    if (generation) {
        await remote.put({ ...(await readCouchDBGCControl(remote))!, completedGeneration: generation });
    }
    return { local, peer, remote, remoteId, member, peerMember };
}

function contributors() {
    return vi.fn(async (_request: GCRetainedRefRequest) => [
        { source: "summary-pins", requirement: "required" as const, coverage: "complete" as const },
        { source: "unsent-local", requirement: "required" as const, coverage: "complete" as const },
    ]);
}

describe("Coordinated GC Catch-up", () => {
    it("probes and verifies 150 Chunks in key batches without individual reads", async () => {
        const data = await fixture(1);
        const { local, remote } = data;
        const ids = Array.from({ length: 150 }, (_, index) => `h:batch-${index}` as DocumentID);
        const missing = [ids[0], ids[100]];
        await local.bulkDocs(ids.map((id) => leaf(id)));
        await remote.bulkDocs(ids.filter((id) => !missing.includes(id)).map((id) => leaf(id)));
        const deleted = await remote.put(leaf(missing[1]));
        await remote.remove(deleted.id, deleted.rev);
        const track = (database: PouchDB.Database) => {
            const allDocs = vi.fn((options: PouchDB.Core.AllDocsWithKeysOptions) => database.allDocs(options));
            const get = vi.fn((id: string) => database.get(id));
            return { database: port(database, { allDocs, get }), allDocs, get };
        };
        const l = track(local);
        const r = track(remote);
        await expect(runCouchDBGCCatchUp({
            ...data,
            local: l.database,
            remote: r.database,
            pauseP2P: async () => undefined,
            collectLocalNeededChunks: async () => new Set(ids),
            runFinitePullOnly: async () => await local.replicate.from(remote),
            invalidateChunkCache: () => {},
        })).resolves.toBe(true);
        const pages = [ids.slice(0, 100), ids.slice(100)];
        expect(l.allDocs.mock.calls.map(([options]) => options)).toEqual(
            [[missing[0]], [missing[1]], ...pages].map((keys) => ({ keys, include_docs: true }))
        );
        expect(r.allDocs.mock.calls.map(([options]) => options)).toEqual(
            [pages[0], [missing[0]], pages[1], [missing[1]], ...pages].map((keys) => ({ keys, include_docs: true }))
        );
        for (const get of [l.get, r.get]) {
            expect(get.mock.calls.some(([id]) => id.startsWith("h:"))).toBe(false);
        }
    });

    it.each(["second repair batch", "generation reservation", "generation commit"] as const)(
        "honours cancellation immediately before the %s",
        async (stage) => {
            const data = await fixture(1);
            const { local, remote } = data;
            const ids = Array.from({ length: 101 }, (_, index) => `h:repair-${index}` as DocumentID);
            await local.bulkDocs(ids.map((id) => leaf(id)));
            const abort = new AbortController();
            const error = new Error("Coordinated GC admission changed.");
            const pull = vi.fn(() => local.replicate.from(remote));
            const allDocs = async (options: PouchDB.Core.AllDocsWithKeysOptions) => {
                const rows = await remote.allDocs(options);
                if (options.keys.length === 1 && options.keys[0] === ids[100]) {
                    const repaired = rows.rows.some((row) => "doc" in row && row.doc);
                    if (
                        (stage === "second repair batch" && !repaired) ||
                        (stage === "generation reservation" && repaired) ||
                        (stage === "generation commit" && pull.mock.calls.length > 0)
                    ) {
                        abort.abort(error);
                    }
                }
                return rows;
            };
            const releaseP2P = vi.fn(async () => {});
            await expect(runCouchDBGCCatchUp({
                ...data,
                remote: port(remote, { allDocs }),
                pauseP2P: async () => releaseP2P,
                signal: abort.signal,
                collectLocalNeededChunks: async () => new Set(ids),
                runFinitePullOnly: async () => await pull(),
                invalidateChunkCache: () => {},
            })).rejects.toBe(error);
            const pullStarted = stage === "generation commit";
            expect(pull).toHaveBeenCalledTimes(pullStarted ? 1 : 0);
            expect(releaseP2P).toHaveBeenCalledOnce();
            expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 0 });
            expect((await readLocalGCPosition(local))?.applyingGeneration).toBe(pullStarted ? 1 : undefined);
            await expect(remote.get(ids[0])).resolves.toMatchObject({ data: ids[0] });
            const secondRepair = remote.get(ids[100]);
            if (stage === "second repair batch") {
                await expect(secondRepair).rejects.toMatchObject({ status: 404 });
            } else {
                await expect(secondRepair).resolves.toMatchObject({ data: ids[100] });
            }
        }
    );

    it.each([
        ["absent on both databases", "A required Coordinated GC Chunk is missing from both databases."],
        ["malformed remote body", "A required Coordinated GC Chunk is unreadable."],
        ["missing live remote body", "A required Coordinated GC Chunk is unreadable."],
        ["missing after repair", "A repaired CouchDB Chunk could not be read back."],
        ["malformed after Pull", "A required Coordinated GC Chunk remained unreadable after Catch-up."],
    ] as const)("rejects a Chunk %s at its batch boundary", async (scenario, message) => {
        const data = await fixture(1);
        const { local, remote } = data;
        const id = "h:needed" as DocumentID;
        if (scenario !== "absent on both databases") {
            await local.put(leaf(id));
        }
        if (scenario === "malformed remote body") {
            await remote.put({ _id: id, type: "leaf" });
        }
        if (scenario === "missing live remote body") {
            await remote.put(leaf(id));
        }
        const allDocs = async (options: PouchDB.Core.AllDocsWithKeysOptions) => {
            const response = await remote.allDocs(options);
            if (scenario !== "missing live remote body") {
                return response;
            }
            return { ...response, rows: response.rows.map((row) => "doc" in row ? { ...row, doc: undefined } : row) };
        };
        const writes = vi.fn(async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
            const result = await remote.bulkDocs(...args);
            if (scenario === "missing after repair") {
                const inserted = await remote.get(id);
                await remote.remove(inserted);
            }
            return result;
        });
        const pull = vi.fn(async () => {
            const result = await local.replicate.from(remote);
            const chunk = await local.get(id);
            await local.put({ _id: id, _rev: chunk._rev, type: "leaf" });
            return result;
        });
        await expect(runCouchDBGCCatchUp({
            ...data,
            remote: port(remote, { allDocs, bulkDocs: writes }),
            pauseP2P: async () => undefined,
            collectLocalNeededChunks: async () => new Set([id]),
            runFinitePullOnly: pull,
            invalidateChunkCache: () => {},
        })).rejects.toThrow(message);
        if (scenario === "missing live remote body") {
            expect(writes).not.toHaveBeenCalled();
        }
        expect(pull).toHaveBeenCalledTimes(scenario === "malformed after Pull" ? 1 : 0);
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 0 });
    });

    it("stops before reading the remote if cancelled during the final local Chunk verification", async () => {
        const data = await fixture(1);
        const { local, remote } = data;
        const id = "h:required" as DocumentID;
        await Promise.all([local.put(leaf(id)), remote.put(leaf(id))]);
        const cancellation = new Error("The Catch-up target retired during verification.");
        const controller = new AbortController();
        const readRemote = vi.fn((options: PouchDB.Core.AllDocsWithKeysOptions) => remote.allDocs(options));
        const readLocal = async (options: PouchDB.Core.AllDocsWithKeysOptions) => {
            const result = await local.allDocs(options);
            controller.abort(cancellation);
            return result;
        };

        await expect(runCouchDBGCCatchUp({
            ...data,
            local: port(local, { allDocs: readLocal }),
            remote: port(remote, { allDocs: readRemote }),
            pauseP2P: async () => undefined,
            signal: controller.signal,
            collectLocalNeededChunks: async () => new Set([id]),
            runFinitePullOnly: async () => await local.replicate.from(remote),
            invalidateChunkCache: () => {},
        })).rejects.toBe(cancellation);
        expect(readRemote).toHaveBeenCalledOnce();
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 0, applyingGeneration: 1 });
    });

    it("repairs and reads back before reserving, applies an ordinary tombstone Pull, and releases P2P after the gate", async () => {
        const fixtureData = await fixture(1);
        const { local, remote } = fixtureData;
        const spent = await remote.put(leaf("h:spent"));
        await remote.put(leaf("h:present"));
        await local.replicate.from(remote);
        await remote.remove("h:spent", spent.rev);
        await local.put(leaf("h:repair", "offline body"));
        await local.put(note("offline.md", "h:repair", "h:present"));
        const events: string[] = [];
        let verified = false;
        const trackedRemote = port(remote, {
            bulkDocs: async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
                events.push("repair");
                expect(args).toEqual([[leaf("h:repair", "offline body")], { new_edits: true }]);
                return await remote.bulkDocs(...args);
            },
            allDocs: async (options: PouchDB.Core.AllDocsWithKeysOptions) => {
                const response = await remote.allDocs(options);
                const document = response.rows.find((row) => row.key === "h:repair");
                if (document && "doc" in document && document.doc) {
                    if (!verified) {
                        events.push("remote read-back");
                    }
                    expect(document.doc).toMatchObject({ data: "offline body" });
                    verified = true;
                }
                return response;
            },
        });
        const trackedLocal = port(local, {
            put: async (position: LocalGCPosition) => {
                events.push(position.applyingGeneration === undefined ? "commit" : "reserve");
                return await local.put(position);
            },
        });
        let queued: Promise<void>;
        await expect(
            runCouchDBGCCatchUp({
                ...fixtureData,
                local: trackedLocal,
                remote: trackedRemote,
                pauseP2P: async () => {
                    await withExclusivePhysicalDatabaseWrite(local, async () => {
                        events.push("pause P2P");
                    });
                    return async () => {
                        await queued;
                        await withExclusivePhysicalDatabaseWrite(local, async () => {
                            events.push("resume P2P");
                        });
                    };
                },
                collectLocalNeededChunks: async () => (await scanLiveGCMetadata(local)).chunks,
                runFinitePullOnly: async () => {
                    events.push("pull");
                    expect(await readLocalGCPosition(local)).toMatchObject({ applyingGeneration: 1, lastAppliedGC: 0 });
                    queued = withPhysicalDatabaseWrite(local, async () => {
                        events.push("queued write");
                    });
                    return await local.replicate.from(remote);
                },
                invalidateChunkCache: async () => {
                    await expect(local.get("h:spent")).rejects.toMatchObject({ status: 404 });
                    expect(events).not.toContain("queued write");
                    events.push("invalidate");
                },
                afterGenerationApplied: async () => {
                    expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 1 });
                    expect(events).not.toContain("queued write");
                    events.push("tidy");
                    throw new Error("Fixture cleanup failure");
                },
            })
        ).resolves.toBe(true);
        expect(events).toEqual([
            "pause P2P",
            "repair",
            "remote read-back",
            "reserve",
            "pull",
            "invalidate",
            "commit",
            "tidy",
            "queued write",
            "resume P2P",
        ]);
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 1, lastConfirmedPushSeq: 0 });
        expect((await readLocalGCPosition(local))?.applyingGeneration).toBeUndefined();
        expect(await local.get("h:repair")).toMatchObject({ data: "offline body" });
    });

    it.each([
        "pause",
        "repair",
        "read-back",
        "reserve",
        "pull",
        "cache",
        "generation",
        "local read",
        "commit",
    ] as const)("preserves the durable position and releases admitted resources when %s fails", async (stage) => {
        const fixtureData = await fixture(1);
        const { local, remote } = fixtureData;
        await local.put(leaf("h:repair"));
        let repaired = false;
        let invalidated = false;
        const failure = new Error(`injected ${stage} failure`);
        const releaseP2P = vi.fn(async () => {
            await withExclusivePhysicalDatabaseWrite(local, async () => {});
        });
        const trackedLocal = port(local, {
            put: (position: LocalGCPosition) => {
                if (
                    (stage === "reserve" && position.applyingGeneration !== undefined) ||
                    (stage === "commit" && position.applyingGeneration === undefined)
                ) {
                    throw failure;
                }
                return local.put(position);
            },
            allDocs: (options: PouchDB.Core.AllDocsWithKeysOptions) => {
                if (stage === "local read" && invalidated && options.keys.includes("h:repair")) {
                    throw failure;
                }
                return local.allDocs(options);
            },
        });
        const trackedRemote = port(remote, {
            bulkDocs: async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
                if (stage === "repair") {
                    throw failure;
                }
                const result = await remote.bulkDocs(...args);
                repaired = true;
                return result;
            },
            allDocs: (options: PouchDB.Core.AllDocsWithKeysOptions) => {
                if (stage === "read-back" && repaired && options.keys.includes("h:repair")) {
                    throw failure;
                }
                return remote.allDocs(options);
            },
        });
        const pull = vi.fn(async () => {
            const result = await local.replicate.from(remote);
            if (stage === "generation") {
                await remote.put({ ...(await readCouchDBGCControl(remote))!, completedGeneration: 2 });
            }
            return stage === "pull" ? { ...result, doc_write_failures: 1 } : result;
        });
        await expect(
            runCouchDBGCCatchUp({
                ...fixtureData,
                local: trackedLocal,
                remote: trackedRemote,
                pauseP2P: async () => {
                    if (stage === "pause") {
                        throw failure;
                    }
                    return releaseP2P;
                },
                collectLocalNeededChunks: async () => new Set(["h:repair" as DocumentID]),
                runFinitePullOnly: pull,
                invalidateChunkCache: () => {
                    if (stage === "cache") {
                        throw failure;
                    }
                    invalidated = true;
                },
            })
        ).rejects.toThrow();
        const beforePull = ["pause", "repair", "read-back", "reserve"].includes(stage);
        expect(pull).toHaveBeenCalledTimes(beforePull ? 0 : 1);
        expect(releaseP2P).toHaveBeenCalledTimes(stage === "pause" ? 0 : 1);
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 0, lastConfirmedPushSeq: 0 });
        expect((await readLocalGCPosition(local))?.applyingGeneration).toBe(beforePull ? undefined : 1);
        if (stage === "pause") {
            await expect(remote.get("h:repair")).rejects.toMatchObject({ status: 404 });
        }
    });
});

describe("Coordinated GC collector", () => {
    it("collects without the native randomUUID API", async () => {
        const data = await fixture();
        await data.remote.put(leaf("h:orphan"));
        vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
        try {
            await expect(runCouchDBGCCollection({
                ...data,
                encrypted: false,
                pinCodec: PASS_THROUGH_TEXT_CODEC,
                collectGCRetainedRefs: contributors(),
                stopLocalTransfers: async () => {},
                pauseP2P: async () => undefined,
            }, new AbortController().signal)).resolves.toMatchObject({ status: "completed", generation: 1 });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("honours cancellation after reading the checkpoint under the write lock", async () => {
        const data = await fixture();
        const { local, remote } = data;
        await remote.put(leaf("h:orphan"));
        const control = await readCouchDBGCControl(remote);
        const position = await readLocalGCPosition(local);
        const failure = new Error("The collection target changed while reading the checkpoint.");
        const abort = new AbortController();
        const releaseP2P = vi.fn(async () => {});
        let positionReads = 0;
        const collection = {
            ...data,
            local: port(local, {
                get: async (id: string, options?: PouchDB.Core.GetOptions) => {
                    const document = await local.get(id, options ?? {});
                    if (id === LOCAL_GC_POSITION_ID && ++positionReads === 2) {
                        abort.abort(failure);
                    }
                    return document;
                },
            }),
            encrypted: false,
            pinCodec: PASS_THROUGH_TEXT_CODEC,
            collectGCRetainedRefs: contributors(),
            stopLocalTransfers: async () => {},
            pauseP2P: async () => releaseP2P,
        };

        await expect(runCouchDBGCCollection(collection, abort.signal)).rejects.toBe(failure);
        expect(await readCouchDBGCControl(remote)).toEqual(control);
        expect(await readLocalGCPosition(local)).toEqual(position);
        await expect(remote.get("h:orphan")).resolves.toMatchObject({ data: "h:orphan" });
        expect(releaseP2P).toHaveBeenCalledOnce();
    });

    it("clears a new local reservation when cancelled before publishing it", async () => {
        const data = await fixture();
        const { local, remote, remoteId, member } = data;
        const control = await readCouchDBGCControl(remote);
        const failure = new Error("The collection stopped while reserving the local checkpoint.");
        const abort = new AbortController();
        const collection = {
            ...data,
            local: port(local, {
                put: async (document: LocalGCPosition) => {
                    const result = await local.put(document);
                    if (document.activeRun) {
                        abort.abort(failure);
                    }
                    return result;
                },
            }),
            encrypted: false,
            pinCodec: PASS_THROUGH_TEXT_CODEC,
            collectGCRetainedRefs: contributors(),
            stopLocalTransfers: async () => {},
            pauseP2P: async () => undefined,
        };

        await expect(runCouchDBGCCollection(collection, abort.signal)).rejects.toBe(failure);
        expect(await readCouchDBGCControl(remote)).toEqual(control);
        const position = await readLocalGCPosition(local);
        expect(position).toMatchObject({ ...member, remoteId, lastAppliedGC: 0 });
        expect(position?.activeRun).toBeUndefined();
        expect(collection.collectGCRetainedRefs).not.toHaveBeenCalled();
    });

    it("keeps the next deletion page resumable when the target changes during its plan read", async () => {
        const data = await fixture();
        const { local, remote, remoteId } = data;
        const chunks = Array.from({ length: 101 }, (_, index) => `h:orphan-${String(index).padStart(3, "0")}`);
        await remote.bulkDocs(chunks.map((id) => leaf(id)));
        const failure = new Error("The collection target changed while reading a deletion page.");
        const releaseP2P = vi.fn(async () => {});
        const abort = new AbortController();
        const collection = {
            ...data,
            encrypted: false,
            pinCodec: PASS_THROUGH_TEXT_CODEC,
            collectGCRetainedRefs: contributors(),
            stopLocalTransfers: async () => {},
            pauseP2P: async () => releaseP2P,
        };
        const interrupted = {
            ...collection,
            local: port(local, {
                get: async (id: string, options?: PouchDB.Core.GetOptions) => {
                    const document = await local.get(id, options ?? {});
                    if (id.startsWith("_local/livesync-gc-plan:") && id.endsWith(":1")) {
                        abort.abort(failure);
                    }
                    return document;
                },
            }),
        };

        await expect(runCouchDBGCCollection(interrupted, abort.signal)).rejects.toBe(failure);
        const locked = (await readCouchDBGCControl(remote))!;
        expect(locked).toMatchObject({ state: "deleting", pages: 2, targetGeneration: 1 });
        expect((await readLocalGCPosition(local))?.activeRun).toEqual({ remoteId, runId: locked.runId });
        expect(await local.get(`_local/livesync-gc-plan:${locked.runId}:0`)).toMatchObject({ done: true, candidates: [] });
        await expect(remote.get(chunks[0])).rejects.toMatchObject({ status: 404 });
        await expect(remote.get(chunks[100])).resolves.toMatchObject({ data: chunks[100] });
        expect(releaseP2P).toHaveBeenCalledOnce();

        await expect(runCouchDBGCCollection(collection, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
        await expect(remote.get(chunks[100])).rejects.toMatchObject({ status: 404 });
        expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 1 });
        expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
    });

    it("returns the published generation when peer transport fails to resume", async () => {
        const data = await fixture();
        const { local, remote } = data;
        await remote.put(leaf("h:orphan"));
        const failure = new Error("peer transports could not start");
        const release = vi.fn(async () => {
            await withExclusivePhysicalDatabaseWrite(local, async () => {
                expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 1 });
                expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
            });
            throw failure;
        });
        const log = vi.fn(() => { throw new Error("logging failed"); });
        await expect(runCouchDBGCCollection({
            ...data,
            log,
            encrypted: false,
            pinCodec: PASS_THROUGH_TEXT_CODEC,
            collectGCRetainedRefs: contributors(),
            stopLocalTransfers: async () => {},
            pauseP2P: async () => release,
        }, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
        expect(release).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining("resume peer transports"), cause: failure }),
            LOG_LEVEL_NOTICE
        );
        await expect(remote.get("h:orphan")).rejects.toMatchObject({ status: 404 });
    });

    it.each(["quiet check", "required coverage"] as const)(
        "unlocks without deleting on a failed %s",
        async (failure) => {
            const data = await fixture();
            const { local, remote } = data;
            await remote.put(leaf("h:orphan"));
            const events: string[] = [];
            const releaseP2P = vi.fn(async () => {
                await withExclusivePhysicalDatabaseWrite(local, async () => {
                    events.push("release");
                });
            });
            let planPrefix: string | undefined;
            const collect = contributors();
            const info = vi.fn(() => remote.info());
            const task = runCouchDBGCCollection({
                ...data,
                remote: port(remote, { info }),
                pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
                stopLocalTransfers: async () => {
                    events.push("stop transfers");
                },
                pauseP2P: async () => {
                    events.push("pause P2P");
                    return releaseP2P;
                },
                collectGCRetainedRefs: async (request) => {
                    const control = await readCouchDBGCControl(remote);
                    expect(control).toMatchObject({ state: "preparing", targetGeneration: 1 });
                    planPrefix = `_local/livesync-gc-plan:${control?.runId}`;
                    expect((await readLocalGCPosition(local))?.activeRun?.remoteId).toBe(data.remoteId);
                    const results = await collect(request);
                    if (failure === "quiet check") {
                        await remote.put({ _id: "unrelated-write" });
                        return results;
                    }
                    return results.slice(1);
                },
            }, new AbortController().signal);
            if (failure === "quiet check") {
                await expect(task).resolves.toEqual({ status: "skipped" });
            } else {
                await expect(task).rejects.toThrow("Missing Coordinated GC contribution");
            }
            expect(events).toEqual(["stop transfers", "pause P2P", "release"]);
            expect(info).toHaveBeenCalledTimes(failure === "quiet check" ? 2 : 1);
            for (const page of [0, "head"]) {
                await expect(local.get(`${planPrefix}:${page}`)).rejects.toMatchObject({ status: 404 });
                await expect(remote.get(`${planPrefix}:${page}`)).rejects.toMatchObject({ status: 404 });
            }
            expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 0 });
            expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
            expect(await remote.get("h:orphan")).toMatchObject({ data: "h:orphan" });
        }
    );

    it("protects all live branches and resolves only references outside that scan", async () => {
        const data = await fixture();
        const { remote } = data;
        await remote.bulkDocs([
            leaf("h:left"),
            leaf("h:right"),
            leaf("h:pin"),
            leaf("h:orphan"),
            leaf("h:internal"),
            { ...note("i:internal.md", "h:internal"), type: "internalfile" },
        ]);
        await remote.bulkDocs(
            [
                { ...leaf("h:conflicted"), _rev: "1-left" },
                { ...leaf("h:conflicted"), _rev: "1-right" },
            ],
            { new_edits: false }
        );
        await remote.bulkDocs(
            [
                { ...note("conflict.md", "h:left"), _rev: "1-left" },
                { ...note("conflict.md", "h:right"), _rev: "1-right" },
            ],
            { new_edits: false }
        );
        const get = vi.fn(remote.bulkGet.bind(remote));
        await expect(
            runCouchDBGCCollection({
                ...data,
                remote: port(remote, { bulkGet: get }),
                pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
                stopLocalTransfers: async () => {},
                pauseP2P: async () => undefined,
                collectGCRetainedRefs: async ({ remoteConflictIds }) => {
                    expect(remoteConflictIds).toEqual(["conflict.md"]);
                    return [
                        {
                            source: "summary-pins",
                            requirement: "required",
                            coverage: "complete",
                            metadataRefs: [{ id: "conflict.md", rev: "1-left" }],
                            chunkIds: ["h:pin"],
                        },
                        { source: "unsent-local", requirement: "required", coverage: "complete" },
                        {
                            source: "history-pins",
                            requirement: "best-effort",
                            coverage: "complete",
                            metadataRefs: [{ id: "expired.md", rev: "1-old" }],
                        },
                    ];
                },
            }, new AbortController().signal)
        ).resolves.toEqual({ status: "completed", generation: 1 });
        expect(get).toHaveBeenCalledExactlyOnceWith({ docs: [{ id: "expired.md", rev: "1-old" }] });
        for (const id of ["h:left", "h:right", "h:pin", "h:internal", "h:conflicted"]) {
            await expect(remote.get(id)).resolves.toMatchObject({ _id: id });
        }
        await expect(remote.get("h:orphan")).rejects.toMatchObject({ status: 404 });
    });

    it("keeps a reservation when lock acquisition is uncertain and rolls back without rescanning", async () => {
        const data = await fixture();
        const { remote, local } = data;
        await remote.put(leaf("h:orphan"));
        const collect = contributors();
        const connection = {
            ...data,
            pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
            collectGCRetainedRefs: collect,
            stopLocalTransfers: async () => {},
            pauseP2P: async () => undefined,
        };
        const failure = new Error("connection lost while acquiring preparing");
        await expect(
            runCouchDBGCCollection({
                ...connection,
                remote: port(remote, {
                    put: async (doc: { _id: string }) => {
                        await remote.put(doc);
                        throw failure;
                    },
                }),
            }, new AbortController().signal)
        ).rejects.toBe(failure);
        const interrupted = await readCouchDBGCControl(remote);
        expect(interrupted).toMatchObject({ state: "preparing", targetGeneration: 1 });
        expect((await readLocalGCPosition(local))?.activeRun?.runId).toBe(interrupted?.runId);
        await expect(runCouchDBGCCollection(connection, new AbortController().signal)).resolves.toEqual({ status: "skipped" });
        expect(collect).not.toHaveBeenCalled();
        expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 0 });
        expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
        expect(await remote.get("h:orphan")).toMatchObject({ data: "h:orphan" });
    });

    it("resumes fixed deletion pages after an interrupted write, then repairs the owner's intervening edit via Pull", async () => {
        const data = await fixture();
        const { local, peer, remote, member, peerMember } = data;
        await remote.bulkDocs([
            leaf("h:kept"),
            leaf("h:z-edit", "body needed during interruption"),
            note("shared.md", "h:kept"),
            ...Array.from({ length: 100 }, (_, index) => leaf(`h:orphan-${String(index).padStart(3, "0")}`)),
        ]);
        await local.replicate.from(remote);
        await peer.replicate.from(remote);
        const collect = contributors();
        const release = vi.fn(async () => {});
        const interrupt = vi.fn(async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
            await remote.bulkDocs(...args);
            throw new Error("connection lost after CouchDB applied the first deletion page");
        });
        const collection = {
            ...data,
            pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
            collectGCRetainedRefs: collect,
            stopLocalTransfers: vi.fn(async () => {}),
            pauseP2P: async () => release,
        };
        await expect(
            runCouchDBGCCollection({
                ...collection,
                remote: port(remote, { bulkDocs: interrupt }),
            }, new AbortController().signal)
        ).rejects.toThrow("connection lost");
        const locked = await readCouchDBGCControl(remote);
        expect(locked).toMatchObject({ state: "deleting", owner: member, targetGeneration: 1, pages: 2 });
        expect((await readLocalGCPosition(local))?.activeRun).toEqual({
            remoteId: data.remoteId,
            runId: locked?.runId,
        });
        const plan = `_local/livesync-gc-plan:${locked?.runId}`;
        expect(await local.get(`${plan}:head`)).toMatchObject({ pages: 2 });
        expect(await local.get(`${plan}:1`)).toMatchObject({ candidates: [{ id: "h:z-edit" }] });
        for (const page of [0, 1, "head"]) {
            await expect(remote.get(`${plan}:${page}`)).rejects.toMatchObject({ status: 404 });
        }
        expect(interrupt).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledOnce();
        await expect(remote.get("h:orphan-000")).rejects.toMatchObject({ status: 404 });
        await expect(remote.get("h:z-edit")).resolves.toMatchObject({ data: "body needed during interruption" });
        await expect(runCouchDBGCCollection({ ...collection, local: peer, member: peerMember }, new AbortController().signal)).rejects.toThrow(
            "Another device"
        );

        await local.put({ ...(await local.get("shared.md")), children: ["h:z-edit"] });
        await remote.put(leaf("h:orphan-000", "another writer restored this Chunk"));
        const rewritten = await remote.put(leaf("h:orphan-001", "another writer revised this Chunk"));
        await remote.remove(rewritten.id, rewritten.rev);
        await expect(runCouchDBGCCollection(collection, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
        expect(collect).toHaveBeenCalledOnce();
        expect(release).toHaveBeenCalledTimes(2);
        expect(await remote.get("h:orphan-000")).toMatchObject({ data: "another writer restored this Chunk" });
        await expect(remote.get("h:z-edit")).rejects.toMatchObject({ status: 404 });
        const complete = await readCouchDBGCControl(remote);
        expect(complete).toMatchObject({
            state: "open",
            completedGeneration: 1,
        });
        for (const page of [0, 1, "head"]) {
            await expect(local.get(`${plan}:${page}`)).rejects.toMatchObject({ status: 404 });
        }
        await expect(runCouchDBGCCollection({
            ...collection,
            expectedControl: { exists: true, rev: locked!._rev, runId: locked?.runId },
        }, new AbortController().signal)).rejects.toMatchObject({ name: "GCLockConflictError" });
        expect(await readCouchDBGCControl(remote)).toEqual(complete);
        const old = await readLocalGCPosition(local);
        expect(old).toMatchObject({ lastAppliedGC: 0, lastConfirmedPushSeq: 0 });
        expect(old?.activeRun).toBeUndefined();

        const catchUp = {
            ...data,
            pauseP2P: async () => release,
            collectLocalNeededChunks: async () => (await scanLiveGCMetadata(local)).chunks,
            runFinitePullOnly: () => local.replicate.from(remote),
            invalidateChunkCache: vi.fn(),
        };
        await expect(runCouchDBGCCatchUp(catchUp)).resolves.toBe(true);
        expect(await readLocalGCPosition(local)).toMatchObject({ lastAppliedGC: 1 });
        expect(await remote.get("h:z-edit")).toMatchObject({ data: "body needed during interruption" });
        expect(await local.get("h:z-edit")).toMatchObject({ data: "body needed during interruption" });
        await local.replicate.to(remote, { filter: (doc) => doc._id === "shared.md" });
        await expect(
            runCouchDBGCCatchUp({
                ...catchUp,
                local: peer,
                member: peerMember,
                collectLocalNeededChunks: async () => (await scanLiveGCMetadata(peer)).chunks,
                runFinitePullOnly: () => peer.replicate.from(remote),
            })
        ).resolves.toBe(true);
        expect(await readLocalGCPosition(peer)).toMatchObject({ lastAppliedGC: 1 });
        expect(await peer.get("shared.md")).toMatchObject({ children: ["h:z-edit"] });
        expect(await peer.get("h:z-edit")).toMatchObject({ data: "body needed during interruption" });
    });
});

it("lets Catch-up clear an old local reservation only once the same remote is open", async () => {
    const data = await fixture(2);
    const { local, remote, peerMember } = data;
    await local.put(leaf("h:offline-edit", "offline contents"));
    const old = (await readLocalGCPosition(local))!;
    await local.put({ ...old, activeRun: { remoteId: data.remoteId, runId: "old-owner-run" } });
    const control = (await readCouchDBGCControl(remote))!;
    const acquisition = await remote.put({
        ...control,
        state: "preparing",
        owner: peerMember,
        runId: "new-owner-run",
        targetGeneration: 3,
    });
    const pull = vi.fn(() => local.replicate.from(remote));
    const release = vi.fn(async () => {});
    const context = {
        ...data,
        pauseP2P: async () => release,
        collectLocalNeededChunks: async () => new Set(["h:offline-edit" as DocumentID]),
        runFinitePullOnly: pull,
        invalidateChunkCache: () => {},
    };
    await expect(runCouchDBGCCatchUp(context)).rejects.toThrow("unavailable");
    expect(pull).not.toHaveBeenCalled();
    expect((await readLocalGCPosition(local))?.activeRun?.runId).toBe("old-owner-run");
    await remote.put({ ...control, _rev: acquisition.rev, completedGeneration: 3 });

    await expect(runCouchDBGCCatchUp(context)).resolves.toBe(true);
    expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
    expect((await readLocalGCPosition(local))?.lastAppliedGC).toBe(3);
    expect(await remote.get("h:offline-edit")).toMatchObject({ data: "offline contents" });
    expect(release).toHaveBeenCalledTimes(2);
});

it.each(["Catch-up", "collector"] as const)(
    "cleans the owner's plan during %s after interruption while clearing the active run",
    async (recovery) => {
        const data = await fixture();
        const { local, remote } = data;
        await remote.put(leaf("h:unreferenced"));
        const interruption = new Error("interrupted before clearing the active run");
        const collection = {
            ...data,
            pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
            collectGCRetainedRefs: contributors(),
            stopLocalTransfers: async () => {},
            pauseP2P: async () => undefined,
        };
        const interruptedLocal = port(local, {
            put: async (document: { _id: string; activeRun?: LocalGCPosition["activeRun"] }) => {
                if (document._id === LOCAL_GC_POSITION_ID && document.activeRun === undefined) {
                    throw interruption;
                }
                return await local.put(document);
            },
        });

        await expect(runCouchDBGCCollection({ ...collection, local: interruptedLocal }, new AbortController().signal)).rejects.toBe(interruption);
        expect(await readCouchDBGCControl(remote)).toMatchObject({ state: "open", completedGeneration: 1 });
        const position = await readLocalGCPosition(local);
        expect(position?.activeRun?.runId).toEqual(expect.any(String));
        const plan = `_local/livesync-gc-plan:${position?.activeRun?.runId}`;
        expect(await local.get(`${plan}:head`)).toMatchObject({ pages: 1 });
        expect(await local.get(`${plan}:0`)).toMatchObject({ done: true, candidates: [] });

        if (recovery === "Catch-up") {
            await expect(runCouchDBGCCatchUp({
                ...data,
                pauseP2P: collection.pauseP2P,
                collectLocalNeededChunks: async () => new Set<DocumentID>(),
                runFinitePullOnly: () => local.replicate.from(remote),
                invalidateChunkCache: () => {},
            })).resolves.toBe(true);
        } else {
            // Clearing the stale reservation must work even while an unapplied generation blocks collection.
            await expect(runCouchDBGCCollection(collection, new AbortController().signal)).rejects.toThrow("Please synchronise");
        }
        expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
        for (const page of ["head", 0]) {
            await expect(local.get(`${plan}:${page}`)).rejects.toMatchObject({ status: 404 });
        }
    }
);

it.each(["database retirement", "caller cancellation"])("stops after persisting the current page during %s", async (stopReason) => {
    const data = await fixture();
    const { local, remote } = data;
    const id = (index: number) => `h:orphan-${String(index).padStart(3, "0")}`;
    await remote.bulkDocs(Array.from({ length: 205 }, (_, index) => leaf(id(index))));
    const allDocs = vi.fn(remote.allDocs.bind(remote));
    const enteredWrite = promiseWithResolvers<void>();
    const releaseWrite = promiseWithResolvers<void>();
    const bulkDocs = vi.fn(async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
        const result = await remote.bulkDocs(...args);
        enteredWrite.resolve();
        await releaseWrite.promise;
        return result;
    });
    const releaseP2P = vi.fn(async () => {});
    const context = {
        ...data,
        remote: port(remote, { allDocs }),
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
        stopLocalTransfers: async () => {},
        pauseP2P: async () => releaseP2P,
        collectGCRetainedRefs: contributors(),
    };
    const owner = createGCCollectionOwner(
        () => local,
        (request, signal) => runCouchDBGCCollection({ ...request, collectGCRetainedRefs: context.collectGCRetainedRefs }, signal),
        () => undefined
    );
    const caller = new AbortController();
    const running = owner.runCollection({ ...context, remote: port(remote, { allDocs, bulkDocs }), signal: caller.signal });
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await enteredWrite.promise;
    const stopped = vi.fn();
    expect(owner.isCollectionActive(local)).toBe(true);
    await expect(owner.runCollection(context)).rejects.toThrow("cannot start another");
    let stopping: Promise<void>;
    if (stopReason === "caller cancellation") {
        caller.abort();
        stopping = running.then(stopped, stopped);
    } else {
        stopping = owner.stopCollection(local).then(stopped);
    }
    try {
        const control = (await readCouchDBGCControl(remote))!;
        expect(control).toMatchObject({ state: "deleting", pages: 3 });
        expect(stopped).not.toHaveBeenCalled();
        expect(releaseP2P).not.toHaveBeenCalled();
        await expect(remote.get(id(100))).resolves.toBeDefined();
    } finally {
        releaseWrite.resolve();
        await Promise.all([stopping, rejected]);
    }
    expect(owner.isCollectionActive(local)).toBe(false);
    await expect(owner.runCollection({ ...context, signal: caller.signal })).rejects.toThrow();
    expect(bulkDocs).toHaveBeenCalledOnce();
    expect(releaseP2P).toHaveBeenCalledOnce();
    const locked = (await readCouchDBGCControl(remote))!;
    expect(await local.get(`_local/livesync-gc-plan:${locked.runId}:0`)).toMatchObject({ done: true, candidates: [] });
    expect((await readLocalGCPosition(local))?.activeRun?.runId).toBe(locked.runId);
    expect(allDocs.mock.calls.map(([options]) => options).filter((options) => options?.endkey === "h;")).toEqual([
        expect.objectContaining({ startkey: "h:", skip: 0, limit: 200 }),
        expect.objectContaining({ startkey: id(199), skip: 1, limit: 200 }),
    ]);
    await expect(runCouchDBGCCollection(context, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
    await expect(remote.get(id(204))).rejects.toMatchObject({ status: 404 });
});

it("exposes collection only through its owning host", async () => {
    const replication = await import("@lib/replication/index.ts");
    expect(replication).toHaveProperty("runCoordinatedGCCollection");
    expect(replication).not.toHaveProperty("runCouchDBGCCollection");
});

it("stops collection at the current deletion page when close is waiting for its Replicator reservation", async () => {
    const { local, peerMember, remote, remoteId, member } = await fixture();
    const id = (index: number) => `h:orphan-${String(index).padStart(3, "0")}`;
    await remote.bulkDocs(Array.from({ length: 101 }, (_, index) => leaf(id(index))));
    const pins = gcPinStore(remote, remoteId, false, PASS_THROUGH_TEXT_CODEC);
    for (const enrolled of [member, peerMember]) {
        await pins.publishSummary(enrolled, async () => []);
    }

    const enteredPage = promiseWithResolvers<void>();
    const releasePage = promiseWithResolvers<void>();
    const bulkDocs = vi.fn(async (...args: Parameters<PouchDB.Database["bulkDocs"]>) => {
        const result = await remote.bulkDocs(...args);
        enteredPage.resolve();
        await releasePage.promise;
        return result;
    });
    const context = createServiceContext();
    const databaseEvents = new InjectableDatabaseEventService(context);
    let reservation: Promise<unknown> = Promise.resolve();
    const onCloseActiveReplication = vi.fn(async () => {
        await reservation;
        return true;
    });
    const localHandle = port(local, { changes: local.changes.bind(local), close: vi.fn(async () => {}) });
    const localOwner = new LiveSyncLocalDB("collection-close", { services: {
        context, databaseEvents, replicator: { onCloseActiveReplication },
        setting: { currentSettings: () => DEFAULT_SETTINGS },
    } as unknown as LiveSyncLocalDBEnv["services"] });
    localOwner.localDatabase = localHandle;
    const remoteService = {
        couchDBTransferParticipant: undefined as CouchDBTransferParticipant | undefined,
        setCouchDBTransferParticipant(participant: CouchDBTransferParticipant) {
            this.couchDBTransferParticipant = participant;
        },
    };
    useCoordinatedGCFeature({
        services: {
            context,
            database: { localDatabaseDirect: localOwner },
            databaseEvents,
            replication: {
                parseSynchroniseResult: handlers<IReplicationService>().all("parseSynchroniseResult"),
                setPeerCompatibility: vi.fn(),
            },
            remote: remoteService,
            appLifecycle: { onBeforeUnload: { addHandler: vi.fn() } },
        } as unknown as Parameters<typeof useCoordinatedGCFeature>[0]["services"],
        serviceModules: {},
    });

    const running = runCoordinatedGCCollection(remoteService, {
        local: localHandle, remote: port(remote, { bulkDocs }), remoteId, member,
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
        stopLocalTransfers: async () => {}, pauseP2P: async () => undefined,
    });
    const result = running.catch((error: unknown) => error);
    reservation = result;
    // A setup failure must surface before waiting on a page that will never start.
    await Promise.race([enteredPage.promise, running]);
    const closing = localOwner.close();
    try {
        expect(localHandle.close).not.toHaveBeenCalled();
    } finally {
        releasePage.resolve();
        await closing;
    }

    expect(await result).toMatchObject({ name: "AbortError" });
    expect(onCloseActiveReplication).toHaveBeenCalledOnce();
    expect(bulkDocs).toHaveBeenCalledOnce();
    const control = await readCouchDBGCControl(remote);
    expect(control).toMatchObject({ state: "deleting", pages: 2 });
    expect(await local.get(`_local/livesync-gc-plan:${control?.runId}:0`)).toMatchObject({ done: true });
    await expect(remote.get(id(100))).resolves.toBeDefined();
});

it("stops after an in-flight Metadata scan without starting protection collection or Chunk reads", async () => {
    const data = await fixture();
    const { local, remote } = data;
    await remote.put(leaf("h:orphan"));
    const entered = promiseWithResolvers<void>();
    const releaseScan = promiseWithResolvers<void>();
    const allDocs = vi.fn(async (options: PouchDB.Core.AllDocsOptions) => {
        const result = await remote.allDocs(options);
        if (options.endkey === "h:") {
            entered.resolve();
            await releaseScan.promise;
        }
        return result;
    });
    const releaseP2P = vi.fn(async () => {});
    const collectGCRetainedRefs = contributors();
    const context = {
        ...data,
        remote: port(remote, { allDocs }),
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
        stopLocalTransfers: async () => {},
        pauseP2P: async () => releaseP2P,
        collectGCRetainedRefs,
    };
    const abort = new AbortController();
    const running = runCouchDBGCCollection(context, abort.signal);
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await entered.promise;
    abort.abort();
    releaseScan.resolve();
    await rejected;

    expect(collectGCRetainedRefs).not.toHaveBeenCalled();
    expect(allDocs.mock.calls.map(([options]) => options.endkey)).toEqual(["h:", undefined]);
    expect(releaseP2P).toHaveBeenCalledOnce();
    const control = await readCouchDBGCControl(remote);
    expect(control?.state).toBe("preparing");
    expect((await readLocalGCPosition(local))?.activeRun?.runId).toBe(control?.runId);
    await expect(runCouchDBGCCollection(context, new AbortController().signal)).resolves.toEqual({ status: "skipped" });
    await expect(remote.get("h:orphan")).resolves.toMatchObject({ data: "h:orphan" });
});

it("repairs a Chunk referenced by a finite Push delivered just after the collector's quiet check", async () => {
    const { local, peer, remote, remoteId, member, peerMember } = await fixture();
    const chunk = await remote.put(leaf("h:late", "late Push content"));
    await peer.replicate.from(remote);
    await peer.put(note("late.md", "h:late"));

    const onPushError = vi.fn();
    const admittedControl = await readCouchDBGCControl(remote);
    const confirmation = await prepareGCConfirmedPush(peer, remote, remoteId, admittedControl?._rev, "pushOnly", onPushError);
    expect(confirmation).toBeDefined();
    const pushed = promiseWithResolvers<Awaited<ReturnType<typeof peer.replicate.to>>>();
    const finishPush = confirmation!.complete(pushed.promise);
    let checks = 0;
    const info = async () => {
        const snapshot = await remote.info();
        if (++checks === 2) {
            // The quiet-check read has completed, but B already had this finite Push in flight.
            pushed.resolve(await peer.replicate.to(remote, { filter: (doc) => doc._id === "late.md" }));
        }
        return snapshot;
    };

    await expect(runCouchDBGCCollection({
        local,
        remote: port(remote, { info }),
        remoteId,
        member,
        pinCodec: PASS_THROUGH_TEXT_CODEC, encrypted: false,
        collectGCRetainedRefs: contributors(),
        stopLocalTransfers: async () => {},
        pauseP2P: async () => undefined,
    }, new AbortController().signal)).resolves.toEqual({ status: "completed", generation: 1 });
    await finishPush;
    expect(onPushError).not.toHaveBeenCalled();
    expect(await readLocalGCPosition(peer)).toMatchObject({ lastConfirmedPushSeq: 0 });
    expect(await remote.get("late.md")).toMatchObject({ children: ["h:late"] });
    const tombstone = (await remote.allDocs({ keys: [chunk.id] })).rows[0].value;
    expect(await remote.get(chunk.id, { rev: tombstone.rev })).toMatchObject({ _deleted: true, gcGeneration: 1 });

    await expect(runCouchDBGCCatchUp({
        local: peer,
        remote,
        remoteId,
        member: peerMember,
        pauseP2P: async () => undefined,
        collectLocalNeededChunks: async () => (await scanLiveGCMetadata(peer)).chunks,
        runFinitePullOnly: () => peer.replicate.from(remote),
        invalidateChunkCache: () => {},
    })).resolves.toBe(true);
    expect(await readLocalGCPosition(peer)).toMatchObject({ lastAppliedGC: 1 });
    expect(await remote.get(chunk.id)).toMatchObject({ data: "late Push content" });
    expect(await peer.get(chunk.id)).toMatchObject({ data: "late Push content" });
});

it("reports both a collection failure and its transport-resumption failure", async () => {
    const data = await fixture();
    const primary = new Error("protection snapshot failed");
    const releasing = new Error("resume failed");
    const release = vi.fn().mockRejectedValue(releasing);
    await expect(runCouchDBGCCollection({
        ...data,
        encrypted: false,
        pinCodec: PASS_THROUGH_TEXT_CODEC,
        collectGCRetainedRefs: vi.fn().mockRejectedValue(primary),
        stopLocalTransfers: async () => {},
        pauseP2P: async () => release,
    }, new AbortController().signal)).rejects.toMatchObject({ errors: [primary, releasing] });
    expect(release).toHaveBeenCalledOnce();
    expect(await readCouchDBGCControl(data.remote)).toMatchObject({ state: "open", completedGeneration: 0 });
    expect((await readLocalGCPosition(data.local))?.activeRun).toBeUndefined();
});

it("keeps the applied generation and warns when peer transports cannot resume", async () => {
    const data = await fixture(1);
    const failure = new Error("peer transport could not start");
    const release = vi.fn(async () => {
        expect(await readLocalGCPosition(data.local)).toMatchObject({ lastAppliedGC: 1 });
        throw failure;
    });
    const log = vi.fn();
    await expect(runCouchDBGCCatchUp({
        ...data,
        log,
        collectLocalNeededChunks: async () => new Set<DocumentID>(),
        pauseP2P: async () => release,
        runFinitePullOnly: () => data.local.replicate.from(data.remote),
        invalidateChunkCache: () => {},
    })).resolves.toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("resume peer transports"), cause: failure }),
        LOG_LEVEL_NOTICE
    );
});

it("keeps the applied generation when post-Catch-up work and logging both fail", async () => {
    const data = await fixture(1);
    const failure = new Error("post-Catch-up maintenance failed");
    const log = vi.fn(() => { throw new Error("logging failed"); });
    await expect(runCouchDBGCCatchUp({
        ...data,
        log,
        collectLocalNeededChunks: async () => new Set<DocumentID>(),
        pauseP2P: async () => undefined,
        runFinitePullOnly: () => data.local.replicate.from(data.remote),
        invalidateChunkCache: () => {},
        afterGenerationApplied: vi.fn().mockRejectedValue(failure),
    })).resolves.toBe(true);
    expect(await readLocalGCPosition(data.local)).toMatchObject({ lastAppliedGC: 1 });
    expect(log).toHaveBeenCalledWith(failure, expect.any(Number));
});

it.each(["current", "generation-regressed", "applying-regressed", "removed-member", "wrong-database"] as const)(
    "does not begin a Catch-up with %s admission",
    async (reason) => {
        const data = await fixture();
        const { local, remote, member } = data;
        const position = (await readLocalGCPosition(local))!;
        if (reason === "generation-regressed") {
            await local.put({ ...position, lastAppliedGC: 1 });
        } else if (reason === "applying-regressed") {
            await local.put({ ...position, applyingGeneration: 1 });
        } else if (reason === "removed-member") {
            await remote.put({ ...(await readCouchDBGCControl(remote))!, members: [data.peerMember] });
        } else if (reason === "wrong-database") {
            await local.put({ ...position, databaseId: "foreign" });
        }

        const pull = vi.fn(() => local.replicate.from(remote));
        const release = vi.fn(async () => {});
        const catchUp = runCouchDBGCCatchUp({
            ...data,
            member,
            pauseP2P: async () => release,
            collectLocalNeededChunks: async () => new Set<DocumentID>(),
            runFinitePullOnly: pull,
            invalidateChunkCache: () => {},
        });
        if (reason === "current") {
            await expect(catchUp).resolves.toBe(false);
        } else {
            await expect(catchUp).rejects.toThrow(
                reason.endsWith("regressed") ? "regressed" : reason === "removed-member" ? "not enrolled" : "does not match"
            );
        }
        expect(pull).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledOnce();
    }
);

it.each([
    ["wrong-database", "collector database changed"],
    ["not-member", "not enrolled"],
    ["missing-reservation", "does not own"],
    ["limit", "generation limit"],
] as const)("leaves the control intact when collection admission is %s", async (reason, message) => {
    const data = await fixture();
    const { local, remote, member } = data;
    const control = (await readCouchDBGCControl(remote))!;
    if (reason === "not-member") {
        await remote.put({ ...control, members: [] });
    } else if (reason === "missing-reservation") {
        await remote.put({ ...control, state: "preparing", owner: member, runId: "unknown", targetGeneration: 1 });
    } else if (reason === "limit") {
        await remote.put({ ...control, completedGeneration: Number.MAX_SAFE_INTEGER });
        await local.put({ ...(await readLocalGCPosition(local))!, lastAppliedGC: Number.MAX_SAFE_INTEGER });
    }
    const before = await readCouchDBGCControl(remote);
    const collectGCRetainedRefs = contributors();
    await expect(runCouchDBGCCollection({
        ...data,
        member: reason === "wrong-database" ? { ...member, databaseId: "foreign" } : member,
        encrypted: false,
        pinCodec: PASS_THROUGH_TEXT_CODEC,
        collectGCRetainedRefs,
        stopLocalTransfers: async () => {},
        pauseP2P: async () => undefined,
    }, new AbortController().signal)).rejects.toThrow(message);
    expect(collectGCRetainedRefs).not.toHaveBeenCalled();
    expect(await readCouchDBGCControl(remote)).toEqual(before);
    expect((await readLocalGCPosition(local))?.activeRun).toBeUndefined();
});
