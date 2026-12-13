import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB";
import { LiveSyncLocalDB as LiveSyncLocalDBClass } from "@lib/pouchdb/LiveSyncLocalDB";
import { ServiceContext } from "./ServiceBase";
import { DatabaseService } from "./DatabaseService";
import { SuffixDatabaseName } from "@lib/common/models/shared.const.ts";
import { InjectableDatabaseEventService } from "@lib/services/implements/injectable/InjectableDatabaseEventService";
import { promiseWithResolvers } from "octagonal-wheels/promises";

class TestDatabaseService extends DatabaseService {
    setActiveDatabase(database: LiveSyncLocalDB | null) {
        this._localDatabase = database;
    }
}

function recreatedPouch(name = "vault-current"): LiveSyncLocalDB["localDatabase"] {
    return { name } as LiveSyncLocalDB["localDatabase"];
}

function localDatabase(name: string, resetResult = true) {
    return {
        dbname: name,
        stopReads: vi.fn(),
        readFromDatabase<T>(read: (pouch: LiveSyncLocalDB["localDatabase"]) => Promise<T>): Promise<T> {
            return read((this as unknown as LiveSyncLocalDB).localDatabase);
        },
        close: vi.fn(async () => undefined),
        onunload: vi.fn(),
        recreateDatabase: vi.fn(async () => (resetResult ? recreatedPouch(name) : (false as const))),
    } as unknown as LiveSyncLocalDB;
}

