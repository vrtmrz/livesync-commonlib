import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import IdbAdapter from "pouchdb-adapter-idb";
import { DEFAULT_SETTINGS, type DocumentID, type EntryDoc } from "@lib/common/types";
import { encodeIdentity, readPouchIdentity } from "@lib/pouchdb/localDatabaseIdentity";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import { MemoryValueStore } from "@vrtmrz/value-store";
import { HeadlessServiceHub } from "../HeadlessServices";
import { DatabaseService } from "./DatabaseService";
import { DatabaseEventService } from "./DatabaseEventService";
import { ServiceContext } from "./ServiceBase";
import type { DatabaseInitialisationPurpose } from "./IService";

vi.mock("@lib/managers/LiveSyncManagers", () => ({
    LiveSyncManagers: class {
        changeManager = { restartWatch: vi.fn() };
        initialise = vi.fn(async () => undefined);
        teardownManagers = vi.fn(async () => undefined);
        prepareHashFunction = vi.fn(async () => undefined);
    },
}));

PouchDB.plugin(IdbAdapter);
class TestDatabaseService extends DatabaseService {}
class TestDatabaseEvents extends DatabaseEventService {}
afterEach(() => vi.restoreAllMocks());

describe("DatabaseService with the PouchDB 9 idb adapter", () => {
    it("reopens a deliberately closed native handle and keeps the document and revision", async () => {
        const context = new ServiceContext();
        const events = new TestDatabaseEvents(context);
        const vaultName = `connection-recovery-${crypto.randomUUID()}`;
        const nativeHandles: IDBDatabase[] = [];
        const nativeOpen = indexedDB.open.bind(indexedDB);
        vi.spyOn(indexedDB, "open").mockImplementation((...args) => {
            const request = nativeOpen(...args);
            request.addEventListener("success", () => nativeHandles.push(request.result));
            return request;
        });
        const service = new TestDatabaseService(context, {
            pouchDB: PouchDB,
            path: {} as never,
            vault: { getVaultName: () => vaultName } as never,
            setting: { currentSettings: () => DEFAULT_SETTINGS } as never,
            API: { addLog: vi.fn() } as never,
            databaseEvents: events,
            replicator: { onCloseActiveReplication: vi.fn(async () => true) } as never,
        });
        const observed = vi.fn(async () => true);
        service.onLocalDatabaseError.addHandler(observed);
        expect(await service.openDatabase()).toBe(true);
        const original = service.localDatabase;
        const document = { _id: "h:retained" as DocumentID, type: "leaf", data: "retained content" } as const;
        const pouch = original.localDatabase as typeof original.localDatabase & { id(): Promise<string> };
        const written = await pouch.put(document);
        const databaseId = await pouch.id();
        expect(await service.canReadCurrentDatabaseInfo()).toBe(true);
        expect(nativeHandles).toHaveLength(1);
        nativeHandles[0].close();
        try {
            await expect(original.localDatabase.get(document._id)).rejects.toMatchObject({ name: "InvalidStateError" });
            await expect(service.canReadCurrentDatabaseInfo()).rejects.toMatchObject({ name: "InvalidStateError" });
            expect(observed).not.toHaveBeenCalled();
            // Raw Pouch is not intercepted. The owner explicitly requests its usability check.
            expect(await service.reopenDatabase(original)).toBe(true);
            expect(nativeHandles).toHaveLength(2);
            expect(await (service.localDatabase.localDatabase as typeof pouch).id()).toBe(databaseId);
            expect(await service.localDatabase.localDatabase.get(document._id)).toMatchObject({
                ...document,
                _rev: written.rev,
            });
            expect(await service.canReadCurrentDatabaseInfo()).toBe(true);
        } finally {
            const name = service.localDatabaseDirect?.localDatabase?.name;
            await service.closeDatabase();
            if (name) await new PouchDB(name, { adapter: "idb" }).destroy();
        }
    });

    it("compares only the currently open physical database for diagnostics", async () => {
        const context = new ServiceContext();
        const settings = { ...DEFAULT_SETTINGS };
        const vaultName = `identity-report-${crypto.randomUUID()}`;
        const service = new TestDatabaseService(context, {
            pouchDB: PouchDB,
            path: {} as never,
            vault: { getVaultName: () => vaultName } as never,
            setting: { currentSettings: () => settings } as never,
            API: { addLog: vi.fn() } as never,
            databaseEvents: new TestDatabaseEvents(context),
            replicator: { onCloseActiveReplication: vi.fn(async () => true) } as never,
        });
        expect(await service.openDatabase()).toBe(true);
        const owner = service.localDatabase;
        const pouchName = owner.localDatabase.name;
        try {
            const observed = await owner.readFromDatabase(readPouchIdentity);
            if (!observed) throw new Error("Expected a readable Pouch identity");
            const readThrough = owner.readFromDatabase.bind(owner);
            const read = vi.spyOn(owner, "readFromDatabase");
            settings.localDatabaseIdentity = "malformed";
            expect(await service.compareSavedIdentity()).toBe("Unavailable");
            expect(read).not.toHaveBeenCalled();
            settings.localDatabaseIdentity = encodeIdentity(observed.name, observed.pouchId);
            expect(await service.compareSavedIdentity()).toBe("Full Matched");
            settings.localDatabaseIdentity = encodeIdentity(observed.name, "previous-id");
            expect(await service.compareSavedIdentity()).toBe("DB Name Matched");
            settings.localDatabaseIdentity = encodeIdentity("other-name", observed.pouchId);
            expect(await service.compareSavedIdentity()).toBe("No Match");
            read.mockRejectedValueOnce(new Error("retired"));
            expect(await service.compareSavedIdentity()).toBe("Unavailable");
            owner.isReady = false;
            read.mockClear();
            expect(await service.compareSavedIdentity()).toBe("Unavailable");
            expect(read).not.toHaveBeenCalled();
            // Chain the reopen inside the one-shot mock, immediately after the real read
            // scope has finished, then return the previous result. Replacement and the
            // unchanged logical use are asserted outside, since the comparison itself
            // catches errors from its read path.
            owner.isReady = true;
            settings.localDatabaseIdentity = encodeIdentity(observed.name, observed.pouchId);
            const useBeforeReplacement = service.readiness.capture();
            let replacement: boolean | undefined;
            const gatedRead = async <Result>(
                operation: (database: LiveSyncLocalDB["localDatabase"]) => Promise<Result>
            ): Promise<Result> => {
                const value = await readThrough(operation);
                replacement = await service.reopenDatabase(owner);
                return value;
            };
            read.mockImplementationOnce(gatedRead);
            expect(await service.compareSavedIdentity()).toBe("Unavailable");
            expect(replacement).toBe(true);
            expect(useBeforeReplacement.isCurrent()).toBe(true);
            expect(service.localDatabase).not.toBe(owner);
            expect(service.localDatabase.localDatabase.name).toBe(pouchName);
            // Logical retirement alone also discards the observation, with no await
            // between starting the read and stopping the gate.
            const retiredOwner = service.localDatabase;
            const late = service.compareSavedIdentity();
            service.readiness.stop();
            expect(retiredOwner.isReady).toBe(true);
            expect(await late).toBe("Unavailable");
            const open = vi.spyOn(service, "openDatabase");
            await service.closeDatabase();
            expect(await service.compareSavedIdentity()).toBe("Unavailable: closed");
            expect(open).not.toHaveBeenCalled();
        } finally {
            await service.closeDatabase();
            await new PouchDB(pouchName, { adapter: "idb" }).destroy();
        }
    });

    it("passes the Pouch recreated by a cold reset even when a queued ordinary open replaces it", async () => {
        const context = new ServiceContext();
        const events = new TestDatabaseEvents(context);
        const vaultName = `cold-reset-${crypto.randomUUID()}`;
        const service = new TestDatabaseService(context, {
            pouchDB: PouchDB,
            path: {} as never,
            vault: { getVaultName: () => vaultName } as never,
            setting: { currentSettings: () => DEFAULT_SETTINGS } as never,
            API: { addLog: vi.fn() } as never,
            databaseEvents: events,
            replicator: { onCloseActiveReplication: vi.fn(async () => true) } as never,
        });
        const openings: { purpose: DatabaseInitialisationPurpose; pouch: PouchDB.Database<EntryDoc> }[] = [];
        events.onDatabaseInitialisation.addHandler(async (owner, purpose) => {
            openings.push({ purpose, pouch: owner.localDatabase });
            return true;
        });
        let queuedOpen: Promise<boolean> | undefined;
        service.onDatabaseReset.addHandler(async () => {
            // An ordinary open queued during the reset still completes after it.
            queuedOpen = service.openDatabase();
            return true;
        });

        const onRecreated = vi.fn(async (pouch: PouchDB.Database<EntryDoc>) => {
            // The reset must release the lock before host completion can await this open.
            expect(await queuedOpen).toBe(true);
            expect(pouch).toBe(openings[1].pouch);
            expect(pouch).not.toBe(service.localDatabase.localDatabase);
        });

        try {
            await expect(service.resetDatabaseForCurrentSettings(onRecreated)).resolves.toBe(true);
            expect(onRecreated).toHaveBeenCalledOnce();
            expect(openings.map(({ purpose }) => purpose)).toEqual(["reset-target", "reset-target", "ordinary"]);
        } finally {
            await queuedOpen;
            await service.closeDatabase();
            if (openings[0]) await new PouchDB(openings[0].pouch.name, { adapter: "idb" }).destroy();
        }
    });

    it("does not open the database when the Hub event service vetoes initialisation", async () => {
        const hub = new HeadlessServiceHub(new ServiceContext(), {
            pouchDB: PouchDB,
            deviceValues: new MemoryValueStore(),
            databaseLifecycleMode: "direct-access",
        });
        hub.setting.settings = { ...DEFAULT_SETTINGS, useIndexedDBAdapter: false };
        vi.spyOn(hub.vault, "getVaultName").mockReturnValue(`hub-veto-${crypto.randomUUID()}`);
        const veto = vi.fn(async () => false);
        hub.databaseEvents.onDatabaseInitialisation.addHandler(veto);

        expect(await hub.database.openDatabase()).toBe(false);

        expect(veto).toHaveBeenCalledExactlyOnceWith(expect.anything(), "ordinary");
        expect(hub.database.isDatabaseReady()).toBe(false);
        expect(hub.database.localDatabaseDirect).toBeNull();
    });
});
