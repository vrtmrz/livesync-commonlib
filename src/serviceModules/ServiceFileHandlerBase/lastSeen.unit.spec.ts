import { describe, expect, it, vi } from "vitest";
import {
    DEFAULT_SETTINGS,
    EntryTypes,
    LOG_LEVEL_VERBOSE,
    type FilePathWithPrefix,
    type LoadedEntry,
    type MetaEntry,
} from "@lib/common/types";
import { ICHeader } from "@lib/common/models/fileaccess.const";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { FullScanModes, processFilePair } from "@lib/serviceFeatures/offlineScanner";
import { captureFileStatus, flushFileStatus, loadFileStatus } from "@lib/serviceFeatures/offlineScanner/fileStatus";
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

const path = "note.md" as FilePathWithPrefix;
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
        persisted: () => persisted,
    };
}

/** Attach a fresh store to a real handler context, as the plugin composition does. */
function fixtureWithStore(initial: Record<string, number>) {
    const f = createFileHandlerFixture();
    const s = createStore(initial);
    const ctx: FileHandlerContext = { ...f.ctx, lastSeenStore: s.store };
    /** Write scheduled records as the application does before it stops. */
    const persist = async () => {
        await flushFileStatus(captureFileStatus(s.store));
        return s.persisted();
    };
    return { ...f, ...s, ctx, persist };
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
        expect(await f.persist()).toEqual({ "keep.md": 300 });
        for (const [, value] of f.kvDB.set.mock.calls) expect(value).toMatchObject({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), restored)).toBe("update-storage");
    });

    // The retained record in the cases below is what makes them fail without the change: a map which was never
    // loaded is empty, so flushing it would write an empty object whether or not the path was forgotten.
    it("forgets a path whose deletion the database already represents", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        f.db.fetchEntryMeta.mockResolvedValue(makeMetaEntry(path, "2-deleted", { deleted: true }));

        await expect(deleteFileFromDBIfPresent(f.ctx, path)).resolves.toBe(true);

        expect(await f.persist()).toEqual({ "keep.md": 300 });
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
        expect(await f.persist()).toEqual({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), makeMetaEntry(sourcePath, "3-restored", { mtime: RESTORED }))).toBe(
            "update-storage"
        );
    });

    it("forgets a path after applying another device's deletion to storage", async () => {
        const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
        f.files.set(path, makeFile(path, "stale body\n", { mtime: SEEN }));
        const deletion = makeMetaEntry(path, "2-deleted", { deleted: true });

        await expect(applyDatabaseEntryToStorage(f.ctx, deletion, null, true)).resolves.toEqual({
            status: "completed",
        });

        expect(f.storage.deleteVaultItem).toHaveBeenCalledExactlyOnceWith(path);
        expect(await f.persist()).toEqual({ "keep.md": 300 });
        expect(await nextStartAction(f.persisted(), makeMetaEntry(path, "3-restored", { mtime: RESTORED }))).toBe(
            "update-storage"
        );
    });

    it("writes the remaining records itself, without waiting for a scan to flush them", async () => {
        vi.useFakeTimers();
        try {
            const f = fixtureWithStore({ [path]: SEEN, "keep.md": 300 });
            const file = makeFile(path, "displayed bytes", { mtime: SEEN });
            f.files.set(path, file);
            f.db.fetchEntry.mockResolvedValue(loaded(path, "2-current"));

            await expect(deleteFileFromDB(f.ctx, file)).resolves.toBe(true);
            await vi.runAllTimersAsync();

            expect(f.persisted()).toEqual({ "keep.md": 300 });
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps the record when a rename destination shares the comparison key", async () => {
        const f = fixtureWithStore({ "note.md": SEEN });

        await forgetLastSeen(f.ctx, ["Note.md" as FilePathWithPrefix], "note.md" as FilePathWithPrefix);

        expect(f.kvDB.get).not.toHaveBeenCalled();
        expect(f.kvDB.set).not.toHaveBeenCalled();
    });

    it("leaves internal file paths to their own features", async () => {
        const internalPath = `${ICHeader}.obsidian/app.json` as FilePathWithPrefix;
        const f = fixtureWithStore({ [internalPath]: SEEN });

        await forgetLastSeen(f.ctx, [internalPath]);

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