function createDatabaseService(
    getVaultName = () => "vault-current",
    databaseEvents = new InjectableDatabaseEventService(new ServiceContext())
) {
    return new TestDatabaseService(new ServiceContext(), {
        pouchDB: vi.fn() as never,
        path: {} as never,
        vault: {
            getVaultName,
        } as never,
        setting: {
            currentSettings: vi.fn(() => ({ useIndexedDBAdapter: false })),
        } as never,
        API: { addLog: vi.fn() } as never,
        databaseEvents,
        replicator: { onCloseActiveReplication: vi.fn(async () => true) } as never,
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("DatabaseService active database ownership", () => {
    it("does not retain an active database whose physical readiness was rejected", async () => {
        const service = createDatabaseService();
        const initialise = vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase").mockResolvedValueOnce(false);

        await expect(service.openDatabase()).resolves.toBe(false);

        expect(initialise).toHaveBeenCalledOnce();
        expect(service.localDatabaseDirect).toBeNull();
        expect(service.isDatabaseReady()).toBe(false);
    });

    it("does not retain an active database whose physical initialisation threw", async () => {
        const error = new Error("physical initialisation failed");
        const service = createDatabaseService();
        vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase").mockRejectedValueOnce(error);

        await expect(service.openDatabase()).rejects.toBe(error);

        expect(service.localDatabaseDirect).toBeNull();
        expect(service.isDatabaseReady()).toBe(false);
    });
});

describe("DatabaseService reset ownership", () => {
    it("returns false without opening a database or announcing a reset when none is selected", async () => {
        const service = createDatabaseService();
        const completed = vi.fn(async () => true);
        service.onDatabaseReset.addHandler(completed);
        const recreate = vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase");

        await expect(service.resetDatabase()).resolves.toBe(false);
        await expect(service.resetDatabase({ cancelPendingUse: true })).resolves.toBe(false);

        expect(service.localDatabaseDirect).toBeNull();
        expect(recreate).not.toHaveBeenCalled();
        expect(completed).not.toHaveBeenCalled();
    });

    it("does not reset a replacement selected while the reset waits for the lifecycle lock", async () => {
        const service = createDatabaseService();
        let finish!: () => void;
        const gate = new Promise<boolean>((resolve) => {
            finish = () => resolve(true);
        });
        const initialise = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase")
            .mockImplementationOnce(() => gate)
            .mockResolvedValue(true);
        vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue(undefined);
        const reset = vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase").mockResolvedValue(recreatedPouch());
        const first = service.openDatabase();
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledOnce());
        const next = service.openDatabase();
        const pendingReset = service.resetDatabase();
        finish();
        await first;
        await next;
        await expect(pendingReset).resolves.toBe(false);
        expect(reset).not.toHaveBeenCalled();
    });

    it("selects the settings-derived database before resetting it and leaves the previous store intact", async () => {
        const service = createDatabaseService();
        const previous = localDatabase("vault-previous");
        service.setActiveDatabase(previous);
        const recreate = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase")
            .mockResolvedValue(recreatedPouch());

        await expect(service.resetDatabaseForCurrentSettings()).resolves.toBe(true);

        expect(previous.close).toHaveBeenCalledOnce();
        expect(previous.recreateDatabase).not.toHaveBeenCalled();
        expect(recreate).toHaveBeenCalledOnce();
        expect(recreate.mock.contexts[0]).toBe(service.localDatabase);
        expect(service.localDatabase.dbname).toBe("vault-current");
    });

    it("does not reopen an already selected active database", async () => {
        const service = createDatabaseService();
        const selected = localDatabase("vault-current");
        service.setActiveDatabase(selected);
        const initialise = vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase");

        await expect(service.resetDatabaseForCurrentSettings()).resolves.toBe(true);

        expect(initialise).not.toHaveBeenCalled();
        expect(selected.close).not.toHaveBeenCalled();
        expect(selected.recreateDatabase).toHaveBeenCalledOnce();
    });

    it("stops when the settings-derived database cannot be opened", async () => {
        const service = createDatabaseService();
        const previous = localDatabase("vault-previous");
        service.setActiveDatabase(previous);
        vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase").mockResolvedValue(false);
        vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
        const afterReset = vi.fn(async () => true);
        const onRecreated = vi.fn(async () => {});
        service.onDatabaseReset.addHandler(afterReset);

        await expect(service.resetDatabaseForCurrentSettings(onRecreated)).resolves.toBe(false);

        expect(previous.recreateDatabase).not.toHaveBeenCalled();
        expect(afterReset).not.toHaveBeenCalled();
        expect(onRecreated).not.toHaveBeenCalled();
        expect(service.localDatabaseDirect).toBeNull();
    });

    it("does not reset a settings selection superseded while it waits for the lock", async () => {
        const getVaultName = vi.fn(() => "vault-previous");
        const service = createDatabaseService(getVaultName);
        const openingAllowed = promiseWithResolvers<boolean>();
        const initialise = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase")
            .mockImplementationOnce(() => openingAllowed.promise);
        vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
        const recreate = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase")
            .mockResolvedValue(recreatedPouch());
        const opening = service.openDatabase();
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledOnce());

        getVaultName.mockReturnValue("requested-target");
        const reset = service.resetDatabaseForCurrentSettings();
        getVaultName.mockReturnValue("new-target");
        openingAllowed.resolve(true);
        await opening;

        await expect(reset).resolves.toBe(false);
        expect(recreate).not.toHaveBeenCalled();
        expect(service.localDatabase.dbname).toBe("vault-previous");
    });

    it("runs completion handlers only after a successful reset", async () => {
        const service = createDatabaseService();
        const completion = vi.fn(async () => true);
        service.onDatabaseReset.addHandler(completion);
        const rejected = localDatabase("vault-current", false);
        service.setActiveDatabase(rejected);

        await expect(service.resetDatabase()).resolves.toBe(false);
        expect(completion).not.toHaveBeenCalled();
        expect(rejected.close).toHaveBeenCalledOnce();
        expect(service.localDatabaseDirect).toBeNull();

        service.setActiveDatabase(localDatabase("vault-current"));
        await expect(service.resetDatabase()).resolves.toBe(true);
        expect(completion).toHaveBeenCalledOnce();
    });

    it("reports a failed post-reset dependency as a reset failure", async () => {
        const service = createDatabaseService();
        const reset = localDatabase("vault-current");
        service.setActiveDatabase(reset);
        service.onDatabaseReset.addHandler(async () => false);

        await expect(service.resetDatabase()).resolves.toBe(false);

        expect(reset.close).toHaveBeenCalledOnce();
        expect(service.localDatabaseDirect).toBeNull();
    });

    it("discards the active database before propagating a reset error", async () => {
        const error = new Error("reset failed");
        const service = createDatabaseService();
        const reset = localDatabase("vault-current");
        vi.spyOn(reset, "recreateDatabase").mockRejectedValueOnce(error);
        service.setActiveDatabase(reset);

        await expect(service.resetDatabase()).rejects.toBe(error);

        expect(reset.close).toHaveBeenCalledOnce();
        expect(service.localDatabaseDirect).toBeNull();
    });
});

describe("DatabaseService connection lifetime", () => {
    it("serialises two opens until initialisation and the preceding close have settled", async () => {
        const service = createDatabaseService();
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        const initialised: LiveSyncLocalDB[] = [];
        vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase").mockImplementation(async function () {
            initialised.push(this);
            if (initialised.length === 1) await pending;
            this.isReady = true;
            return true;
        });
        const close = vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
        const first = service.openDatabase();
        const second = service.openDatabase();
        try {
            await vi.waitFor(() => expect(initialised.length).toBeGreaterThan(0));
            await Promise.resolve();
            expect(initialised).toHaveLength(1);
            expect(close).not.toHaveBeenCalled();
        } finally {
            release();
        }
        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);
        expect(initialised).toHaveLength(2);
        expect(close).toHaveBeenCalledOnce();
        expect(service.localDatabaseDirect).toBe(initialised[1]);
    });

    it("does not create a database just to check a missing or unready connection", async () => {
        const service = createDatabaseService();
        const open = vi.spyOn(service, "openDatabase");
        await expect(service.canReadCurrentDatabaseInfo()).resolves.toBe(false);
        const unready = localDatabase("vault-current");
        Object.assign(unready, { isReady: false, localDatabase: { info: vi.fn() } });
        service.setActiveDatabase(unready);
        await expect(service.canReadCurrentDatabaseInfo()).resolves.toBe(false);
        expect(unready.localDatabase.info).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
    });

    it.each(["idb", "indexeddb"])("checks the existing %s instance and retains the original error", async (adapter) => {
        const service = createDatabaseService();
        const error = new DOMException("The database connection is closing.", "InvalidStateError");
        const info = vi.fn().mockResolvedValueOnce({ adapter }).mockRejectedValueOnce(error);
        const active = localDatabase("vault-current");
        Object.assign(active, { isReady: true, localDatabase: { info } });
        service.setActiveDatabase(active);
        await expect(service.canReadCurrentDatabaseInfo()).resolves.toBe(true);
        await expect(service.canReadCurrentDatabaseInfo()).rejects.toBe(error);
        expect(service.localDatabaseDirect).toBe(active);
        expect(active.close).not.toHaveBeenCalled();
    });

    it("reopens a failed lifetime once when duplicate recovery requests are queued", async () => {
        const service = createDatabaseService();
        const initialise = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase")
            .mockImplementation(async function () {
                this.isReady = true;
                return true;
            });
        const close = vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue(undefined);
        await service.openDatabase();
        const active = service.localDatabase;
        active.isReady = false;
        initialise.mockClear();
        await expect(Promise.all([service.reopenDatabase(active), service.reopenDatabase(active)])).resolves.toEqual([
            true,
            false,
        ]);
        expect(close).toHaveBeenCalledOnce();
        expect(initialise).toHaveBeenCalledOnce();
    });

    it("does not reopen a retired database after an explicit close", async () => {
        const service = createDatabaseService();
        const active = localDatabase("vault-current");
        service.setActiveDatabase(active);
        await service.closeDatabase();
        await expect(service.reopenDatabase(active)).resolves.toBe(false);
        expect(service.localDatabaseDirect).toBeNull();
        expect(active.close).toHaveBeenCalledOnce();
    });
});

