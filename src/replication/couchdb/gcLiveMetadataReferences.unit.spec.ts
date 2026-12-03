import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EntryTypes, type DocumentID, type EntryDoc } from "@lib/common/types.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "./deviceAgreementAuthority.ts";
import { classifyLiveMetadataRow, settleRetiredGcMetadataReferences } from "./gcLiveMetadataReferences.ts";
import type { GcDeletion } from "./gcGeneration.ts";

const MemoryPouch = PouchDB.plugin(MemoryAdapter).defaults({ adapter: "memory" });
const pageDeletion: GcDeletion = { id: "h:page-reference", rev: "2-pagedeletion" };
const winnerDeletion: GcDeletion = { id: "h:winner-reference", rev: "2-winnerdeletion" };
const conflictDeletion: GcDeletion = { id: "h:conflict-reference", rev: "2-conflictdeletion" };
const unusedDeletion: GcDeletion = { id: "h:unused", rev: "2-unuseddeletion" };
const databases: PouchDB.Database<EntryDoc>[] = [];

function database() {
    const db = new MemoryPouch<EntryDoc>(`gc-live-metadata-${crypto.randomUUID()}`);
    databases.push(db);
    return db;
}

function metadata(id: string, children: readonly string[]) {
    return {
        _id: id as DocumentID,
        type: EntryTypes.NOTE_PLAIN,
        path: id,
        children: [...children],
        ctime: 1,
        mtime: 1,
        size: children.length,
        eden: {},
    } as unknown as EntryDoc;
}

function chunkBody(id: string): string {
    return `${id} body`;
}

async function verifyChunk(id: DocumentID, data: string): Promise<boolean> {
    return data === chunkBody(id);
}

