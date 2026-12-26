import { afterEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import {
    DEFAULT_SETTINGS,
    LOG_LEVEL_NOTICE,
    type EntryDoc,
    type FileEventItem,
    type FilePath,
    type FilePathWithPrefix,
    type UXFileInfo,
    type UXFileInfoStub,
    type UXFolderInfo,
} from "@lib/common/types";
import { compareMTime, createTextBlob, isDocContentSame, readContent } from "@lib/common/utils";
import { createLiveSyncEventHub } from "@lib/hub/hub";
import type { FileReflectionProvenanceRecord } from "@lib/interfaces/FileReflectionProvenance";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@lib/pouchdb/LiveSyncLocalDB";
import {
    ServiceDatabaseFileAccessBase,
    type ServiceDatabaseFileAccessDependencies,
} from "@lib/serviceModules/ServiceDatabaseFileAccessBase";
import {
    ServiceFileHandlerBase,
    type ServiceFileHandlerDependencies,
} from "@lib/serviceModules/ServiceFileHandlerBase";

import { StorageEventManagerBase, type FileEventItemSentinel } from "@lib/managers/StorageEventManager";
import { StorageAccessManager } from "@lib/managers/StorageProcessingManager";
import { FileProcessingService } from "@lib/services/base/FileProcessingService";
import { createServiceContext } from "@lib/services/base/ServiceBase";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import type { IStorageEventManagerAdapter, PendingStorageEventStore } from "@lib/managers/adapters";
import { EVENT_FILE_SAVED } from "@lib/events/coreEvents";
import type { StorageEventManagerBaseDependencies } from "@lib/managers/StorageEventManager";

PouchDB.plugin(MemoryAdapter);

const sourcePath = "Folder/Old.md" as FilePath;
const targetPath = "Folder/New.md" as FilePath;
let nextDatabase = 0;
const disposers: Array<() => Promise<void>> = [];

class TestFileHandler extends ServiceFileHandlerBase {}

type ProcessFileEvent = (item: FileEventItem) => Promise<boolean>;

function makeFile(path: FilePathWithPrefix, body: string, mtime = 1_000): UXFileInfo {
    return {
        name: path.split("/").pop() ?? path,
        path,
        stat: { type: "file", ctime: 1_000, mtime, size: new Blob([body]).size },
        body: createTextBlob(body),
    } as UXFileInfo;
}

function makeStub(file: UXFileInfo): UXFileInfoStub {
    const { body: _body, ...stub } = file;
    return stub as UXFileInfoStub;
}

function makeRestoredRename(file: UXFileInfo, oldPath: FilePathWithPrefix): FileEventItem {
    return {
        type: "RENAME",
        key: "rename:" + oldPath + "->" + file.path,
        args: { file: makeStub(file), oldPath },
        restoredFromPreviousRuntime: true,
    };
}

function makeDeleteEvent(file: UXFileInfo, restored: boolean): FileEventItem {
    return {
        type: "DELETE",
        key: "delete:" + file.path,
        args: { file: makeStub(file) },
        ...(restored ? { restoredFromPreviousRuntime: true } : {}),
    };
}

async function createFixture(caseSensitive = false) {
    const name = "rename-replay-" + (++nextDatabase);
    const db = new PouchDB<EntryDoc>(name, { adapter: "memory", revs_limit: 1_000, auto_compaction: false });
    const provenance = new Map<FilePathWithPrefix, FileReflectionProvenanceRecord>();
    const storage = new Map<FilePathWithPrefix, UXFileInfo>();
    const settings = { ...DEFAULT_SETTINGS, isConfigured: true, batchSave: false, useOnlyLocalChunk: true, writeDocumentsIfConflicted: false };
    const setting = { currentSettings: () => settings };
    const path2id = async (path: string) => (caseSensitive ? path : path.toLowerCase());
    const pathService = {
        path2id,
        id2path: (id: string, entry?: { path?: string }) => entry?.path ?? id,
        getPath: (entry: { path: FilePathWithPrefix }) => entry.path,
        compareFileFreshness: (file: UXFileInfo, entry: { mtime: number }) =>
            compareMTime(file.stat.mtime, entry.mtime),
        markChangesAreSame: vi.fn(),
    };
    const events = createLiveSyncEventHub();
    const API = { addLog: vi.fn() };
    const localDatabase = new LiveSyncLocalDB(name, {
        services: {
            API,
            setting,
            path: pathService,
            context: { events },
            database: { createPouchDBInstance: () => db },
            databaseEvents: {
                onDatabaseInitialisation: async () => true,
                onDatabaseHasReady: async () => true,
                onCloseDatabase: async () => true,
                onUnloadDatabase: async () => true,
            },
            replicator: { onCloseActiveReplication: async () => true },
        },
    } as unknown as LiveSyncLocalDBEnv);

    try {
        expect(await localDatabase.initializeDatabase()).toBe(true);
        const storageAccess = {
            normalisePath: (path: string) => path,
            getStub: async (path: string) => {
                const file = storage.get(path as FilePathWithPrefix);
                return file ? makeStub(file) : null;
            },
            getFileStub: async (path: string) => {
                const file = storage.get(path as FilePathWithPrefix);
                return file ? makeStub(file) : null;
            },
            readStubContent: vi.fn(async (file: UXFileInfoStub) => {
                const current = storage.get(file.path);
                if (!current) throw new Error("Storage file is absent: " + file.path);
                return current;
            }),
            ensureDir: async () => true,
            writeFileAuto: vi.fn(async (path: string, body: string, times: { mtime: number }) => {
                storage.set(path as FilePathWithPrefix, makeFile(path as FilePathWithPrefix, body, times.mtime));
                return true;
            }),
            stat: async (path: string) => storage.get(path as FilePathWithPrefix)?.stat,
            touched: async () => {},
            triggerFileEvent: vi.fn(),
        };
        let processFileEvent: ProcessFileEvent | undefined;
        const services = {
            API,
            path: pathService,
            setting,
            context: { events },
            events,
            database: { localDatabase },
            vault: { isTargetFile: async () => true, isFileSizeTooLarge: () => false },
            storageAccess,
            conflict: { reportConflictStatus: vi.fn(), queueCheckFor: vi.fn(), queueCheckForIfOpen: vi.fn() },
            fileReflectionProvenance: {
                get: async (key: FilePathWithPrefix) => provenance.get(key),
                set: async (key: FilePathWithPrefix, value: FileReflectionProvenanceRecord) => {
                    provenance.set(key, value);
                },
                delete: async (key: FilePathWithPrefix) => {
                    provenance.delete(key);
                },
            },
            fileProcessing: new FileProcessingService(createServiceContext({ events })),
            replication: { processSynchroniseResult: { addHandler: vi.fn() } },
        } as unknown as ServiceFileHandlerDependencies & ServiceDatabaseFileAccessDependencies;
        const access = new ServiceDatabaseFileAccessBase(services);
        services.databaseFileAccess = access;
        vi.spyOn(services.fileProcessing.processFileEvent, "addHandler").mockImplementation((handler) => {
            processFileEvent = handler as ProcessFileEvent;
            return () => {};
        });
        const handler = new TestFileHandler(services);
        if (!processFileEvent) throw new Error("File event handler was not registered");

        let disposed = false;
        const dispose = async () => {
            if (disposed) return;
            disposed = true;
            localDatabase.offRemoteChunkFetchedHandler?.();
            await localDatabase.managers.teardownManagers();
            await db.destroy();
        };
        disposers.push(dispose);
        return { access, db, handler, processFileEvent, provenance, storage, storageAccess, services, settings, API };
    } catch (error) {
        localDatabase.offRemoteChunkFetchedHandler?.();
        await localDatabase.managers.teardownManagers();
        await db.destroy();
        throw error;
    }
}

async function seedEntry(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    path: FilePathWithPrefix,
    body: string
): Promise<UXFileInfo> {
    const file = makeFile(path, body);
    const revision = await fixture.access.storeWithBaseRevision(file, undefined, true);
    if (revision === false) throw new Error("Could not seed " + path);
    fixture.provenance.set(path, { revision, observedStorageMtime: file.stat.mtime });
    return file;
}

async function requireMeta(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    path: FilePathWithPrefix
) {
    const meta = await fixture.access.fetchEntryMeta(path, undefined, true);
    if (!meta) throw new Error("Could not retrieve Metadata for " + path);
    return meta;
}

async function expectDatabaseBody(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    path: FilePathWithPrefix,
    body: string
) {
    const entry = await fixture.access.fetchEntry(path, undefined, true, true);
    if (!entry) throw new Error("Could not retrieve file content for " + path);
    await expect(isDocContentSame(readContent(entry), body)).resolves.toBe(true);
}

afterEach(async () => {
    await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

describe("displayed revision deletion with PouchDB (#1424)", () => {
    it.each(["DELETE", "RENAME"] as const)(
        "branches %s from the displayed parent and retains an unseen edit",
        async (type) => {
            const fixture = await createFixture();
            fixture.settings.deleteMetadataOfDeletedFiles = true;
            const old = await seedEntry(fixture, sourcePath, "displayed");
            const parent = (await requireMeta(fixture, sourcePath))._rev!;
            const remote = await fixture.access.storeWithBaseRevision(
                makeFile(sourcePath, "remote", 30_000),
                parent,
                true
            );
            if (!remote) throw new Error("Failed to store the unseen revision");
            const moved = makeFile(targetPath, "edited", 40_000);
            const event = type === "DELETE" ? makeDeleteEvent(old, false) : runtimeEvent("RENAME", moved);
            if (type === "RENAME") {
                fixture.storage.set(targetPath, moved);
                event.args.oldPath = sourcePath;
            }
            await expect(fixture.processFileEvent(event)).resolves.toBe(true);
            if (type === "RENAME") await expectDatabaseBody(fixture, targetPath, "edited");
            const winner = await requireMeta(fixture, sourcePath);
            const leaves = [winner._rev!, ...(await fixture.access.readConflictedRevs(sourcePath))];
            expect(leaves).toContain(remote);
            expect(leaves).toHaveLength(2);
            const live = await fixture.access.readEntry(sourcePath, remote, true, true);
            expect(live && (await isDocContentSame(readContent(live), "remote"))).toBe(true);
            const tombstone = await fixture.db.get(winner._id, {
                rev: leaves.find((rev) => rev !== remote),
                revs: true,
            });
            expect(tombstone).toMatchObject({
                deleted: true,
                _revisions: { start: 2, ids: [expect.any(String), parent.slice(2)] },
            });
            expect(fixture.provenance.has(sourcePath)).toBe(false);
            expect(fixture.services.conflict.queueCheckFor).toHaveBeenCalled();
        }
    );

    it("refuses a guarded deletion of a conflicted winner and permits an explicit branch discard", async () => {
        const fixture = await createFixture();
        await seedEntry(fixture, sourcePath, "original");
        const base = (await requireMeta(fixture, sourcePath))._rev!;
        await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "first"), base, true);
        await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "second"), base, true);
        const winner = (await requireMeta(fixture, sourcePath))._rev!;
        const conflicts = await fixture.access.readConflictedRevs(sourcePath);
        expect(conflicts).toHaveLength(1);
        const before = (await fixture.db.info()).update_seq;

        const saved = vi.fn();
        fixture.services.events.onEvent(EVENT_FILE_SAVED, saved);
        await expect(fixture.access.deleteIfCurrent(sourcePath, winner)).resolves.toBe(false);
        expect((await fixture.db.info()).update_seq).toBe(before);
        expect(saved).not.toHaveBeenCalled();
        await expect(fixture.handler.deleteRevisionFromDB(sourcePath, conflicts[0])).resolves.toBe(true);
        expect((await requireMeta(fixture, sourcePath))._rev).toBe(winner);
        expect(await fixture.access.readConflictedRevs(sourcePath)).toEqual([]);
    });

    it("signals a guarded deletion only after a successful database write", async () => {
        const fixture = await createFixture();
        await seedEntry(fixture, sourcePath, "original");
        const revision = (await requireMeta(fixture, sourcePath))._rev!;
        const saved = vi.fn();
        fixture.services.events.onEvent(EVENT_FILE_SAVED, saved);
        vi.spyOn(fixture.services.database.localDatabase, "deleteDBEntryIfCurrent")
            .mockRejectedValueOnce(new Error("write failed"));
        await expect(fixture.access.deleteIfCurrent(sourcePath, revision)).resolves.toBe(false);
        expect(saved).not.toHaveBeenCalled();
        await expect(fixture.access.deleteIfCurrent(sourcePath, revision)).resolves.toBe(true);
        expect(saved).toHaveBeenCalledTimes(1);
    });

    it("preserves conflicting branches on direct delete without displayed provenance", async () => {
        const fixture = await createFixture();
        await seedEntry(fixture, sourcePath, "original");
        const base = (await requireMeta(fixture, sourcePath))._rev!;
        const first = await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "branch A"), base, true);
        const second = await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "branch B"), base, true);
        if (!first || !second) throw new Error("Could not create conflicting branches");
        expect(await fixture.access.readConflictedRevs(sourcePath)).toHaveLength(1);
        expect(fixture.storage.get(sourcePath)).toBeUndefined();
        fixture.provenance.delete(sourcePath);
        const before = (await fixture.db.info()).update_seq;

        await expect(fixture.handler.deleteFileFromDB(sourcePath as FilePath)).resolves.toBe(true);

        const winner = await requireMeta(fixture, sourcePath);
        const leaves = [winner._rev!, ...(await fixture.access.readConflictedRevs(sourcePath))];
        expect(leaves.sort()).toEqual([first, second].sort());
        expect((await fixture.db.info()).update_seq).toBe(before);
        expect(fixture.services.conflict.queueCheckFor).toHaveBeenCalled();

        const scanBefore = (await fixture.db.info()).update_seq;
        await expect(fixture.handler.deleteFileFromDBIfStorageMissing(sourcePath as FilePath)).resolves.toBe("skipped");
        expect((await fixture.db.info()).update_seq).toBe(scanBefore);
    });

    it.each([false, true])("does not repeat a deletion after interruption (compacted: %s)", async (compact) => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "displayed");
        const base = (await requireMeta(fixture, sourcePath))._rev!;
        const remote = await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "remote"), base, true);
        if (!remote) throw new Error("Failed to store the unseen revision");
        await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "latest"), remote, true);
        expect(await fixture.access.storeDeletionWithBaseRevision(sourcePath, base)).toBeTruthy();
        if (compact) await fixture.db.compact();
        const before = (await fixture.db.info()).update_seq;
        await expect(fixture.processFileEvent(makeDeleteEvent(old, true))).resolves.toBe(true);
        expect((await fixture.db.info()).update_seq).toBe(before);
        expect(fixture.provenance.has(sourcePath)).toBe(false);
        await expectDatabaseBody(fixture, sourcePath, "latest");
    });

    it("preserves an untracked entry without a notice and allows the next event to complete", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "untracked");
        fixture.provenance.clear();
        const runtime = createRuntimeManager(fixture);
        fixture.API.addLog.mockClear();
        await runtime.manager.processFileEvent(makeDeleteEvent(old, false));
        expect(fixture.API.addLog.mock.calls.some(([, level]) => level === LOG_LEVEL_NOTICE)).toBe(false);
        const other = makeFile(targetPath, "new");
        fixture.storage.set(targetPath, other);
        await runtime.manager.processFileEvent(runtimeEvent("CREATE", other));
        expect(runtime.snapshot()).toEqual([]);
        await expectDatabaseBody(fixture, targetPath, "new");
        expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
        await expectDatabaseBody(fixture, sourcePath, "untracked");
    });

    it("replays a move after its source deletion was written but before provenance cleanup", async () => {
        const fixture = await createFixture();
        await seedEntry(fixture, sourcePath, "displayed");
        const base = (await requireMeta(fixture, sourcePath))._rev!;
        const remote = await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "remote"), base, true);
        if (!remote) throw new Error("Could not advance the source");
        await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "latest"), remote, true);
        const moved = await seedEntry(fixture, targetPath, "edited");
        fixture.storage.set(targetPath, moved);
        expect(await fixture.access.storeDeletionWithBaseRevision(sourcePath, base)).toBeTruthy();
        await fixture.db.compact();
        const before = (await fixture.db.info()).update_seq;
        await expect(fixture.processFileEvent(makeRestoredRename(moved, sourcePath))).resolves.toBe(true);
        expect((await fixture.db.info()).update_seq).toBe(before);
        expect(fixture.provenance.has(sourcePath)).toBe(false);
        await expectDatabaseBody(fixture, sourcePath, "latest");
        await expectDatabaseBody(fixture, targetPath, "edited");
    });

    it.each([false, true])(
        "rejects a winner change between inspection and deletion (remove metadata: %s)",
        async (remove) => {
            const fixture = await createFixture();
            fixture.settings.deleteMetadataOfDeletedFiles = remove;
            const old = await seedEntry(fixture, sourcePath, "displayed");
            const base = (await requireMeta(fixture, sourcePath))._rev!;
            const originalDelete = fixture.access.deleteIfCurrent.bind(fixture.access);
            vi.spyOn(fixture.access, "deleteIfCurrent").mockImplementationOnce(async (...args) => {
                expect(
                    await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "unseen"), base, true)
                ).toBeTruthy();
                return await originalDelete(...args);
            });
            await expect(fixture.processFileEvent(makeDeleteEvent(old, false))).resolves.toBe(false);
            expect(fixture.provenance.get(sourcePath)?.revision).toBe(base);
            const current = await requireMeta(fixture, sourcePath);
            expect(current.deleted).not.toBe(true);
            await expectDatabaseBody(fixture, sourcePath, "unseen");
            await expect(fixture.processFileEvent(makeDeleteEvent(old, true))).resolves.toBe(true);
            const leaves = [
                (await requireMeta(fixture, sourcePath))._rev,
                ...(await fixture.access.readConflictedRevs(sourcePath)),
            ];
            expect(leaves).toContain(current._rev);
            expect(leaves).toHaveLength(2);
        }
    );

    it.each([false, true])(
        "honours the ordinary metadata policy for the displayed winner (remove: %s)",
        async (remove) => {
            const fixture = await createFixture();
            fixture.settings.deleteMetadataOfDeletedFiles = remove;
            const old = await seedEntry(fixture, sourcePath, "displayed");
            await expect(fixture.processFileEvent(makeDeleteEvent(old, false))).resolves.toBe(true);
            const current = await requireMeta(fixture, sourcePath);
            expect(current.deleted).toBe(true);
            const raw = await fixture.db.get(current._id, { rev: current._rev });
            expect(!!raw._deleted).toBe(remove);
            expect(fixture.provenance.has(sourcePath)).toBe(false);
        }
    );

    it("does not attach a scan deletion to a newer winner after the parent was compacted", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "displayed");
        const base = (await requireMeta(fixture, sourcePath))._rev!;
        await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "other device"), base, true);
        await fixture.db.compact();
        await expect(fixture.handler.deleteFileFromDBIfStorageMissing(old.path as FilePath)).resolves.toBe("skipped");
        expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
        await expectDatabaseBody(fixture, sourcePath, "other device");
    });

    it("does not clear newer provenance after the database accepts deletion", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "displayed");
        const originalDelete = fixture.access.deleteIfCurrent.bind(fixture.access);
        vi.spyOn(fixture.access, "deleteIfCurrent").mockImplementationOnce(async (...args) => {
            const result = await originalDelete(...args);
            fixture.provenance.set(sourcePath, { revision: "3-later" });
            return result;
        });
        await expect(fixture.processFileEvent(makeDeleteEvent(old, false))).resolves.toBe(true);
        expect(fixture.provenance.get(sourcePath)?.revision).toBe("3-later");
    });

    it.each([false, true])(
        "rechecks whether a case-insensitive lookup found the deleted document (case-sensitive IDs: %s)",
        async (caseSensitive) => {
            const fixture = await createFixture(caseSensitive);
            const old = await seedEntry(fixture, sourcePath, "displayed");
            const otherPath = "Folder/old.md" as FilePath;
            const other = caseSensitive
                ? await seedEntry(fixture, otherPath, "other")
                : makeFile(otherPath, "other");
            fixture.storage.set(otherPath, other);
            vi.spyOn(fixture.storageAccess, "getStub").mockResolvedValue(makeStub(other));

            await expect(fixture.processFileEvent(makeDeleteEvent(old, false))).resolves.toBe(true);
            expect(!!(await requireMeta(fixture, sourcePath)).deleted).toBe(caseSensitive);
            expect(fixture.storage.get(otherPath)).toBe(other);
            if (caseSensitive) await expectDatabaseBody(fixture, otherPath, "other");
            else await expectDatabaseBody(fixture, sourcePath, "displayed");
        }
    );

    it("retains a failed provenance read for retry", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "displayed");
        const event = makeDeleteEvent(old, false);
        vi.spyOn(fixture.services.fileReflectionProvenance!, "get").mockRejectedValueOnce(new Error("read failed"));
        const runtime = createRuntimeManager(fixture);
        await expect(runtime.manager.processFileEvent(event)).rejects.toThrow("read failed");
        expect(runtime.snapshot()).toEqual([event]);
        expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
    });

    it.each(["ordinary deletion", "move out of selection"] as const)(
        "rechecks a source recreated during the database read (%s)",
        async (operation) => {
            const fixture = await createFixture();
            const old = await seedEntry(fixture, sourcePath, "before");
            const event = makeDeleteEvent(old, false);
            const movedOut = operation === "move out of selection";
            if (movedOut) {
                event.args.renameTarget = targetPath;
                fixture.storage.set(targetPath, makeFile(targetPath, "before"));
                vi.spyOn(fixture.services.vault, "isTargetFile").mockImplementation(async (path) => path !== targetPath);
            }
            const recreated = makeFile(sourcePath, "remade", 5_000);
            const inspect = fixture.access.readRevisionInfo.bind(fixture.access);
            vi.spyOn(fixture.access, "readRevisionInfo").mockImplementationOnce(async (...args) => {
                const state = await inspect(...args);
                fixture.storage.set(sourcePath, recreated);
                return state;
            });
            const sequence = (await fixture.db.info()).update_seq;
            await expect(fixture.processFileEvent(event)).resolves.toBe(true);
            expect(fixture.storage.get(sourcePath)).toBe(recreated);
            await expectDatabaseBody(fixture, sourcePath, movedOut ? "before" : "remade");
            if (movedOut) expect((await fixture.db.info()).update_seq).toBe(sequence);
        }
    );

    it.each(["DELETE", "RENAME"] as const)(
        "saves a recreated source without a second notification after %s",
        async (type) => {
            const fixture = await createFixture();
            const old = await seedEntry(fixture, sourcePath, "before");
            const moved = makeFile(targetPath, "edited");
            const event = type === "DELETE" ? makeDeleteEvent(old, false) : runtimeEvent("RENAME", moved);
            if (type === "RENAME") {
                fixture.storage.set(targetPath, moved);
                event.args.oldPath = sourcePath;
            }
            fixture.storage.set(sourcePath, makeFile(sourcePath, "remade"));
            await expect(fixture.processFileEvent(event)).resolves.toBe(true);
            if (type === "RENAME") await expectDatabaseBody(fixture, targetPath, "edited");
            expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
            await expectDatabaseBody(fixture, sourcePath, "remade");
        }
    );
});