describe("DatabaseService readiness for use", () => {
    const ready = { ready: true, value: true };
    const unavailable = { ready: false };

    function mockPhysicalOpen() {
        return vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase").mockImplementation(async function () {
            this.isReady = true;
            return true;
        });
    }

    function readyDatabaseService() {
        const service = createDatabaseService();
        const active = localDatabase("vault-current");
        Object.assign(active, { isReady: true, localDatabase: { info: vi.fn(async () => ({})) } });
        service.setActiveDatabase(active);
        return service;
    }

    it("holds consumers through a fresh foreground check after a second hide", async () => {
        const service = readyDatabaseService();
        const control = service.readiness;
        const use = control.capture();
        await expect(use.runWhenReady(() => true)).resolves.toEqual(ready);

        control.hold();
        const operation = vi.fn(() => true);
        const waiting = use.runWhenReady(operation);
        await Promise.resolve();
        expect(operation).not.toHaveBeenCalled();

        const previousCheck = promiseWithResolvers<boolean>();
        const previous = vi.fn((isCurrent: () => boolean) => {
            expect(isCurrent()).toBe(true);
            return previousCheck.promise;
        });
        const firstResume = control.resume(previous);
        expect(previous).toHaveBeenCalledOnce();
        control.hold();
        await expect(firstResume).resolves.toBe(false);
        expect(previous.mock.lastCall?.[0]()).toBe(false);
        expect(control.capture()).toBe(use);

        const currentCheck = promiseWithResolvers<boolean>();
        const current = vi.fn(() => currentCheck.promise);
        const secondResume = control.resume(current);
        expect(control.resume(current)).toBe(secondResume);
        expect(current).toHaveBeenCalledOnce();
        previousCheck.resolve(true);
        await Promise.resolve();
        expect(operation).not.toHaveBeenCalled();
        currentCheck.resolve(true);
        await expect(waiting).resolves.toEqual(ready);
        await expect(secondResume).resolves.toBe(true);
        expect(service.localDatabase.localDatabase.info).not.toHaveBeenCalled();
    });

    it("shares an initial open with foreground and scan consumers without another inspection", async () => {
        const service = createDatabaseService();
        const initialisation = promiseWithResolvers<boolean>();
        const initialise = mockPhysicalOpen().mockImplementationOnce(async function () {
            this.isReady = true;
            return await initialisation.promise;
        });
        const control = service.readiness;
        const use = control.capture();
        control.hold();
        const operation = vi.fn(() => true);
        const waiting = use.runWhenReady(operation);
        const opening = service.openDatabase();
        const check = vi.fn(async () => true);
        const resuming = control.resume(check);
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledOnce());
        expect(control.capture()).toBe(use);
        expect(service.isDatabaseReady()).toBe(true);
        expect(check).not.toHaveBeenCalled();
        expect(operation).not.toHaveBeenCalled();
        initialisation.resolve(true);
        await expect(Promise.all([opening, resuming, waiting])).resolves.toEqual([true, true, ready]);
        expect(initialise).toHaveBeenCalledOnce();
        expect(check).not.toHaveBeenCalled();
    });

    it("shares a reset with foreground and scan consumers without another inspection", async () => {
        const service = readyDatabaseService();
        const control = service.readiness;
        const released = promiseWithResolvers<LiveSyncLocalDB["localDatabase"]>();
        vi.spyOn(service.localDatabase, "recreateDatabase").mockImplementation(() => released.promise);
        control.hold();
        const resetting = service.resetDatabase();
        const check = vi.fn(async () => true);
        const resuming = control.resume(check);
        const operation = vi.fn(() => true);
        const waiting = control.capture().runWhenReady(operation);

        await Promise.resolve();
        expect(check).not.toHaveBeenCalled();
        expect(operation).not.toHaveBeenCalled();
        released.resolve(recreatedPouch());
        await expect(Promise.all([resetting, resuming, waiting])).resolves.toEqual([true, true, ready]);
        expect(check).not.toHaveBeenCalled();
    });

    it("releases consumers of a pending open before a manual deletion can acquire the database lock", async () => {
        const service = createDatabaseService();
        const openingAllowed = promiseWithResolvers<boolean>();
        const initialise = mockPhysicalOpen().mockImplementationOnce(async function () {
            this.isReady = true;
            return await openingAllowed.promise;
        });
        const reset = vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase").mockResolvedValue(recreatedPouch());
        const opening = service.openDatabase();
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledOnce());

        const control = service.readiness;
        const use = control.capture();
        const operation = vi.fn(() => true);
        const openingWait = use.runWhenReady(operation);
        control.hold();
        const hiddenWait = use.runWhenReady(operation);
        const resumeWait = control.resume(async () => true);
        const settled = vi.fn();
        void Promise.all([openingWait, hiddenWait, resumeWait]).then(settled);

        const deleting = service.resetDatabase({ cancelPendingUse: true });
        try {
            expect(use.isCurrent()).toBe(true);
            await vi.waitFor(() => expect(settled).toHaveBeenCalledWith([unavailable, unavailable, false]));
            expect(operation).not.toHaveBeenCalled();
            expect(reset).not.toHaveBeenCalled();
        } finally {
            openingAllowed.resolve(true);
            await Promise.all([opening, deleting]);
        }
        expect(reset).toHaveBeenCalledOnce();
        await expect(deleting).resolves.toBe(true);
        expect(use.isCurrent()).toBe(false);
        await expect(control.capture().runWhenReady(() => true)).resolves.toEqual(ready);
    });

    it.each([false, true])("keeps the replacement usable after a stale deletion (hidden: %s)", async (hidden) => {
        const service = createDatabaseService();
        const initialisation = promiseWithResolvers<boolean>();
        const initialise = mockPhysicalOpen().mockImplementationOnce(async function () {
            this.isReady = true;
            return await initialisation.promise;
        });
        vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
        const physicalReset = vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase");
        const firstOpen = service.openDatabase();
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledOnce());
        const oldOwner = service.localDatabase;
        const nextOpen = service.openDatabase();
        const control = service.readiness;
        if (hidden) {
            control.hold();
        }
        const use = control.capture();
        const oldWait = use.runWhenReady(() => true);
        const deleting = service.resetDatabase({ cancelPendingUse: true });

        initialisation.resolve(true);
        await expect(Promise.all([oldWait, firstOpen, nextOpen, deleting])).resolves.toEqual([
            unavailable,
            true,
            true,
            false,
        ]);
        expect(physicalReset).not.toHaveBeenCalled();
        expect(service.localDatabase).not.toBe(oldOwner);
        expect(control.capture()).toBe(use);
        const replacementWait = use.runWhenReady(() => true);
        if (hidden) {
            const settled = vi.fn();
            void replacementWait.then(settled);
            await Promise.resolve();
            expect(settled).not.toHaveBeenCalled();
            await expect(control.resume(async () => true)).resolves.toBe(true);
        }
        await expect(replacementWait).resolves.toEqual(ready);
    });

    it("lets a queued open clear the close request when manual deletion loses its owner", async () => {
        const service = createDatabaseService();
        const previous = localDatabase("previous-vault");
        service.setActiveDatabase(previous);
        mockPhysicalOpen();
        const released = promiseWithResolvers<void>();
        const closePrevious = vi.spyOn(previous, "close").mockImplementation(() => released.promise);
        const resetReplacement = vi
            .spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase")
            .mockResolvedValue(recreatedPouch());
        const closing = service.closeDatabase();
        await vi.waitFor(() => expect(closePrevious).toHaveBeenCalledOnce());
        const opening = service.openDatabase();
        const use = service.readiness.capture();
        const deleting = service.resetDatabase({ cancelPendingUse: true });

        expect(use.isCurrent()).toBe(true);
        released.resolve();
        await closing;
        await expect(opening).resolves.toBe(true);
        await expect(deleting).resolves.toBe(false);
        expect(previous.recreateDatabase).not.toHaveBeenCalled();
        expect(resetReplacement).not.toHaveBeenCalled();
        expect(service.localDatabase).not.toBe(previous);
        expect(service.readiness.capture()).toBe(use);
        await expect(use.runWhenReady(() => true)).resolves.toEqual(ready);
    });

    it("unblocks existing waiters as unavailable after foreground check failure, until a new successful check", async () => {
        const service = readyDatabaseService();
        const control = service.readiness;
        const use = control.capture();
        control.hold();
        const waiting = use.runWhenReady(() => true);
        await expect(control.resume(async () => false)).resolves.toBe(false);
        await expect(waiting).resolves.toEqual(unavailable);
        await expect(use.runWhenReady(() => true)).resolves.toEqual(unavailable);
        expect(service.isDatabaseReady()).toBe(true);
        await expect(control.resume(async () => true)).resolves.toBe(true);
        await expect(use.runWhenReady(() => true)).resolves.toEqual(ready);
    });

    it("keeps the logical handle and the hold during a physical recovery reopen", async () => {
        const prepareForRecovery = vi.fn(async () => true);
        const databaseEvents = new InjectableDatabaseEventService(new ServiceContext());
        databaseEvents.onBeforeDatabaseRecovery.addHandler(prepareForRecovery);
        const service = createDatabaseService(undefined, databaseEvents);
        const initialise = mockPhysicalOpen();
        vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
        await service.openDatabase();
        const owner = service.localDatabase;
        const control = service.readiness;
        const use = control.capture();
        const allowResume = promiseWithResolvers<boolean>();
        const resuming = control.resume(async (isCurrent) => {
            const reopened = await service.reopenDatabase(owner, { prepareForRecovery: false, isCurrent });
            const allowed = await allowResume.promise;
            return reopened && allowed;
        });
        const operation = vi.fn(() => true);
        const waiting = use.runWhenReady(operation);
        await vi.waitFor(() => expect(initialise).toHaveBeenCalledTimes(2));
        expect(control.capture()).toBe(use);
        expect(operation).not.toHaveBeenCalled();
        expect(service.localDatabase).not.toBe(owner);
        expect(prepareForRecovery).not.toHaveBeenCalled();
        allowResume.resolve(true);
        await expect(Promise.all([resuming, waiting])).resolves.toEqual([true, ready]);
    });

    it.each(["close", "reset", "switch", "stop"] as const)(
        "retires waits immediately on explicit %s",
        async (transition) => {
            const service = createDatabaseService();
            mockPhysicalOpen();
            vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue();
            vi.spyOn(LiveSyncLocalDBClass.prototype, "onunload").mockImplementation(() => {});
            vi.spyOn(LiveSyncLocalDBClass.prototype, "recreateDatabase").mockResolvedValue(recreatedPouch());
            await service.openDatabase();
            const control = service.readiness;
            const use = control.capture();
            const operation = promiseWithResolvers<boolean>();
            const admitted = use.runWhenReady(() => operation.promise);
            const checked = promiseWithResolvers<boolean>();
            const check = vi.fn(async () => await checked.promise);
            const resuming = control.resume(check);
            const waiting = use.runWhenReady(() => true);

            const action = {
                close: () => service.closeDatabase(),
                reset: () => service.resetDatabase(),
                switch: () => service.openDatabase(),
                stop: () => control.stop(),
            }[transition]();
            expect(use.isCurrent()).toBe(false);
            expect(control.capture()).not.toBe(use);
            await expect(waiting).resolves.toEqual(unavailable);
            await expect(resuming).resolves.toBe(false);
            checked.resolve(true);
            await action;
            operation.resolve(true);
            await expect(admitted).resolves.toEqual(ready);
            const remainsOpen = transition === "reset" || transition === "switch";
            await expect(control.capture().runWhenReady(() => true)).resolves.toEqual(
                remainsOpen ? ready : unavailable
            );
            if (transition === "stop") {
                expect(service.isDatabaseReady()).toBe(true);
            }
        }
    );
});

