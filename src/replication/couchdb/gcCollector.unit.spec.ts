import { describe, expect, it, vi } from "vitest";
import { EntryTypes } from "../../common/types.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import {
    GC_MAX_COLLECTION_CANDIDATES,
    collectGcBatch,
    readGcCollectionPlan,
    type GcCollectionRequest,
    type GcCollectorIO,
} from "./gcCollector.ts";
import { gcResultPageId, readGcGenerationResult, type GcDeletion } from "./gcGeneration.ts";

const remoteId = "a".repeat(64);
const own = { deviceId: "collector", databaseId: "collector-local" };
const peer = { deviceId: "peer", databaseId: "peer-local" };
const floor = { publication: 3, fingerprint: "b".repeat(64), lastAppliedGC: 0 };
const members = [own, { ...peer, floor }];
const candidates = [
    { id: "h:x", rev: "1-source" },
    { id: "h:y", rev: "3-source" },
];
const request: GcCollectionRequest = {
    remoteId,
    owner: own,
    runId: "run",
    started: 123,
    candidates,
};

function head(member: DeviceAgreementMember, generation = 0): DeviceSyncSummaryParticipant {
    const { deviceId, databaseId, floor } = member;
    return {
        deviceId,
        status: "verified",
        databaseId,
        publication: floor?.publication ?? 1,
        fingerprint: floor?.fingerprint ?? "c".repeat(64),
        evidence: {
            databaseId,
            lastAppliedGC: generation,
            through: 1,
            anchors: [],
        },
    };
}

function live({ id, rev }: GcDeletion, extra?: object) {
    return {
        id,
        key: id,
        value: { rev },
        doc: { _id: id, _rev: rev, type: EntryTypes.CHUNK, data: id, ...extra },
    };
}

function deleted({ id, rev }: GcDeletion) {
    return { id, key: id, value: { rev, deleted: true }, doc: null as null };
}

function fixture(overrides: Partial<DeviceAgreementAuthority> = {}) {
    let authority: DeviceAgreementAuthority = {
        revision: "1-control",
        deviceIds: members.map(({ deviceId }) => deviceId),
        members,
        ...overrides,
    };
    const documents = new Map<string, Record<string, unknown>>();
    const rows = new Map<string, unknown>(candidates.map((item) => [item.id, live(item)]));
    const readDocument = vi.fn<GcCollectorIO["readDocument"]>(async (id) => structuredClone(documents.get(id)));
    const writeDocument = vi.fn<GcCollectorIO["writeDocument"]>(async (doc) => {
        if (documents.has(doc._id)) {
            throw new Error("unexpected document overwrite");
        }
        documents.set(doc._id, { ...structuredClone(doc), _rev: "0-1" });
    });
    const io = {
        readAuthority: vi.fn<GcCollectorIO["readAuthority"]>(async () => structuredClone(authority)),
        readHeads: vi.fn<GcCollectorIO["readHeads"]>(async () => members.map((member) => head(member))),
        checkPreviousRun: vi.fn<GcCollectorIO["checkPreviousRun"]>(async () => true),
        compareAndSwapControl: vi.fn<GcCollectorIO["compareAndSwapControl"]>(async (expected, members, gc) => {
            if (expected !== authority.revision) {
                throw new Error("control revision conflict");
            }
            const revision = `${Number(expected.split("-")[0]) + 1}-control`;
            authority = {
                ...authority,
                revision,
                members: structuredClone(members),
                gc: structuredClone(gc),
            };
            return revision;
        }),
        readDocument,
        writeDocument,
        recheckCandidates: vi.fn<GcCollectorIO["recheckCandidates"]>(
            async (plan) => new Set(plan.candidates.map(({ id }) => id))
        ),
        readChunkRows: vi.fn<GcCollectorIO["readChunkRows"]>(async (ids) =>
            ids.map((id) => rows.get(id) ?? { key: id, error: "not_found" })
        ),
        retainChunks: vi.fn<GcCollectorIO["retainChunks"]>(
            async (_plan, chunks) => new Map(chunks.map(({ id, data }) => [id, data]))
        ),
        verifyChunk: vi.fn<GcCollectorIO["verifyChunk"]>(async (id, data) => id === data),
        deleteChunks: vi.fn<GcCollectorIO["deleteChunks"]>(async (sources) => sources.map(deleteSource)),
    };

    function deleteSource({ id, rev }: GcDeletion) {
        const deletion = { id, rev: `${Number(rev.split("-")[0]) + 1}-tombstone` };
        rows.set(id, deleted(deletion));
        return { ok: true, ...deletion };
    }

    return { io, rows, documents, deleteSource, state: () => authority.gc };
}

