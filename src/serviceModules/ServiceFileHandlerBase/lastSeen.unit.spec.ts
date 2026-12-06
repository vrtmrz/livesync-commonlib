import { describe, expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import {
    DEFAULT_SETTINGS,
    EntryTypes,
    LOG_LEVEL_VERBOSE,
    type FilePath,
    type FilePathWithPrefix,
    type LoadedEntry,
    type MetaEntry,
    type UXInternalFileInfoStub,
} from "@lib/common/types";
import { ICHeader, ICXHeader, PSCHeader } from "@lib/common/models/fileaccess.const";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { FullScanModes, processFilePair } from "@lib/serviceFeatures/offlineScanner";
import {
    captureFileStatus,
    clearOfflineScannerLastSeen,
    flushFileStatus,
    forgetFileMTime,
    forgetOfflineScannerLastSeen,
    getFileMTimeFromMap,
    loadFileStatus,
    rememberFileMTime,
} from "@lib/serviceFeatures/offlineScanner/fileStatus";
import {
    createFileHandlerFixture,
    makeFile,
    makeFileStub,
    makeMetaEntry,
} from "../../../_tools/fixtures/file-handler-context";
import { createFileHandlerContext, type FileHandlerContext, type ServiceFileHandlerDependencies } from "./context";
import { deleteFileFromDB, deleteFileFromDBIfPresent } from "./deletion";
import { forgetLastSeen } from "./lastSeen";
import { applyDatabaseEntryToStorage } from "./reflection";
import { renameFileInDBCore } from "./renaming";
import { storeFileToDB } from "./saving";

const path = "note.md" as FilePath;
const SEEN = 5_000_000;
const RESTORED = 1_000_000;

/** A key-value store holding last-seen records which persist between application runs. */
function createStore(initial: Record<string, number>) {
    let persisted = { ...initial };
    const kvDB = {
        get: vi.fn(async () => ({ ...persisted })),
        set: vi.fn(async (_key: string, value: Record<string, number>) => {
            persisted = { ...value };
        }),
    };
    return {
        store: { kvDB } as unknown as NonNullable<ServiceFileHandlerDependencies["keyValueDB"]>,
        kvDB,
        /** The stored records. Nothing is flushed first, so a removal which was not written stays visible. */
        persisted: () => persisted,
    };
}

/** Attach a fresh store to a real handler context, as the plugin composition does. */
function fixtureWithStore(initial: Record<string, number>) {
    const f = createFileHandlerFixture();
    const s = createStore(initial);
    const ctx: FileHandlerContext = { ...f.ctx, lastSeenStore: s.store };
    return { ...f, ...s, ctx };
}

function loaded(entryPath: FilePathWithPrefix, revision: string): LoadedEntry {
    return { ...makeMetaEntry(entryPath, revision), data: "database bytes", datatype: EntryTypes.NOTE_PLAIN };
}

/** Run the next start's newer-wins decision for a database-only entry against the persisted records. */
async function nextStartAction(persisted: Record<string, number>, doc: MetaEntry) {
    const { store } = createStore(persisted);
    await loadFileStatus(captureFileStatus(store));
    const fileHandler = {
        deleteFileFromDB: vi.fn(async () => true),
        reflectDatabaseEntry: vi.fn(async () => ({ status: "completed" as const })),
    };
    const host = {
        services: {
            context: createServiceContext(),
            setting: { currentSettings: () => ({ ...DEFAULT_SETTINGS }) },
            vault: { isFileSizeTooLarge: () => false },
            path: { getPath: (entry: MetaEntry) => entry.path },
            keyValueDB: store,
        },
        serviceModules: { fileHandler, storageAccess: {} },
    } as any;
    await processFilePair(host, vi.fn(), { file: undefined, doc }, { mode: FullScanModes.NEWER_WINS });
    if (fileHandler.deleteFileFromDB.mock.calls.length > 0) return "delete-db";
    if (fileHandler.reflectDatabaseEntry.mock.calls.length > 0) return "update-storage";
    return "none";
}

// The retained record in the cases below shows that the stored map was loaded before the remaining records were
// written. Each case reads the store as it is left, without flushing, so it fails when the removal is not written.
describe("last-seen records during ordinary file handling", () => {
    it("forgets a deleted path, so a restoration with an old time is restored rather than deleted", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        const file = makeFile(path, "displayed bytes", { mtime: SEEN });
        f.files.set(path, file);
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));
        const restored = makeMetaEntry(path, "3-restored", { mtime: RESTORED });

        // Without the patch the stale record turns the restoration into a deletion.
        expect(await nextStartAction(f.persisted(), restored)).toBe("delete-db");

        await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);

        // The map was not loaded yet: the other stored record survives every write.
        expect(f.persisted()).toEqual({ "keep.md": 300 });
        for (const [, value] of f.kvDB.set.mock.calls) expect(value).toMatchObject({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), restored)).toBe("update-storage");
    });

    it("forgets a path whose deletion the database already represents", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        f.db.fetchEntryMeta.mockResolvedValue(makeMetaEntry(path, "2-deleted", { deleted: true }));

        await expect(deleteFileFromDBIfPresent(f.ctx, path)).resolves.toBe(true);

        expect(f.persisted()).toEqual({ "keep.md": 300 });
    });

    it("forgets a path when a storage deletion event removes its live database entry", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        // The file has already left storage, as it has when the deletion event is handled.
        f.db.fetchEntryMeta.mockResolvedValue(makeMetaEntry(path, "2-current"));
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

        await expect(deleteFileFromDBIfPresent(f.ctx, path)).resolves.toBe(true);

        expect(f.db.delete).toHaveBeenCalledExactlyOnceWith(path);
        expect(f.persisted()).toEqual({ "keep.md": 300 });
    });

    it("keeps the record when the database refuses the deletion, so a later scan can still record it", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        f.db.fetchEntryMeta.mockResolvedValue(makeMetaEntry(path, "2-current"));
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));
        f.db.delete.mockResolvedValue(false);

        await expect(deleteFileFromDBIfPresent(f.ctx, path)).resolves.toBe(false);

        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(await nextStartAction(f.persisted(), makeMetaEntry(path, "2-current", { mtime: RESTORED }))).toBe(
            "delete-db"
        );
    });

    it("forgets the source of a completed rename without recording the destination", async () => {
        const sourcePath = "old.md" as FilePathWithPrefix;
        const targetPath = "new.md" as FilePathWithPrefix;
        const f = fixtureWithStore({ [sourcePath]: SEEN, "keep.md": 300 });
        f.files.set(targetPath, makeFile(targetPath, "renamed content", { mtime: SEEN }));
        f.db.fetchEntryMeta.mockImplementation(async (target) =>
            (typeof target === "string" ? target : target.path) === sourcePath
                ? makeMetaEntry(sourcePath, "2-source")
                : false
        );

        await expect(renameFileInDBCore(f.ctx, makeFileStub(targetPath), sourcePath)).resolves.toBe(true);

        expect(f.db.delete).toHaveBeenCalledExactlyOnceWith(sourcePath);
        expect(f.persisted()).toEqual({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), makeMetaEntry(sourcePath, "3-restored", { mtime: RESTORED }))).toBe(
            "update-storage"
        );
    });

    it("keeps the source record when the rename is refused", async () => {
        const sourcePath = "old.md" as FilePathWithPrefix;
        const targetPath = "new.md" as FilePathWithPrefix;
        const f = fixtureWithStore({ [sourcePath]: SEEN, "keep.md": 300 });
        f.files.set(targetPath, makeFile(targetPath, "renamed content", { mtime: SEEN }));
        // A live entry already occupies the destination, so the source stays in the database.
        f.db.fetchEntryMeta.mockImplementation(async (target) =>
            makeMetaEntry((typeof target === "string" ? target : target.path) as FilePathWithPrefix, "2-current")
        );

        await expect(renameFileInDBCore(f.ctx, makeFileStub(targetPath), sourcePath)).resolves.toBe(false);

        expect(f.db.delete).not.toHaveBeenCalled();
        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
    });

    it("forgets a path after applying another device's deletion to storage", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        f.files.set(path, makeFile(path, "stale body\n", { mtime: SEEN }));
        const deletion = makeMetaEntry(path, "2-deleted", { deleted: true });

        await expect(applyDatabaseEntryToStorage(f.ctx, deletion, null, true)).resolves.toEqual({
            status: "completed",
        });

        expect(f.storage.deleteVaultItem).toHaveBeenCalledExactlyOnceWith(path);
        expect(f.persisted()).toEqual({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), makeMetaEntry(path, "3-restored", { mtime: RESTORED }))).toBe(
            "update-storage"
        );
    });

    it("forgets every spelling which another device's deletion removed from storage", async () => {
        // A host path service which composes Unicode derives one document ID from both forms, while version 0
        // comparison keys keep the forms apart. Earlier scans can have recorded either spelling.
        const incomingPath = "Caf\u00e9.md" as FilePathWithPrefix;
        const storedPath = incomingPath.normalize("NFD") as FilePathWithPrefix;
        const f = fixtureWithStore({ [storedPath]: SEEN, [incomingPath]: SEEN, "keep.md": 300 });
        f.setting.currentSettings.mockReturnValue({
            ...DEFAULT_SETTINGS,
            handleFilenameCaseSensitive: true,
            pathNormalizationVersion: 0,
        });
        f.path.path2id.mockImplementation(async (value) => String(value).normalize("NFC") as never);
        const stored = makeFile(storedPath, "stale body\n", { mtime: SEEN });
        f.files.set(storedPath, stored);
        // The file system resolves the incoming spelling to the stored file.
        f.storage.getStub.mockImplementation(async (requested) =>
            f.files.has(storedPath) && String(requested).normalize("NFD") === storedPath
                ? { name: stored.name, path: stored.path, stat: stored.stat }
                : null
        );
        f.storage.deleteVaultItem.mockImplementation(async () => {
            f.files.delete(storedPath);
        });
        const deletion = makeMetaEntry(incomingPath, "2-deleted", { deleted: true });

        await expect(applyDatabaseEntryToStorage(f.ctx, deletion, null, true)).resolves.toEqual({
            status: "completed",
        });

        expect(f.storage.deleteVaultItem).toHaveBeenCalledExactlyOnceWith(incomingPath);
        expect(f.persisted()).toEqual({ "keep.md": 300 });
    });

    it("forgets a path when another device's deletion finds the file already absent", async () => {
        // The record of a file which left storage while the application was not running outlives the file until a
        // scan handles the path.
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        const deletion = makeMetaEntry(path, "2-deleted", { deleted: true });

        await expect(applyDatabaseEntryToStorage(f.ctx, deletion, null, true)).resolves.toEqual({
            status: "completed",
        });

        expect(f.storage.deleteVaultItem).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), makeMetaEntry(path, "3-restored", { mtime: RESTORED }))).toBe(
            "update-storage"
        );
    });

    it("writes the remaining records before the deletion returns, without a scheduled save", async () => {
        vi.useFakeTimers();
        try {
            const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
            const file = makeFile(path, "displayed bytes", { mtime: SEEN });
            f.files.set(path, file);
            f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

            await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);

            // No timer has run: the application may stop at once without losing the removal.
            expect(f.persisted()).toEqual({ "keep.md": 300 });
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        { change: "adds upper case", sourcePath: "note.md", targetPath: "Note.md" },
        { change: "removes upper case", sourcePath: "Note.md", targetPath: "note.md" },
    ] as { change: string; sourcePath: FilePathWithPrefix; targetPath: FilePathWithPrefix }[])(
        "keeps the record when a rename only $change",
        async ({ sourcePath, targetPath }) => {
            // Filename case is not significant by default, so an earlier scan recorded the file under the
            // comparison key which both spellings share, and both spellings derive one document ID.
            const f = fixtureWithStore({ "note.md": SEEN, "keep.md": 300 });
            f.path.path2id.mockImplementation(async (value) => String(value).toLowerCase() as never);
            f.files.set(targetPath, makeFile(targetPath, "renamed content", { mtime: SEEN }));

            await expect(
                renameFileInDBCore(f.ctx, makeFileStub(targetPath, { mtime: SEEN }), sourcePath)
            ).resolves.toBe(true);

            // The file is still in storage under the new spelling, so its record remains.
            expect(f.db.delete).not.toHaveBeenCalled();
            expect(f.kvDB.get).not.toHaveBeenCalled();
            expect(f.kvDB.set).not.toHaveBeenCalled();
            expect(f.persisted()).toEqual({ "note.md": SEEN, "keep.md": 300 });
            // A later scan can therefore still record the deletion of the renamed file.
            expect(
                await nextStartAction(f.persisted(), makeMetaEntry(targetPath, "3-renamed", { mtime: RESTORED }))
            ).toBe("delete-db");
        }
    );

    it.each([
        { namespace: "internal", prefix: ICHeader },
        { namespace: "customisation", prefix: ICXHeader },
        { namespace: "plug-in storage", prefix: PSCHeader },
    ])("leaves $namespace paths to their own features", async ({ prefix }) => {
        const namespacedPath = `${prefix}.obsidian/app.json` as FilePathWithPrefix;
        const f = fixtureWithStore({ [namespacedPath]: SEEN });

        await forgetLastSeen(f.ctx, [namespacedPath]);

        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
    });

    it("leaves the path of a deleted internal file observation to its own feature", async () => {
        // The storage path of an internal observation carries no namespace prefix.
        const internalPath = ".obsidian/app.json" as FilePathWithPrefix;
        const f = fixtureWithStore({ [internalPath]: SEEN });
        const info: UXInternalFileInfoStub = {
            name: "app.json",
            path: internalPath,
            isInternal: true,
            stat: undefined,
        };

        await expect(deleteFileFromDBIfPresent(f.ctx, info)).resolves.toBe(true);

        expect(f.db.fetchEntryMeta).toHaveBeenCalledExactlyOnceWith(`${ICHeader}${internalPath}`, undefined, true);
        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
    });

    it("keeps the record of an ordinary path when a namespaced path of another feature is deleted", async () => {
        const f = fixtureWithStore({ [path]: SEEN });

        // The namespaced path names an internal file. Without its prefix it would be the ordinary path.
        await expect(deleteFileFromDBIfPresent(f.ctx, `${ICHeader}${path}` as FilePath)).resolves.toBe(true);

        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
    });

    it("neither creates nor advances a record when saving, so an offline deletion is still restored", async () => {
        const otherPath = "other.md" as FilePathWithPrefix;
        const f = fixtureWithStore({ [path]: RESTORED });
        f.files.set(path, makeFile(path, "edited body", { mtime: SEEN }));
        f.files.set(otherPath, makeFile(otherPath, "new body", { mtime: SEEN }));

        await expect(storeFileToDB(f.ctx, f.files.get(path)!)).resolves.toBe(true);
        await expect(storeFileToDB(f.ctx, f.files.get(otherPath)!)).resolves.toBe(true);

        expect(f.db.storeWithBaseRevision).toHaveBeenCalledTimes(2);
        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(f.persisted()).toEqual({ [path]: RESTORED });
        // As in the original behaviour, a file saved while running and deleted while stopped is restored.
        expect(await nextStartAction(f.persisted(), makeMetaEntry(path, "2-stored", { mtime: SEEN }))).toBe(
            "update-storage"
        );
    });

    it("keeps the deletion result and writes nothing when the records cannot be read", async () => {
        const f = fixtureWithStore({ [path]: SEEN });
        f.kvDB.get.mockRejectedValue(new Error("store unavailable"));
        const file = makeFile(path, "displayed bytes");
        f.files.set(path, file);
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

        await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);

        expect(f.kvDB.set).not.toHaveBeenCalled();
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining(path), LOG_LEVEL_VERBOSE);
    });

    it("keeps the deletion result when the remaining records cannot be written", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        const failure = new Error("store is full");
        f.kvDB.set.mockRejectedValue(failure);
        const file = makeFile(path, "displayed bytes");
        f.files.set(path, file);
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

        await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);

        expect(f.kvDB.set).toHaveBeenCalledOnce();
        expect(f.log).toHaveBeenCalledWith(expect.stringContaining(path), LOG_LEVEL_VERBOSE);
        expect(f.log).toHaveBeenCalledWith(failure, LOG_LEVEL_VERBOSE);
        // The removal stays in memory, so a later write carries it.
        expect(getFileMTimeFromMap(captureFileStatus(f.store), path)).toBeUndefined();
    });

    it("writes the removal before a scan loads the records when the first write failed", async () => {
        vi.useFakeTimers();
        try {
            const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
            f.kvDB.set.mockRejectedValueOnce(new Error("store is busy"));
            const file = makeFile(path, "displayed bytes");
            f.files.set(path, file);
            f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));
            await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);
            expect(f.persisted()).toEqual({ [path]: SEEN, "keep.md": 300 });

            // The next scan loads the records. The pending save is written first, so the stored record is gone.
            const status = captureFileStatus(f.store);
            await loadFileStatus(status);

            expect(f.persisted()).toEqual({ "keep.md": 300 });
            expect(getFileMTimeFromMap(status, path)).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it("does nothing when the host does not supply the store", async () => {
        const f = createFileHandlerFixture();
        const { store, kvDB } = createStore({ [path]: SEEN });
        const services = { setting: f.setting, path: f.path, vault: f.vault, conflict: f.conflict };
        expect(createFileHandlerContext({ ...services, keyValueDB: store } as any, f.host).lastSeenStore).toBe(store);
        expect(f.ctx.lastSeenStore).toBeUndefined();
        const file = makeFile(path, "displayed bytes");
        f.files.set(path, file);
        f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

        await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);

        expect(kvDB.get).not.toHaveBeenCalled();
        expect(kvDB.set).not.toHaveBeenCalled();
    });
});

