import { afterEach, beforeEach, describe, expect, it } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { DEFAULT_SETTINGS, type EntryDoc, type ObsidianLiveSyncSettings } from "@lib/common/types.ts";
import { createServiceContext } from "@lib/services/base/ServiceBase.ts";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "./LiveSyncLocalDB.ts";

PouchDB.plugin(MemoryAdapter);

describe("Chunk ID generation after settings changes", () => {
    let localDB: LiveSyncLocalDB;
    let settings: ObsidianLiveSyncSettings;
    let sequence = 0;
    const piece = "helloWorld";

    beforeEach(async () => {
        const name = `chunk-id-${++sequence}`;
        settings = { ...DEFAULT_SETTINGS, hashAlg: "xxhash64", encrypt: false };
        localDB = new LiveSyncLocalDB(name, {
            services: {
                context: createServiceContext(),
                API: { addLog() {} },
                setting: { currentSettings: () => settings },
                database: { createPouchDBInstance: () => new PouchDB<EntryDoc>(name, { adapter: "memory" }) },
                databaseEvents: {
                    onDatabaseInitialisation: async () => true,
                    onDatabaseHasReady: async () => true,
                    onCloseDatabase: async () => true,
                    onUnloadDatabase: async () => true,
                },
                replicator: { onCloseActiveReplication: async () => true },
            },
        } as unknown as LiveSyncLocalDBEnv);
        expect(await localDB.initializeDatabase()).toBe(true);
    });

    afterEach(async () => {
        const name = localDB.dbname;
        await localDB.close();
        await new PouchDB(name, { adapter: "memory" }).destroy();
    });

    it.each([false, true])("uses the refreshed algorithm for writes (cached: %s)", async (cached) => {
        const { entryManager, chunkManager } = localDB.managers;
        const original = await entryManager.prepareChunk(piece);
        expect(original.id).toBe("h:37me21jj44pcc");
        if (cached) chunkManager.cacheChunk({ _id: original.id, type: "leaf", data: piece });

        settings.hashAlg = "xxhash32";
        await localDB._prepareHashFunctions();

        expect(await localDB.managers.hashManager.computeHash(piece)).toBe("1n069eb");
        expect((await entryManager.prepareChunk(piece)).id).toBe("h:1n069eb");
        expect(entryManager.hashManager).toBe(localDB.managers.hashManager);
        expect(await localDB.computeChunkID(piece)).toBe("h:1n069eb");
    });

    it("computes the ID from content even when a cached document associates it with another ID", async () => {
        const { entryManager, chunkManager } = localDB.managers;
        const other = await entryManager.prepareChunk("other");
        chunkManager.cacheChunk({ _id: other.id, type: "leaf", data: piece });
        expect((await entryManager.prepareChunk(piece)).id).toBe(other.id);
        expect(await localDB.computeChunkID(piece)).toBe("h:37me21jj44pcc");
    });

    it("waits for the selected algorithm when refreshSettings starts initialisation", async () => {
        settings.hashAlg = "xxhash32";
        localDB.refreshSettings();
        const hash = localDB.managers.hashManager.computeHash(piece);
        const id = localDB.computeChunkID(piece);
        const prepared = localDB.managers.entryManager.prepareChunk(piece);
        await expect(hash).resolves.toBe("1n069eb");
        await expect(id).resolves.toBe("h:1n069eb");
        await expect(prepared).resolves.toMatchObject({ id: "h:1n069eb" });
    });
});