describe("ServiceFileHandlerBase restored operation replay with PouchDB", () => {
    it("accepts two replays of a completed cross-document rename without changing database state or storage", async () => {
        const fixture = await createFixture();
        const body = "Renamed file content\n";
        await seedEntry(fixture, sourcePath, body);

        const targetFile = makeFile(targetPath, body, 2_000);
        fixture.storage.set(targetPath, targetFile);
        await expect(fixture.handler.renameFileInDB(targetFile, sourcePath)).resolves.toBe(true);
        fixture.storage.delete(sourcePath);

        const destinationBefore = await requireMeta(fixture, targetPath);
        const provenanceBefore = fixture.provenance.get(targetPath);
        const event = makeRestoredRename(targetFile, sourcePath);

        await expect(fixture.processFileEvent(event)).resolves.toBe(true);
        await expect(fixture.processFileEvent(event)).resolves.toBe(true);

        const destinationAfter = await requireMeta(fixture, targetPath);
        expect(destinationAfter._rev).toBe(destinationBefore._rev);
        expect(destinationAfter.path).toBe(targetPath);
        expect(fixture.provenance.get(targetPath)).toEqual(provenanceBefore);
        const sourceAfter = await fixture.access.fetchEntryMeta(sourcePath, undefined, true);
        expect(
            sourceAfter === false || sourceAfter.deleted === true || sourceAfter._deleted === true
        ).toBe(true);
        const storedFile = fixture.storage.get(targetPath);
        expect(storedFile).toBeDefined();
        if (storedFile) await expect(storedFile.body.text()).resolves.toBe(body);
        await expectDatabaseBody(fixture, targetPath, body);
    });

    it("preserves a newer target edit when replaying a completed cross-document rename", async () => {
        const fixture = await createFixture();
        const originalBody = "Renamed file content\n";
        const newerBody = "A newer edit after the rename\n";
        await seedEntry(fixture, sourcePath, originalBody);

        const targetFile = makeFile(targetPath, originalBody, 2_000);
        fixture.storage.set(targetPath, targetFile);
        await expect(fixture.handler.renameFileInDB(targetFile, sourcePath)).resolves.toBe(true);
        fixture.storage.delete(sourcePath);

        const newerFile = makeFile(targetPath, newerBody, 3_000);
        fixture.storage.set(targetPath, newerFile);
        const event = makeRestoredRename(targetFile, sourcePath);

        await expect(fixture.processFileEvent(event)).resolves.toBe(true);
        const firstReplayMeta = await requireMeta(fixture, targetPath);
        await expectDatabaseBody(fixture, targetPath, newerBody);
        await expect(fixture.processFileEvent(event)).resolves.toBe(true);

        const destinationAfter = await requireMeta(fixture, targetPath);
        expect(destinationAfter._rev).toBe(firstReplayMeta._rev);
        expect(destinationAfter.path).toBe(targetPath);
        const sourceAfter = await fixture.access.fetchEntryMeta(sourcePath, undefined, true);
        expect(
            sourceAfter === false || sourceAfter.deleted === true || sourceAfter._deleted === true
        ).toBe(true);
        const storedFile = fixture.storage.get(targetPath);
        expect(storedFile).toBeDefined();
        if (storedFile) await expect(storedFile.body.text()).resolves.toBe(newerBody);
        await expectDatabaseBody(fixture, targetPath, newerBody);
    });

    it("does not add revisions when a completed case-only rename is replayed", async () => {
        const fixture = await createFixture();
        const oldPath = "Folder/Note.md" as FilePathWithPrefix;
        const newPath = "Folder/note.md" as FilePathWithPrefix;
        const body = "Case-only rename content\n";
        await seedEntry(fixture, oldPath, body);

        const targetFile = makeFile(newPath, body, 2_000);
        fixture.storage.set(newPath, targetFile);
        await expect(fixture.handler.renameFileInDB(targetFile, oldPath)).resolves.toBe(true);

        const destinationBefore = await requireMeta(fixture, newPath);
        const provenanceBefore = fixture.provenance.get(newPath);
        const event = makeRestoredRename(targetFile, oldPath);

        await expect(fixture.processFileEvent(event)).resolves.toBe(true);
        await expect(fixture.processFileEvent(event)).resolves.toBe(true);

        const destinationAfter = await requireMeta(fixture, newPath);
        expect(destinationAfter._rev).toBe(destinationBefore._rev);
        expect(destinationAfter.path).toBe(newPath);
        expect(fixture.provenance.get(newPath)).toEqual(provenanceBefore);
        const storedFile = fixture.storage.get(newPath);
        expect(storedFile).toBeDefined();
        if (storedFile) await expect(storedFile.body.text()).resolves.toBe(body);
        await expectDatabaseBody(fixture, newPath, body);
    });

    it("preserves an unrelated pre-existing destination when a restored rename collides with it", async () => {
        const fixture = await createFixture();
        const sourceBody = "Incoming renamed content\n";
        const unrelatedBody = "Pre-existing destination content\n";
        await seedEntry(fixture, sourcePath, sourceBody);
        await seedEntry(fixture, targetPath, unrelatedBody);

        const targetFile = makeFile(targetPath, sourceBody, 2_000);
        fixture.storage.set(targetPath, targetFile);
        const destinationBefore = await requireMeta(fixture, targetPath);
        const sourceBefore = await requireMeta(fixture, sourcePath);

        await expect(fixture.processFileEvent(makeRestoredRename(targetFile, sourcePath))).resolves.toBe(false);

        const destinationAfter = await requireMeta(fixture, targetPath);
        const sourceAfter = await requireMeta(fixture, sourcePath);
        expect(destinationAfter._rev).toBe(destinationBefore._rev);
        expect(sourceAfter._rev).toBe(sourceBefore._rev);
        await expectDatabaseBody(fixture, targetPath, unrelatedBody);
        await expectDatabaseBody(fixture, sourcePath, sourceBody);
        const storedFile = fixture.storage.get(targetPath);
        expect(storedFile).toBeDefined();
        if (storedFile) await expect(storedFile.body.text()).resolves.toBe(sourceBody);
    });

    it("accepts two replays of a completed ordinary delete without new revisions and preserves a newer storage file", async () => {
        const fixture = await createFixture();
        const deletedFile = await seedEntry(fixture, sourcePath, "Deleted file content\n");
        fixture.storage.set(sourcePath, deletedFile);
        fixture.storage.delete(sourcePath);

        const deleteEvent = makeDeleteEvent(deletedFile, false);
        await expect(fixture.processFileEvent(deleteEvent)).resolves.toBe(true);
        const updateSequenceAfterDelete = (await fixture.db.info()).update_seq;
        const restoredDeleteEvent = makeDeleteEvent(deletedFile, true);

        await expect(fixture.processFileEvent(restoredDeleteEvent)).resolves.toBe(true);
        await expect(fixture.processFileEvent(restoredDeleteEvent)).resolves.toBe(true);
        expect((await fixture.db.info()).update_seq).toBe(updateSequenceAfterDelete);
        const sourceAfterReplay = await fixture.access.fetchEntryMeta(sourcePath, undefined, true);
        expect(
            sourceAfterReplay === false ||
                sourceAfterReplay.deleted === true ||
                sourceAfterReplay._deleted === true
        ).toBe(true);

        const newerBody = "Newer file at the deleted path\n";
        const newerFile = makeFile(sourcePath, newerBody, 3_000);
        fixture.storage.set(sourcePath, newerFile);
        await expect(fixture.processFileEvent(restoredDeleteEvent)).resolves.toBe(true);
        // With no surviving base the new file is an independent live leaf alongside the deletion.
        const recreated = await fixture.access.readLiveContentRevisions(sourcePath, newerBody);
        expect(recreated).toHaveLength(1);
        expect(fixture.provenance.get(sourcePath)?.revision).toBe(recreated[0]);
        const afterRecreation = (await fixture.db.info()).update_seq;
        expect(afterRecreation).not.toBe(updateSequenceAfterDelete);
        if (!sourceAfterReplay) throw new Error("Missing original tombstone");
        expect(await fixture.access.readEntryMeta(sourcePath, sourceAfterReplay._rev)).toMatchObject({ deleted: true });
        await expect(fixture.processFileEvent(restoredDeleteEvent)).resolves.toBe(true);
        expect((await fixture.db.info()).update_seq).toBe(afterRecreation);
        const storedFile = fixture.storage.get(sourcePath);
        expect(storedFile).toBeDefined();
        if (storedFile) await expect(storedFile.body.text()).resolves.toBe(newerBody);
    });
    it("completes an absent delete so a later same-path create can write, and accepts duplicate deletion", async () => {
        const fixture = await createFixture();
        const firstFile = makeFile(sourcePath, "Initial create body");
        expect(fixture.storage.has(sourcePath)).toBe(false);
        await expect(fixture.access.fetchEntryMeta(sourcePath, undefined, true)).resolves.toBe(false);

        const skippedCreateEvent: FileEventItem = {
            type: "CREATE",
            key: "create:" + sourcePath,
            args: { file: makeStub(firstFile) },
        };
        await expect(fixture.processFileEvent(skippedCreateEvent)).resolves.toBe(true);
        await expect(fixture.access.fetchEntryMeta(sourcePath, undefined, true)).resolves.toBe(false);

        await expect(fixture.processFileEvent(makeDeleteEvent(firstFile, false))).resolves.toBe(true);
        await expect(fixture.access.fetchEntryMeta(sourcePath, undefined, true)).resolves.toBe(false);

        const laterBody = "Later create body";
        const laterFile = makeFile(sourcePath, laterBody, 2_000);
        fixture.storage.set(sourcePath, laterFile);
        const laterCreateEvent: FileEventItem = {
            type: "CREATE",
            key: "create:" + sourcePath,
            args: { file: makeStub(laterFile) },
        };
        await expect(fixture.processFileEvent(laterCreateEvent)).resolves.toBe(true);
        await expectDatabaseBody(fixture, sourcePath, laterBody);

        fixture.storage.delete(sourcePath);
        const deleteEvent = makeDeleteEvent(laterFile, false);
        await expect(fixture.processFileEvent(deleteEvent)).resolves.toBe(true);
        const updateSequenceAfterDelete = (await fixture.db.info()).update_seq;

        await expect(fixture.processFileEvent(deleteEvent)).resolves.toBe(true);
        expect((await fixture.db.info()).update_seq).toBe(updateSequenceAfterDelete);
        // Logical deletion retains Metadata; the duplicate must retain that tombstone.
        await expect(fixture.access.fetchEntryMeta(sourcePath, undefined, true)).resolves.toMatchObject({
            path: sourcePath, deleted: true,
        });
    });

});