async function addTombstones(remote: PouchDB.Database<EntryDoc>, deletions: readonly GcDeletion[]) {
    await remote.bulkDocs(
        deletions.map(({ id, rev }) => {
            const [generation, hash] = rev.split("-", 2);
            return {
                _id: id as DocumentID,
                _rev: rev,
                _deleted: true,
                _revisions: { start: Number(generation), ids: [hash, "root"] },
            };
        }) as never,
        { new_edits: false } as never
    );
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

describe("retired CouchDB GC Metadata references", () => {
    it("skips the Device Agreement control row before inspecting its document", () => {
        let documentRead = false;
        const controlRow = {
            id: DEVICE_AGREEMENT_CONTROL_ID,
            key: DEVICE_AGREEMENT_CONTROL_ID,
            get doc() {
                documentRead = true;
                return undefined;
            },
        };

        expect(classifyLiveMetadataRow(controlRow, undefined, new Set())).toEqual({
            kind: "skipped",
            id: DEVICE_AGREEMENT_CONTROL_ID,
        });
        expect(documentRead).toBe(false);
    });

    it("pages current Metadata and restores only references from the winner and live conflict leaves", async () => {
        const remote = database();
        await remote.bulkDocs(
            Array.from({ length: 105 }, (_, index) =>
                metadata(`f:page-${index.toString().padStart(3, "0")}`, [])
            ) as never
        );
        await remote.put({
            _id: "f:inline-legacy" as DocumentID,
            type: EntryTypes.NOTE_LEGACY,
            data: "legacy content",
        } as never);
        await remote.put({ _id: "syncinfo" as DocumentID, type: EntryTypes.SYNC_INFO } as never);
        await remote.put(metadata("f:z-conflict", [winnerDeletion.id]) as never);
        const winner = await remote.get("f:z-conflict");
        const sibling = metadata("f:z-conflict", [conflictDeletion.id, pageDeletion.id]);
        sibling._rev = `${winner._rev!.split("-")[0]}-gcsibling`;
        await remote.put(sibling as never, { force: true } as never);

        const deletions = [pageDeletion, winnerDeletion, conflictDeletion, unusedDeletion];
        await addTombstones(remote, deletions);
        const allDocs = vi.spyOn(remote, "allDocs");
        const restored: string[] = [];
        const restore = vi.fn(async (deletion: GcDeletion) => {
            restored.push(deletion.id);
            await remote.put({
                _id: deletion.id as DocumentID,
                type: EntryTypes.CHUNK,
                data: chunkBody(deletion.id),
            } as never);
        });

        await expect(
            settleRetiredGcMetadataReferences(remote, deletions, verifyChunk, restore, () => {})
        ).resolves.toBe(true);

        expect(allDocs.mock.calls.length).toBeGreaterThan(1);
        expect(allDocs).toHaveBeenCalledWith(
            expect.objectContaining({ include_docs: true, conflicts: true, limit: 100 })
        );
        expect(restored.sort()).toEqual([pageDeletion.id, winnerDeletion.id, conflictDeletion.id].sort());
    });

    it("holds without restoration when a live conflict body or reference list is unreadable", async () => {
        const remote = database();
        await remote.put(metadata("f:conflict", [winnerDeletion.id]) as never);
        const winner = await remote.get("f:conflict");
        const sibling = metadata("f:conflict", [conflictDeletion.id]);
        sibling._rev = `${winner._rev!.split("-")[0]}-gcsibling`;
        await remote.put(sibling as never, { force: true } as never);

        const unreadableConflict = {
            allDocs: remote.allDocs.bind(remote),
            bulkGet: vi.fn(async () => ({
                results: [{ id: "f:conflict", docs: [{ error: { name: "not_found", reason: "missing" } }] }],
            })),
        } as never;
        const restore = vi.fn(async (_deletion: GcDeletion) => {});
        await expect(
            settleRetiredGcMetadataReferences(
                unreadableConflict,
                [winnerDeletion, conflictDeletion],
                verifyChunk,
                restore,
                () => {}
            )
        ).resolves.toBe(false);
        expect(restore).not.toHaveBeenCalled();

        const malformed = database();
        await malformed.put({ _id: "f:malformed" as DocumentID, type: EntryTypes.NOTE_PLAIN } as never);
        await malformed.put({
            ...metadata("f:invalid-children", ["not-a-chunk"]),
            type: EntryTypes.NOTE_PLAIN,
        } as never);
        await expect(
            settleRetiredGcMetadataReferences(malformed, [winnerDeletion], verifyChunk, restore, () => {})
        ).resolves.toBe(false);
        expect(restore).not.toHaveBeenCalled();
    });

    it("accepts verified live Chunks without requiring the original collector's copy", async () => {
        const remote = database();
        await remote.put(metadata("f:current", [winnerDeletion.id]) as never);
        await remote.put({
            _id: winnerDeletion.id as DocumentID,
            type: EntryTypes.CHUNK,
            data: chunkBody(winnerDeletion.id),
        } as never);
        const restore = vi.fn(async (_deletion: GcDeletion) => {
            throw new Error("A verified live Chunk does not require a retained copy.");
        });

        await expect(
            settleRetiredGcMetadataReferences(remote, [winnerDeletion], verifyChunk, restore, () => {})
        ).resolves.toBe(true);
        expect(restore).not.toHaveBeenCalled();
    });

    it("retries a failed exact restore and treats an empty deletion list as a verified empty scope", async () => {
        const remote = database();
        await remote.put(metadata("f:used", [winnerDeletion.id]) as never);
        await addTombstones(remote, [winnerDeletion]);
        const restore = vi.fn(async (deletion: GcDeletion) => {
            await remote.put({
                _id: deletion.id as DocumentID,
                type: EntryTypes.CHUNK,
                data: chunkBody(deletion.id),
            } as never);
        });
        restore.mockRejectedValueOnce(new Error("collector body is unavailable"));
        const allDocs = vi.spyOn(remote, "allDocs");

        await expect(
            settleRetiredGcMetadataReferences(remote, [winnerDeletion], verifyChunk, restore, () => {})
        ).resolves.toBe(false);
        await expect(
            settleRetiredGcMetadataReferences(remote, [winnerDeletion], verifyChunk, restore, () => {})
        ).resolves.toBe(true);
        const readsBeforeEmptyScope = allDocs.mock.calls.length;
        await expect(settleRetiredGcMetadataReferences(remote, [], verifyChunk, restore, () => {})).resolves.toBe(true);
        expect(allDocs).toHaveBeenCalledTimes(readsBeforeEmptyScope);
        expect(restore).toHaveBeenCalledTimes(2);
    });
});