describe("forgetOfflineScannerLastSeen", () => {
    const settings = { ...DEFAULT_SETTINGS };

    it("keeps a path forgotten when a scan starts loading the records meanwhile", async () => {
        const s = createStore({ [path]: SEEN, "keep.md": 300 });
        const status = captureFileStatus(s.store);

        const forgetting = forgetOfflineScannerLastSeen(s.store, settings, [path]);
        // A scan reloads the stored map as its first step.
        const loading = loadFileStatus(status);

        await expect(forgetting).resolves.toBe(true);
        await loading;
        expect(getFileMTimeFromMap(status, path)).toBeUndefined();
        expect(s.persisted()).toEqual({ "keep.md": 300 });
    });

    it("keeps an observation made in this session before the stored records were loaded", async () => {
        const s = createStore({ [path]: SEEN, "observed.md": 100, "keep.md": 300 });
        // A standalone pair records what it sees without loading the stored map.
        rememberFileMTime(captureFileStatus(s.store), "observed.md", 900);

        await expect(forgetOfflineScannerLastSeen(s.store, settings, [path])).resolves.toBe(true);

        expect(s.persisted()).toEqual({ "observed.md": 900, "keep.md": 300 });
    });

    it("writes nothing when no record of the paths exists", async () => {
        const s = createStore({ "keep.md": 300 });

        await expect(forgetOfflineScannerLastSeen(s.store, settings, [path])).resolves.toBe(false);

        expect(s.kvDB.set).not.toHaveBeenCalled();
    });

    it("writes nothing to a store which was replaced while waiting for the persistence lock", async () => {
        const original = createStore({ [path]: SEEN, "keep.md": 300 });
        const replacement = createStore({ "replacement.md": 400 });
        const reading = promiseWithResolvers<void>();
        original.kvDB.get.mockImplementationOnce(async () => {
            await reading.promise;
            return { ...original.persisted() };
        });
        const store = { kvDB: original.kvDB };

        // The load holds the persistence lock while the removal waits with the store it captured.
        const loading = loadFileStatus(captureFileStatus(store as never));
        const forgetting = forgetOfflineScannerLastSeen(store as never, settings, [path]);
        store.kvDB = replacement.kvDB;
        reading.resolve();

        await loading;
        await expect(forgetting).resolves.toBe(false);
        expect(original.kvDB.set).not.toHaveBeenCalled();
        expect(replacement.kvDB.get).not.toHaveBeenCalled();
        expect(replacement.kvDB.set).not.toHaveBeenCalled();
    });

    describe("a removal which could not be written", () => {
        // The cases which the fourteenth independent review reproduced. In each, the store keeps the record after the
        // removal failed, and something reads the stored map before a write carries the removal.
        const failingTwice = () => {
            const s = createStore({ [path]: SEEN, "other.md": 200, "keep.md": 300 });
            s.kvDB.set
                .mockRejectedValueOnce(new Error("store is busy"))
                .mockRejectedValueOnce(new Error("store is still busy"));
            return s;
        };

        it("stays out of a load which was already waiting for the persistence lock", async () => {
            vi.useFakeTimers();
            try {
                const s = createStore({ [path]: SEEN, "keep.md": 300 });
                const status = captureFileStatus(s.store);
                await loadFileStatus(status);
                const failing = promiseWithResolvers<void>();
                s.kvDB.set.mockImplementationOnce(() => failing.promise);

                const forgetting = forgetOfflineScannerLastSeen(s.store, settings, [path], vi.fn());
                // A scan starts while the removal is being written. No save is pending, so it waits to read.
                const loading = loadFileStatus(status);
                failing.reject(new Error("store is busy"));
                await expect(forgetting).rejects.toThrow("store is busy");
                await loading;

                expect(getFileMTimeFromMap(status, path)).toBeUndefined();
                // The save which the failed removal scheduled writes it.
                await vi.advanceTimersByTimeAsync(1000);
                expect(s.persisted()).toEqual({ "keep.md": 300 });
            } finally {
                vi.useRealTimers();
            }
        });

        it("stays out of later loads when the scheduled save fails as well", async () => {
            vi.useFakeTimers();
            try {
                const s = failingTwice();
                const log = vi.fn();
                await expect(forgetOfflineScannerLastSeen(s.store, settings, [path], log)).rejects.toThrow();
                await vi.advanceTimersByTimeAsync(1000);
                expect(log).toHaveBeenCalledOnce();

                const status = captureFileStatus(s.store);
                await loadFileStatus(status);
                expect(getFileMTimeFromMap(status, path)).toBeUndefined();
                await flushFileStatus(status);

                expect(s.persisted()).toEqual({ "other.md": 200, "keep.md": 300 });
            } finally {
                vi.useRealTimers();
            }
        });

        it("stays out of later loads when an identity repair cancels the scheduled save and cannot write", async () => {
            vi.useFakeTimers();
            try {
                const s = failingTwice();
                await expect(forgetOfflineScannerLastSeen(s.store, settings, [path], vi.fn())).rejects.toThrow();
                const host = {
                    services: { setting: { currentSettings: () => settings }, keyValueDB: s.store },
                } as unknown as Parameters<typeof clearOfflineScannerLastSeen>[0];
                await expect(clearOfflineScannerLastSeen(host, "other.md" as FilePathWithPrefix)).rejects.toThrow();

                const status = captureFileStatus(s.store);
                await loadFileStatus(status);
                await flushFileStatus(status);

                expect(s.persisted()).toEqual({ "other.md": 200, "keep.md": 300 });
            } finally {
                vi.useRealTimers();
            }
        });

        it("stays out of the next load when a load could not write the pending save", async () => {
            vi.useFakeTimers();
            try {
                const s = failingTwice();
                await expect(forgetOfflineScannerLastSeen(s.store, settings, [path], vi.fn())).rejects.toThrow();
                const status = captureFileStatus(s.store);
                // This load writes the pending save first, which fails, so the load fails.
                await expect(loadFileStatus(status)).rejects.toThrow("store is still busy");

                await loadFileStatus(status);
                await flushFileStatus(status);

                expect(s.persisted()).toEqual({ "other.md": 200, "keep.md": 300 });
            } finally {
                vi.useRealTimers();
            }
        });

        it("stays out of the next load when the records could not be read", async () => {
            const s = createStore({ [path]: SEEN, "keep.md": 300 });
            s.kvDB.get.mockRejectedValueOnce(new Error("store unavailable"));
            await expect(forgetOfflineScannerLastSeen(s.store, settings, [path])).rejects.toThrow();
            expect(s.kvDB.set).not.toHaveBeenCalled();

            const status = captureFileStatus(s.store);
            await loadFileStatus(status);
            expect(getFileMTimeFromMap(status, path)).toBeUndefined();
            await flushFileStatus(status);

            expect(s.persisted()).toEqual({ "keep.md": 300 });
        });

        it("keeps a record which another operation removed from memory out of a later load", async () => {
            const s = createStore({ [path]: SEEN, "keep.md": 300 });
            const status = captureFileStatus(s.store);
            await loadFileStatus(status);
            // Another operation, such as a restoration, has removed the record from memory and not written yet.
            forgetFileMTime(status, path);

            await expect(forgetOfflineScannerLastSeen(s.store, settings, [path])).resolves.toBe(false);
            expect(s.kvDB.set).not.toHaveBeenCalled();
            // That operation could not write, and a later load reads the store.
            await loadFileStatus(status);
            expect(getFileMTimeFromMap(status, path)).toBeUndefined();
            await flushFileStatus(status);

            expect(s.persisted()).toEqual({ "keep.md": 300 });
        });

        it("no longer holds a path out once a write carried its removal", async () => {
            const s = createStore({ [path]: SEEN, "keep.md": 300 });
            s.kvDB.set.mockRejectedValueOnce(new Error("store is busy"));
            await expect(forgetOfflineScannerLastSeen(s.store, settings, [path], vi.fn())).rejects.toThrow();
            const status = captureFileStatus(s.store);
            await flushFileStatus(status);
            expect(s.persisted()).toEqual({ "keep.md": 300 });

            // The file comes back and a scan records it. A later load keeps that record.
            rememberFileMTime(status, path, 7_000_000);
            await flushFileStatus(status);
            await loadFileStatus(status);

            expect(getFileMTimeFromMap(status, path)).toBe(7_000_000);
        });
    });

    it("writes nothing to a store which was replaced while its records were read", async () => {
        const original = createStore({ [path]: SEEN, "keep.md": 300 });
        const replacement = createStore({ "replacement.md": 400 });
        const store = { kvDB: original.kvDB };
        original.kvDB.get.mockImplementationOnce(async () => {
            store.kvDB = replacement.kvDB;
            return { ...original.persisted() };
        });

        await expect(forgetOfflineScannerLastSeen(store as never, settings, [path])).resolves.toBe(false);

        expect(original.kvDB.set).not.toHaveBeenCalled();
        expect(replacement.kvDB.get).not.toHaveBeenCalled();
        expect(replacement.kvDB.set).not.toHaveBeenCalled();
    });
});