class RuntimeStorageEventManager extends StorageEventManagerBase<
    IStorageEventManagerAdapter<UXFileInfoStub, UXFolderInfo>
> {
    deleted(file: UXFileInfoStub) {
        this.watchVaultDelete(file);
    }

    changed(file: UXFileInfoStub) {
        this.watchVaultChange(file);
    }
}

function createRuntimeManager(fixture: Awaited<ReturnType<typeof createFixture>>, pendingEventStore?: PendingStorageEventStore) {
    let saved: (FileEventItem | FileEventItemSentinel)[] = [];
    const persistence = {
        saveSnapshot: vi.fn(async (snapshot: (FileEventItem | FileEventItemSentinel)[]) => {
            saved = JSON.parse(JSON.stringify(snapshot));
        }),
        loadSnapshot: async () => saved,
    };
    const adapter: IStorageEventManagerAdapter<UXFileInfoStub, UXFolderInfo> = {
        persistence,
        pendingEventStore,
        typeGuard: {
            isFile: (file): file is UXFileInfoStub => !!file && !(file as UXFolderInfo).isFolder,
            isFolder: (file): file is UXFolderInfo => !!file && (file as UXFolderInfo).isFolder === true,
        },
        converter: {
            toFileInfo: (file) => file,
            toInternalFileInfo: (path) => ({ path, name: path, isInternal: true, stat: undefined }),
        },
        watch: { beginWatch: async () => {} },
        status: { updateStatus: () => {} },
    };
    const process = vi.fn(fixture.processFileEvent);
    const accessManager = new StorageAccessManager();
    const dependencies = {
        setting: fixture.services.setting,
        vaultService: fixture.services.vault,
        fileProcessing: {
            processFileEvent: process,
            onStorageFileEvent: () => {},
        },
        storageAccessManager: accessManager,
        APIService: fixture.services.API,
    } as unknown as StorageEventManagerBaseDependencies;
    return {
        manager: new RuntimeStorageEventManager(adapter, dependencies),
        accessManager,
        restart: () => new RuntimeStorageEventManager(adapter, dependencies),
        persistence,
        process,
        snapshot: () => saved,
    };
}