it("rejects recovery when the selected database changes while work drains", async () => {
    let useIndexedDBAdapter = false;
    const pouchDB = vi.fn(function (name: string, options: { adapter?: string }) {
        return { name, adapter: options.adapter ?? "idb" };
    });
    const context = new ServiceContext();
    const databaseEvents = new InjectableDatabaseEventService(context);
    databaseEvents.onBeforeDatabaseRecovery.addHandler(async () => {
        useIndexedDBAdapter = true;
        return true;
    });
    const service = new TestDatabaseService(context, {
        pouchDB: pouchDB as never,
        path: {} as never,
        vault: { getVaultName: () => "vault-current" } as never,
        setting: { currentSettings: () => ({ useIndexedDBAdapter }) } as never,
        API: { addLog: vi.fn() } as never,
        databaseEvents,
        replicator: { onCloseActiveReplication: vi.fn(async () => true) } as never,
    });
    vi.spyOn(LiveSyncLocalDBClass.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(LiveSyncLocalDBClass.prototype, "initializeDatabase").mockImplementation(async function () {
        const runtime = (
            this as unknown as { runtimeOptions: { createPouchDBInstance?: typeof service.createPouchDBInstance } }
        ).runtimeOptions;
        const create =
            runtime.createPouchDBInstance ??
            this.env.services.database.createPouchDBInstance.bind(this.env.services.database);
        this.localDatabase = create(this.dbname + SuffixDatabaseName);
        this.isReady = true;
        return true;
    });
    await service.openDatabase();
    const originalName = (service.localDatabase.localDatabase as unknown as { name: string }).name;
    const active = service.localDatabase;
    await expect(service.reopenDatabase(active)).resolves.toBe(false);
    expect(service.localDatabase).toBe(active);
    expect((service.localDatabase.localDatabase as unknown as { name: string }).name).toBe(originalName);
    expect((service.localDatabase.localDatabase as unknown as { adapter: string }).adapter).toBe("idb");
});