describe("one CouchDB garbage collection batch", () => {
    it("locks the verified plan and opens the next generation only after exact result readback", async () => {
        const { io, state } = fixture();
        const cas = io.compareAndSwapControl.getMockImplementation()!;
        io.compareAndSwapControl.mockImplementation(async (rev, members, gc) => {
            if (gc.state === "preparing") {
                expect(await readGcCollectionPlan(io.readDocument, remoteId, request.runId)).toEqual({
                    ...request,
                    controlRevision: "1-control",
                    precedingGeneration: 0,
                    members,
                });
            }
            if (gc.state === "open") {
                expect(await readGcGenerationResult(io.readDocument, remoteId, gc)).toEqual([
                    { id: "h:x", rev: "2-tombstone" },
                    { id: "h:y", rev: "4-tombstone" },
                ]);
            }
            return cas(rev, members, gc);
        });
        const deleteChunks = io.deleteChunks.getMockImplementation()!;
        io.deleteChunks.mockImplementation(async (sources) => {
            expect(state()).toMatchObject({
                state: "deleting",
                runId: request.runId,
            });
            return deleteChunks(sources);
        });

        expect(await collectGcBatch(request, io)).toEqual({
            kind: "completed",
            generation: 1,
            deletions: [
                { id: "h:x", rev: "2-tombstone" },
                { id: "h:y", rev: "4-tombstone" },
            ],
            skipped: [],
        });
        expect(io.retainChunks).toHaveBeenCalledWith(
            expect.objectContaining({ runId: request.runId }),
            candidates.map((item) => ({ ...item, data: item.id }))
        );
        expect(io.deleteChunks).toHaveBeenCalledOnce();
        expect(io.deleteChunks).toHaveBeenCalledWith(candidates);
        expect(io.compareAndSwapControl.mock.calls.map(([rev, , gc]) => [rev, gc.state])).toEqual([
            ["1-control", "preparing"],
            ["2-control", "deleting"],
            ["3-control", "open"],
        ]);
    });

    it("admits one collector when two confirmed plans begin against the same revision", async () => {
        const { io } = fixture();
        const outcomes = await Promise.all([
            collectGcBatch(request, io),
            collectGcBatch({ ...request, runId: "competing-run" }, io),
        ]);
        expect(outcomes.map(({ kind }) => kind).sort()).toEqual(["completed", "interrupted"]);
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });

    it.each([
        ["missing", [head(own)]],
        ["unverified", [head(own), { deviceId: peer.deviceId, status: "unknown" }]],
        ["wrong database", [head(own), head({ ...peer, databaseId: "other" })]],
        ["generation ahead", [head(own), head(members[1], 1)]],
        ["publication below the floor", [head(own), head({ ...peer, floor: { ...floor, publication: 2 } })]],
        [
            "different floor fingerprint",
            [head(own), head({ ...peer, floor: { ...floor, fingerprint: "c".repeat(64) } })],
        ],
        ["duplicate", [head(own), head(members[1]), head(members[1])]],
    ] as const)("blocks a peer with a %s Head before writing a plan", async (_reason, heads) => {
        const { io } = fixture();
        io.readHeads.mockResolvedValue(heads);
        await expect(collectGcBatch(request, io)).resolves.toEqual({
            kind: "blocked",
            reason: "heads",
            deviceIds: [peer.deviceId],
        });
        expect(io.writeDocument).not.toHaveBeenCalled();
        expect(io.deleteChunks).not.toHaveBeenCalled();
    });

    it("requires the collector's own enrolled database rather than just a matching roster", async () => {
        const { io } = fixture({ members: [peer], deviceIds: [peer.deviceId] });
        await expect(collectGcBatch(request, io)).resolves.toEqual({
            kind: "blocked",
            reason: "membership",
        });
        expect(io.writeDocument).not.toHaveBeenCalled();
    });

    it("blocks a preceding generation while a verified Head is behind or the previous run is unsettled", async () => {
        const { io } = fixture({ gc: { state: "open", completedGeneration: 1 } });
        io.readHeads.mockResolvedValueOnce([head(own, 1), head(members[1])]);
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "blocked",
            reason: "heads",
            deviceIds: [peer.deviceId],
        });
        io.readHeads.mockResolvedValueOnce([head(own, 1), head(members[1], 1)]);
        io.checkPreviousRun.mockResolvedValue(false);
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "blocked",
            reason: "previous-run",
        });
        expect(io.writeDocument).not.toHaveBeenCalled();
    });

    it("rejects a plan above the candidate limit before opening the management store", async () => {
        const { io } = fixture();
        const candidates = Array.from({ length: GC_MAX_COLLECTION_CANDIDATES + 1 }, (_, index) => ({
            id: `h:${index}`,
            rev: "1-source",
        }));
        await expect(collectGcBatch({ ...request, candidates }, io)).rejects.toThrow("plan could not be verified");
        expect(io.readAuthority).not.toHaveBeenCalled();
    });

    it("blocks claims when stored plan contents do not match the confirmed plan", async () => {
        const { io } = fixture();
        const read = io.readDocument.getMockImplementation()!;
        io.readDocument.mockImplementation(async (id) => ({
            ...((await read(id)) as object),
            digest: "tampered",
        }));
        await expect(collectGcBatch(request, io)).rejects.toThrow("plan could not be verified");
        expect(io.compareAndSwapControl).not.toHaveBeenCalled();
    });

    it("safely skips held candidates, conflicts, changed sources, and unavailable retained copies", async () => {
        const { io, rows, state } = fixture();
        const extra = [
            { id: "h:conflicted", rev: "1-source" },
            { id: "h:unavailable", rev: "1-source" },
            { id: "h:changed", rev: "1-source" },
        ];
        const all = [...candidates, ...extra];
        rows.set("h:conflicted", live(extra[0], { _conflicts: ["1-other"] }));
        rows.set("h:unavailable", live(extra[1]));
        rows.set("h:changed", live(extra[2]));
        io.recheckCandidates.mockResolvedValue(new Set(all.slice(1).map(({ id }) => id)));
        io.retainChunks.mockImplementation(async () => {
            rows.set("h:changed", live({ id: "h:changed", rev: "2-other" }));
            return new Map([
                ["h:y", "h:y"],
                ["h:unavailable", "different bytes"],
                ["h:changed", "h:changed"],
            ]);
        });

        await expect(collectGcBatch({ ...request, candidates: all }, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0], ...extra],
        });
        expect(io.deleteChunks).toHaveBeenCalledWith([candidates[1]]);
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1 });
    });

    it("includes a verified deletion while safely skipping an explicit conflict response", async () => {
        const { io, deleteSource } = fixture();
        io.deleteChunks.mockImplementation(async ([x, y]) => [
            { id: x.id, error: "conflict", status: 409 },
            deleteSource(y),
        ]);
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
    });

    it.each(["missing response row", "bare 404 row", "lost response", "tombstone absent", "live sibling"])(
        "keeps the plan locked after %s",
        async (reason) => {
            const { io, state, rows, documents, deleteSource } = fixture();
            io.deleteChunks.mockImplementation(async ([x, y]) => {
                const first = deleteSource(x);
                switch (reason) {
                    case "missing response row":
                        return [first];
                    case "bare 404 row":
                        return [first, { id: y.id, error: "not_found", status: 404 }];
                    case "lost response":
                        throw new Error("lost bulk response");
                    case "tombstone absent":
                        rows.delete(x.id);
                        break;
                    case "live sibling":
                        rows.set(x.id, live({ id: x.id, rev: "1-sibling" }));
                        break;
                }
                return [first, deleteSource(y)];
            });

            await expect(collectGcBatch(request, io)).resolves.toMatchObject({
                kind: "interrupted",
                runId: request.runId,
            });
            expect(state()).toMatchObject({
                state: "deleting",
                completedGeneration: 0,
            });
            expect(documents.has(gcResultPageId(remoteId, 1, 0))).toBe(false);
        }
    );

    it("keeps the run locked when the result cannot be read back", async () => {
        const { io, state } = fixture();
        const read = io.readDocument.getMockImplementation()!;
        io.readDocument.mockImplementation(async (id) =>
            id === gcResultPageId(remoteId, 1, 0) ? undefined : read(id)
        );
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "interrupted",
            runId: request.runId,
        });
        expect(state()).toMatchObject({
            state: "deleting",
            completedGeneration: 0,
        });
    });

    it("never issues a deletion when cancellation wins the preparing control revision", async () => {
        const { io, state } = fixture();
        const cas = io.compareAndSwapControl.getMockImplementation()!;
        io.compareAndSwapControl.mockImplementation(async (rev, members, gc) => {
            if (gc.state === "deleting") {
                await cas(rev, members, { state: "open", completedGeneration: 0 });
            }
            return cas(rev, members, gc);
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "interrupted",
            runId: request.runId,
        });
        expect(state()).toEqual({ state: "open", completedGeneration: 0 });
        expect(io.deleteChunks).not.toHaveBeenCalled();
    });
});