function runtimeEvent(type: FileEventItem["type"], file: UXFileInfo, key = type + ":" + file.path): FileEventItem {
    return { type, key, args: { file: makeStub(file) }, skipBatchWait: true };
}

async function prepareRenameWithUnseenEdit() {
    const fixture = await createFixture();
    await seedEntry(fixture, sourcePath, "displayed");
    const base = (await requireMeta(fixture, sourcePath))._rev!;
    const remote = await fixture.access.storeWithBaseRevision(makeFile(sourcePath, "remote", 30_000), base, true);
    if (!remote) throw new Error("Could not store the unseen edit");
    const moved = makeFile(targetPath, "moved", 40_000);
    fixture.storage.set(targetPath, moved);
    const rename = runtimeEvent("RENAME", moved);
    rename.args.oldPath = sourcePath;
    return { fixture, base, remote, rename };
}

describe("StorageEventManager current-state retry with PouchDB", () => {
    it("admits a deletion during a read but cannot commit it ahead of the active save", async () => {
        const fixture = await createFixture();
        const runtime = createRuntimeManager(fixture);
        const file = await seedEntry(fixture, sourcePath, "displayed");
        fixture.storage.set(sourcePath, file);
        const reading = promiseWithResolvers<void>();
        const resume = promiseWithResolvers<void>();
        const dispatched = promiseWithResolvers<void>();
        const inspected = vi.spyOn(fixture.access, "readRevisionInfo");
        const deletion = vi.spyOn(fixture.access, "deleteIfCurrent");
        fixture.storageAccess.readStubContent.mockImplementationOnce(() =>
            runtime.accessManager.processReadFile(sourcePath, async () => {
                reading.resolve();
                await resume.promise;
                return file;
            })
        );
        runtime.process.mockImplementationOnce(async (event) => {
            dispatched.resolve();
            return await fixture.processFileEvent(event);
        });
        const saving = fixture.handler.storeFileToDB(makeStub(file));
        await reading.promise;
        fixture.storage.delete(sourcePath);
        runtime.manager.deleted(makeStub(file));
        const flushed = runtime.manager.waitForIdle();
        try {
            await dispatched.promise;
            expect(inspected).not.toHaveBeenCalled();
            expect(deletion).not.toHaveBeenCalled();
            expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
        } finally {
            resume.resolve();
        }
        await Promise.all([saving, flushed]);
        expect(deletion).toHaveBeenCalledOnce();
        expect((await requireMeta(fixture, sourcePath)).deleted).toBe(true);
        expect(runtime.snapshot()).toEqual([]);
    });

    it("drains a read-time external move and edit under Batch Save before restart", async () => {
        const fixture = await createFixture();
        Object.assign(fixture.settings, { batchSave: true, batchSaveMinimumDelay: 5, batchSaveMaximumDelay: 60 });
        const runtime = createRuntimeManager(fixture);
        const old = await seedEntry(fixture, sourcePath, "before");
        const edited = makeFile(targetPath, "edited", 20_000);
        fixture.storage.set(targetPath, edited);
        await runtime.accessManager.processReadFile(sourcePath, async () => runtime.manager.deleted(makeStub(old)));
        runtime.accessManager.touch({ path: targetPath, stat: edited.stat });
        await runtime.accessManager.processReadFile(targetPath, async () => runtime.manager.changed(makeStub(edited)));
        await runtime.manager.waitForIdle();
        expect(runtime.snapshot()).toEqual([]);
        expect((await requireMeta(fixture, sourcePath)).deleted).toBe(true);
        await expectDatabaseBody(fixture, targetPath, "edited");
        const before = (await fixture.db.info()).update_seq;
        await runtime.restart().restoreState();
        expect((await fixture.db.info()).update_seq).toBe(before);
    });

    it("keeps a delayed move ahead of its target edit in the actual queue", async () => {
        const fixture = await createFixture();
        const runtime = createRuntimeManager(fixture);
        await seedEntry(fixture, sourcePath, "before");
        const moved = makeFile(targetPath, "edited");
        fixture.storage.set(targetPath, moved);
        const gate = promiseWithResolvers<void>();
        vi.spyOn(fixture.services.vault, "isTargetFile").mockImplementation(async (path) => {
            if (path === sourcePath) await gate.promise;
            return true;
        });
        const rename = runtime.manager.appendQueue([{ type: "RENAME", file: makeStub(moved), oldPath: sourcePath }]);
        const change = runtime.manager.appendQueue([{ type: "CHANGED", file: makeStub(moved) }]);
        const unrelated = makeFile("third.md" as FilePathWithPrefix, "third");
        fixture.storage.set(unrelated.path, unrelated);
        await runtime.manager.appendQueue([{ type: "CREATE", file: makeStub(unrelated) }]);
        gate.resolve();
        await Promise.all([rename, change]);
        await runtime.manager.waitForIdle();
        expect(runtime.process.mock.calls.map(([item]) => item.type)).toEqual(["CREATE", "RENAME", "CHANGED"]);
        expect((await requireMeta(fixture, sourcePath)).deleted).toBe(true);
        await expectDatabaseBody(fixture, targetPath, "edited");
        expect(runtime.snapshot()).toEqual([]);
    });

    it("retains the source deletion when a separate document has touched the destination stat", async () => {
        const fixture = await createFixture();
        const runtime = createRuntimeManager(fixture);
        await seedEntry(fixture, sourcePath, "old");
        const moved = makeFile(targetPath, "new");
        fixture.storage.set(targetPath, moved);
        runtime.accessManager.touch({ path: targetPath, stat: moved.stat });
        await runtime.manager.appendQueue([{ type: "RENAME", file: makeStub(moved), oldPath: sourcePath }]);
        await runtime.manager.waitForIdle();
        expect((await requireMeta(fixture, sourcePath)).deleted).toBe(true);
        await expectDatabaseBody(fixture, targetPath, "new");
    });

    it("records a case-only round trip even when the original filename still matches a touch", async () => {
        const fixture = await createFixture();
        const runtime = createRuntimeManager(fixture);
        const old = await seedEntry(fixture, sourcePath, "body");
        runtime.accessManager.touch({ path: sourcePath, stat: old.stat });
        let from = sourcePath;
        for (const to of ["Folder/old.md" as FilePath, sourcePath]) {
            const file = makeFile(to, "body");
            fixture.storage.delete(from);
            fixture.storage.set(to, file);
            await runtime.manager.appendQueue([{ type: "RENAME", file: makeStub(file), oldPath: from }]);
            await runtime.manager.waitForIdle();
            const entry = await requireMeta(fixture, to);
            expect(await fixture.access.readRevisionPath(entry._id, entry._rev!)).toBe(to);
            expect(await fixture.access.readConflictedRevs(to)).toEqual([]);
            from = to;
        }
    });

    it.each(["body", "edit"])("rechecks an already reflected case-only rename with current content %s", async (body) => {
        const fixture = await createFixture();
        const runtime = createRuntimeManager(fixture);
        const old = await seedEntry(fixture, sourcePath, "body");
        runtime.accessManager.touch({ path: sourcePath, stat: old.stat });
        const current = makeFile(sourcePath, body);
        fixture.storage.set(sourcePath, current);
        const before = (await fixture.db.info()).update_seq;
        await runtime.manager.appendQueue([{ type: "RENAME", file: makeStub(current), oldPath: "Folder/old.md" }]);
        await runtime.manager.waitForIdle();
        if (body === "body") expect((await fixture.db.info()).update_seq).toBe(before);
        await expectDatabaseBody(fixture, sourcePath, body);
        expect(await fixture.access.readConflictedRevs(sourcePath)).toEqual([]);
    });

    it("recovers a vanished temporary read on the next flush and completes the final save and deletion", async () => {
        const fixture = await createFixture();
        const temporary = await seedEntry(fixture, "note.md.tmp.1331.hash" as FilePathWithPrefix, "previous temporary bytes");
        fixture.storage.set(temporary.path, temporary);
        const runtime = createRuntimeManager(fixture);
        fixture.storageAccess.readStubContent.mockImplementationOnce(async () => {
            fixture.storage.delete(temporary.path);
            throw Object.assign(new Error("temporary file vanished"), { code: "ENOENT" });
        });
        const original = runtime.manager.processFileEvent(runtimeEvent("CREATE", temporary));
        await expect(original).rejects.toThrow("temporary file vanished");
        expect(runtime.snapshot().some((item) => item.type === "CREATE")).toBe(true);

        const final = makeFile("note.md" as FilePathWithPrefix, "final saved content", 2_000);
        fixture.storage.set(final.path, final);
        runtime.manager.enqueue(runtimeEvent("CHANGED", final));
        runtime.manager.enqueue(runtimeEvent("DELETE", temporary));
        await expect(runtime.manager.waitForIdle()).resolves.toBeUndefined();
        await expectDatabaseBody(fixture, final.path, "final saved content");
        expect((await requireMeta(fixture, temporary.path)).deleted).toBe(true);
        expect(runtime.snapshot()).toEqual([]);
        await expect(original).rejects.toThrow("temporary file vanished");
    });

    it("recognises completed DB and provenance effects after completion-snapshot failure", async () => {
        const fixture = await createFixture();
        const file = makeFile(targetPath, "saved once");
        fixture.storage.set(file.path, file);
        const runtime = createRuntimeManager(fixture);
        const save = runtime.persistence.saveSnapshot.getMockImplementation()!;
        let rejectCompletion = true;
        runtime.persistence.saveSnapshot.mockImplementation(async (snapshot) => {
            if (rejectCompletion && snapshot.length === 0) throw new Error("completion snapshot unavailable");
            await save(snapshot);
        });
        await expect(runtime.manager.processFileEvent(runtimeEvent("CHANGED", file))).rejects.toThrow("completion snapshot unavailable");
        const sequence = (await fixture.db.info()).update_seq;
        expect(runtime.snapshot()).toHaveLength(1);
        rejectCompletion = false;
        await expect(runtime.manager.waitForIdle()).resolves.toBeUndefined();
        expect((await fixture.db.info()).update_seq).toBe(sequence);
        await expectDatabaseBody(fixture, targetPath, "saved once");
        expect(runtime.snapshot()).toEqual([]);
    });

    it("retains a partial rename when its existing target cannot be attributed to this operation", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "rename bytes");
        const moved = { ...old, path: targetPath, name: "New.md" };
        fixture.storage.set(targetPath, moved);
        const runtime = createRuntimeManager(fixture);
        const deletion = vi.spyOn(fixture.access, "deleteIfCurrent").mockRejectedValueOnce(new Error("source deletion unavailable"));
        const rename = runtimeEvent("RENAME", moved);
        rename.args.oldPath = sourcePath;
        await expect(runtime.manager.processFileEvent(rename)).rejects.toThrow("source deletion unavailable");
        const target = await requireMeta(fixture, targetPath);
        const source = await requireMeta(fixture, sourcePath);
        await expect(runtime.manager.waitForIdle()).rejects.toThrow("Storage operation failed");
        expect((await requireMeta(fixture, targetPath))._rev).toBe(target._rev);
        expect((await requireMeta(fixture, sourcePath))._rev).toBe(source._rev);
        expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
        await expectDatabaseBody(fixture, targetPath, "rename bytes");
        await expectDatabaseBody(fixture, sourcePath, "rename bytes");
        expect(deletion).toHaveBeenCalledOnce();
        expect(runtime.snapshot()).toEqual([rename]);
    });

    it("retries a completed rename after snapshot failure without adding any revisions", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "completed rename");
        const moved = { ...old, path: targetPath, name: "New.md" };
        fixture.storage.set(targetPath, moved);
        const runtime = createRuntimeManager(fixture);
        const save = runtime.persistence.saveSnapshot.getMockImplementation()!;
        let rejectCompletion = true;
        runtime.persistence.saveSnapshot.mockImplementation(async (snapshot) => {
            if (rejectCompletion && snapshot.length === 0) throw new Error("completion snapshot unavailable");
            await save(snapshot);
        });
        const rename = runtimeEvent("RENAME", moved);
        rename.args.oldPath = sourcePath;
        await expect(runtime.manager.processFileEvent(rename)).rejects.toThrow("completion snapshot unavailable");
        expect((await requireMeta(fixture, sourcePath)).deleted).toBe(true);
        const sequence = (await fixture.db.info()).update_seq;
        rejectCompletion = false;
        await expect(runtime.manager.waitForIdle()).resolves.toBeUndefined();
        expect((await fixture.db.info()).update_seq).toBe(sequence);
        await expectDatabaseBody(fixture, targetPath, "completed rename");
        expect(runtime.snapshot()).toEqual([]);
    });

    it.each(["snapshot", "ordered", "restart", "later edit"])(
        "acknowledges a completed rename with an unseen source edit after a failed acknowledgement (%s)",
        async (mode) => {
            const { fixture, base, remote, rename } = await prepareRenameWithUnseenEdit();
            let saved: (FileEventItem | FileEventItemSentinel)[] = [];
            const store: PendingStorageEventStore = {
                load: async () => saved.length ? [{ key: "batch", events: structuredClone(saved) }] : [],
                append: async (events) => {
                    saved = structuredClone([...events]);
                    return "batch";
                },
                remove: vi.fn(async () => { saved = []; }).mockRejectedValueOnce(new Error("ack failed")),
            };
            const runtime = createRuntimeManager(fixture, mode === "snapshot" ? undefined : store);
            const save = runtime.persistence.saveSnapshot.getMockImplementation()!;
            runtime.persistence.saveSnapshot.mockImplementationOnce(save).mockRejectedValueOnce(new Error("ack failed"));
            const pending = () => mode === "snapshot" ? runtime.snapshot() : saved;
            await expect(runtime.manager.processFileEvent(rename)).rejects.toThrow("ack failed");
            expect(pending()).toContainEqual(rename);
            expect(fixture.provenance.get(sourcePath)?.revision).toBe(base);
            await expectDatabaseBody(fixture, targetPath, "moved");
            const before = (await fixture.db.info()).update_seq;
            const source = await requireMeta(fixture, sourcePath);
            const leaves = [source._rev!, ...(await fixture.access.readConflictedRevs(sourcePath))].sort();
            expect(leaves).toHaveLength(2);
            expect(leaves).toContain(remote);
            expect(await fixture.db.get(source._id, { rev: leaves.find((rev) => rev !== remote), revs: true }))
                .toMatchObject({ deleted: true, _revisions: { start: 2, ids: [expect.any(String), base.slice(2)] } });

            const manager = mode === "snapshot" || mode === "ordered" ? runtime.manager : runtime.restart();
            if (mode === "later edit") fixture.storage.set(targetPath, makeFile(targetPath, "edited", 50_000));
            if (manager !== runtime.manager) await manager.restoreState();
            await manager.waitForIdle();
            expect(pending()).toEqual([]);
            expect(fixture.provenance.has(sourcePath)).toBe(false);
            if (mode !== "later edit") expect((await fixture.db.info()).update_seq).toBe(before);
            await expectDatabaseBody(fixture, targetPath, mode === "later edit" ? "edited" : "moved");
            const after = await requireMeta(fixture, sourcePath);
            expect([after._rev!, ...(await fixture.access.readConflictedRevs(sourcePath))].sort()).toEqual(leaves);
            const edit = await fixture.access.readEntry(sourcePath, remote, true, true);
            expect(edit && await isDocContentSame(readContent(edit), "remote")).toBe(true);
        }
    );

    it.each(["absent", "recreated", "new record", "inspection failed"])(
        "keeps the rename parent until the shared buffer is removed (source %s)",
        async (mode) => {
            const { fixture, base, remote, rename } = await prepareRenameWithUnseenEdit();
            const other = await seedEntry(fixture, "other.md" as FilePath, "other");
            // The marker makes the unrelated deletion finish the buffer after the rename.
            const events = [rename, { type: "SENTINEL_FLUSH" } as const, makeDeleteEvent(other, false)];
            const recreated = makeFile(sourcePath, "recreated", 60_000);
            let parentAtRemoval: string | undefined;
            const remove = vi.fn(async () => {
                parentAtRemoval = fixture.provenance.get(sourcePath)?.revision;
                if (mode === "recreated") fixture.storage.set(sourcePath, recreated);
                if (mode === "new record") fixture.provenance.set(sourcePath, { revision: remote });
                if (mode === "inspection failed") {
                    vi.spyOn(fixture.storageAccess, "getStub").mockRejectedValueOnce(new Error("unavailable"));
                }
            });
            const runtime = createRuntimeManager(fixture, {
                load: async () => [{ key: "shared", events }],
                append: vi.fn(),
                remove,
            });
            await runtime.manager.restoreState();
            await runtime.manager.waitForIdle();
            expect(remove).toHaveBeenCalledExactlyOnceWith("shared");
            expect(parentAtRemoval).toBe(base);
            const expected = mode === "absent" ? undefined : mode === "new record" ? remote : base;
            expect(fixture.provenance.get(sourcePath)?.revision).toBe(expected);
            if (mode === "recreated") expect(fixture.storage.get(sourcePath)).toBe(recreated);
            expect((await requireMeta(fixture, other.path)).deleted).toBe(true);
            await expectDatabaseBody(fixture, targetPath, "moved");
        }
    );

    it("restores the original intent if the runtime stops during its retry", async () => {
        const fixture = await createFixture();
        const file = makeFile(targetPath, "restart during retry");
        fixture.storage.set(file.path, file);
        const runtime = createRuntimeManager(fixture);
        fixture.storageAccess.readStubContent.mockRejectedValueOnce(new Error("first read unavailable"));
        await expect(runtime.manager.processFileEvent(runtimeEvent("CHANGED", file))).rejects.toThrow("first read unavailable");
        let interrupt!: (error: Error) => void;
        fixture.storageAccess.readStubContent.mockImplementationOnce(async () =>
            await new Promise<UXFileInfo>((_resolve, reject) => { interrupt = reject; })
        );
        const retry = runtime.manager.waitForIdle();
        void retry.catch(() => {});
        await vi.waitFor(() => expect(interrupt).toBeTypeOf("function"));
        const saved = runtime.snapshot()[0] as FileEventItem;
        expect(Object.getOwnPropertySymbols(saved)).toEqual([]);
        expect(saved.restoredFromPreviousRuntime).toBeUndefined();
        interrupt(new Error("runtime interrupted"));
        await expect(retry).rejects.toThrow("runtime interrupted");
        const restarted = runtime.restart();
        await restarted.restoreState();
        await expect(restarted.waitForIdle()).resolves.toBeUndefined();
        const sequence = (await fixture.db.info()).update_seq;
        await restarted.restoreState();
        expect((await fixture.db.info()).update_seq).toBe(sequence);
        await expectDatabaseBody(fixture, targetPath, "restart during retry");
        expect(runtime.snapshot()).toEqual([]);
    });

    it("retains repeated permission failures after one attempt per request", async () => {
        const fixture = await createFixture();
        const file = makeFile(targetPath, "permission-protected bytes");
        fixture.storage.set(file.path, file);
        const runtime = createRuntimeManager(fixture);
        fixture.storageAccess.readStubContent.mockRejectedValue(
            Object.assign(new Error("permission denied"), { code: "EACCES" })
        );
        await expect(runtime.manager.processFileEvent(runtimeEvent("CHANGED", file))).rejects.toThrow("permission denied");
        await expect(runtime.manager.waitForIdle()).rejects.toThrow("permission denied");
        await expect(runtime.manager.waitForIdle()).rejects.toThrow("permission denied");
        expect(fixture.storageAccess.readStubContent).toHaveBeenCalledTimes(3);
        expect(await fixture.access.fetchEntryMeta(targetPath, undefined, true)).toBe(false);
        expect(runtime.snapshot()).toHaveLength(1);
        expect(fixture.storage.get(targetPath)).toBe(file);
    });

    it("protects a recreated path while retrying its deletion and saving its new bytes", async () => {
        const fixture = await createFixture();
        const old = await seedEntry(fixture, sourcePath, "old bytes");
        const runtime = createRuntimeManager(fixture);
        vi.spyOn(fixture.access, "deleteIfCurrent").mockRejectedValueOnce(new Error("deletion unavailable"));
        await expect(runtime.manager.processFileEvent(runtimeEvent("DELETE", old))).rejects.toThrow("deletion unavailable");
        const recreated = makeFile(sourcePath, "new bytes", 2_000);
        fixture.storage.set(sourcePath, recreated);
        await expect(runtime.manager.processFileEvent(runtimeEvent("CREATE", recreated))).resolves.toBeUndefined();
        await expectDatabaseBody(fixture, sourcePath, "new bytes");
        expect(fixture.storage.get(sourcePath)).toBe(recreated);
        expect((await requireMeta(fixture, sourcePath)).deleted).not.toBe(true);
        expect(runtime.snapshot()).toEqual([]);
    });
});
