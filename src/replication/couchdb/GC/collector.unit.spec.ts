import { describe, expect, it, vi } from "vitest";
import { EntryTypes } from "../../../common/types.ts";
import type { DeviceAgreementAuthority, DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type { DeviceSyncSummaryParticipant } from "./deviceSyncSummary.ts";
import {
    GC_MAX_COLLECTION_CANDIDATES,
    cancelGcBatch,
    collectGcBatch,
    gcCollectionRunDocumentIds,
    readGcCollectionPlan,
    resumeGcBatch,
    type GcCollectionRequest,
    type GcCollectorIO,
} from "./collector.ts";
import { readGcDeletionIntent, type GcDeletionIntentEntry } from "./collectorRun.ts";
import { gcResultPageId, readGcGenerationResult, type GcDeletion } from "./generation.ts";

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
    const tombstones = new Map<string, Record<string, unknown>>();
    const rows = new Map<string, unknown>(candidates.map((item) => [item.id, live(item)]));
    const readDocument = vi.fn<GcCollectorIO["readDocument"]>(async (id) => structuredClone(documents.get(id)));
    const writeDocument = vi.fn<GcCollectorIO["writeDocument"]>(async (doc) => {
        const previous = documents.get(doc._id);
        if (previous?._rev !== doc._rev) {
            throw new Error("document revision conflict");
        }
        const version = previous ? Number(String(previous._rev).split("-")[1]) + 1 : 1;
        documents.set(doc._id, { ...structuredClone(doc), _rev: `0-${version}` });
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
        readRetainedChunks: vi.fn<GcCollectorIO["readRetainedChunks"]>(),
        readTombstone: vi.fn<GcCollectorIO["readTombstone"]>(async (id, rev) =>
            structuredClone(tombstones.get(`${id}/${rev}`))
        ),
        readDeletedLeafRevisions: vi.fn<(id: string, deletedWinner: string) => Promise<readonly string[]>>(
            async () => []
        ),
        closeLosingChunks: vi.fn<(losing: readonly GcDeletion[], controlRevision: string) => Promise<void>>(),
        stageCompletion: vi.fn<GcCollectorIO["stageCompletion"]>(async () => undefined),
        verifyChunk: vi.fn<GcCollectorIO["verifyChunk"]>(async (id, data) => id === data),
        deleteChunks: vi.fn<GcCollectorIO["deleteChunks"]>(async (sources) => sources.map(deleteSource)),
    };

    io.readRetainedChunks.mockImplementation(async (_plan, sources) => {
        const returns = io.retainChunks.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : []));
        const parts = await Promise.all(returns);
        const stored = new Map<string, string>(parts.flatMap((part) => [...part]));
        return new Map(
            sources.flatMap<[string, string]>(({ id }) => {
                const data = stored.get(id);
                return data === undefined ? [] : [[id, data]];
            })
        );
    });

    function deleteSource({ id, rev, marker }: GcDeletionIntentEntry) {
        const generation = Number(rev.split("-")[0]) + 1;
        const deletion = { id, rev: `${generation}-tombstone` };
        rows.set(id, deleted(deletion));
        tombstones.set(`${id}/${deletion.rev}`, {
            _id: id,
            _rev: deletion.rev,
            _deleted: true,
            type: "leaf",
            data: marker,
            _revisions: { start: generation, ids: ["tombstone", rev.split("-").slice(1).join("-")] },
        });
        return { ok: true, ...deletion };
    }

    return { io, rows, documents, tombstones, deleteSource, state: () => authority.gc };
}

function dormantDuplicate() {
    const scenario = fixture();
    const { io, rows, state, tombstones } = scenario;
    const [source] = candidates;
    const loser = { id: source.id, rev: "1-losing" };
    const loserTombstone = { id: source.id, rev: "2-winning-tombstone" };
    rows.set(source.id, live(source, { _conflicts: [loser.rev] }));
    io.closeLosingChunks.mockImplementation(async (losing, revision) => {
        expect(losing).toEqual([loser]);
        expect(revision).toBe("3-control");
        expect(state()).toMatchObject({ state: "deleting" });
        expect(io.deleteChunks).not.toHaveBeenCalled();
        const plan = await readGcCollectionPlan(io.readDocument, remoteId, request.runId);
        const intent = await readGcDeletionIntent(io, plan);
        expect(intent.entries).toEqual(candidates.map((candidate) => expect.objectContaining(candidate)));
        expect(await io.readRetainedChunks(plan, intent.entries)).toEqual(
            new Map(candidates.map(({ id }) => [id, id]))
        );
        tombstones.set(`${source.id}/${loserTombstone.rev}`, {
            _id: source.id,
            _rev: loserTombstone.rev,
            _deleted: true,
        });
        rows.set(source.id, live(source));
    });
    function deleteBehindWinner(chunk: GcDeletionIntentEntry) {
        expect(io.closeLosingChunks).toHaveBeenCalledOnce();
        const result = scenario.deleteSource(chunk);
        rows.set(source.id, deleted(loserTombstone));
        io.readDeletedLeafRevisions.mockResolvedValue([loserTombstone.rev, "1-unrelated", result.rev]);
        return result;
    }
    return { ...scenario, deleteBehindWinner, loserTombstone };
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
        io.deleteChunks.mockImplementation(async (sources, rev) => {
            expect(state()).toMatchObject({
                state: "deleting",
                runId: request.runId,
            });
            return deleteChunks(sources, rev);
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
        expect(io.deleteChunks).toHaveBeenCalledWith(
            candidates.map((item) => expect.objectContaining(item)),
            "3-control"
        );
        expect(io.compareAndSwapControl.mock.calls.map(([rev, , gc]) => [rev, gc.state])).toEqual([
            ["1-control", "preparing"],
            ["2-control", "deleting"],
            ["3-control", "open"],
        ]);
    });

    it("persists the exact marked deletion intent before sending a conditional write", async () => {
        const { io, documents } = fixture();
        const send = io.deleteChunks.getMockImplementation()!;
        let evidenceAtSend: readonly Record<string, unknown>[] = [];
        io.deleteChunks.mockImplementation(async (sources, rev) => {
            evidenceAtSend = [...documents.values()];
            const plan = await readGcCollectionPlan(io.readDocument, remoteId, request.runId);
            expect((await readGcDeletionIntent(io, plan)).entries).toEqual(sources);
            return send(sources, rev);
        });

        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "completed" });
        expect(evidenceAtSend).toHaveLength(2);
        const [instructions] = io.deleteChunks.mock.calls[0];
        expect(instructions).toEqual(
            candidates.map<GcDeletionIntentEntry>((item) => ({
                ...item,
                marker: expect.any(String),
                bodyDigest: expect.any(String),
                losing: [],
            }))
        );
        expect(new Set(instructions.map((item) => item.marker)).size).toBe(2);
    });

    it("stages the duplicate's recovery before closing its losing leaf and records the exact source deletion", async () => {
        const { io, deleteBehindWinner, deleteSource } = dormantDuplicate();
        io.deleteChunks.mockImplementation(async (sources) => {
            expect(sources).toEqual(candidates.map((candidate) => expect.objectContaining(candidate)));
            expect(io.readChunkRows).toHaveBeenLastCalledWith(["h:x"]);
            return sources.map((source) => (source.id === "h:x" ? deleteBehindWinner(source) : deleteSource(source)));
        });

        await expect(collectGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [
                { id: "h:x", rev: "2-tombstone" },
                { id: "h:y", rev: "4-tombstone" },
            ],
            skipped: [],
        });
        expect(io.readDeletedLeafRevisions).not.toHaveBeenCalled();
        expect(io.readTombstone).toHaveBeenCalledExactlyOnceWith("h:x", "2-tombstone");
    });

    it("keeps an independent candidate when the expected winner changes during duplicate closure", async () => {
        const { io, rows } = dormantDuplicate();
        const close = io.closeLosingChunks.getMockImplementation()!;
        io.closeLosingChunks.mockImplementation(async (losing, revision) => {
            await close(losing, revision);
            rows.set("h:x", live({ id: "h:x", rev: "3-new-live" }, { _conflicts: ["1-source"] }));
        });

        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
        expect(io.deleteChunks).toHaveBeenCalledWith([expect.objectContaining(candidates[1])], "3-control");
        expect(io.closeLosingChunks).toHaveBeenCalledOnce();
    });

    it("leaves the surviving branch alone when the planned winner changes before duplicate closure", async () => {
        const { io, rows } = dormantDuplicate();
        const swap = io.compareAndSwapControl.getMockImplementation()!;
        io.compareAndSwapControl.mockImplementation(async (revision, members, control) => {
            const next = await swap(revision, members, control);
            if (control.state === "deleting") {
                rows.set("h:x", live({ id: "h:x", rev: "1-losing" }));
            }
            return next;
        });

        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
        expect(io.closeLosingChunks).not.toHaveBeenCalled();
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

    it("safely skips held candidates, malformed conflict evidence, changed sources, and unavailable retained copies", async () => {
        const { io, rows, state } = fixture();
        const extra = [
            { id: "h:conflicted", rev: "1-source" },
            { id: "h:unavailable", rev: "1-source" },
            { id: "h:changed", rev: "1-source" },
        ];
        const all = [...candidates, ...extra];
        rows.set("h:conflicted", live(extra[0], { _conflicts: ["malformed"] }));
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
        expect(io.deleteChunks).toHaveBeenCalledWith([expect.objectContaining(candidates[1])], "3-control");
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1 });
    });

    it("includes a verified deletion while safely skipping an explicit conflict response", async () => {
        const { io, deleteSource, rows } = fixture();
        io.deleteChunks.mockImplementation(async ([x, y]) => {
            rows.set(x.id, live({ id: x.id, rev: "3-new-live" }));
            return [{ id: x.id, error: "conflict", status: 409 }, deleteSource(y)];
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
    });

    it("skips a successful write whose new live sibling survives all GC writes", async () => {
        const { io, rows, deleteSource } = fixture();
        io.deleteChunks.mockImplementationOnce(async ([x, y]) => {
            const first = deleteSource(x);
            rows.set(x.id, live({ id: x.id, rev: "1-sibling" }));
            return [first, deleteSource(y)];
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
    });

    it.each(["missing response row", "bare 404 row", "lost response", "tombstone absent"])(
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
                await expect(cancelGcBatch(request, io)).resolves.toEqual({ kind: "cancelled", runId: request.runId });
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

describe("interrupted CouchDB garbage collection", () => {
    it("proves the exact deletion behind a winning loser tombstone after the reply is lost", async () => {
        const { io, deleteBehindWinner, loserTombstone, state } = dormantDuplicate();
        io.deleteChunks.mockImplementationOnce(async (sources) => {
            const first = sources.find(({ id }) => id === "h:x");
            expect(first).toBeDefined();
            const marked = deleteBehindWinner(first!);
            const otherLeaves = Array.from({ length: 100 }, (_, index) => `2-other-${index}`);
            io.readDeletedLeafRevisions.mockResolvedValue([loserTombstone.rev, marked.rev, ...otherLeaves]);
            throw new Error("lost partial bulk response");
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        expect(state()).toMatchObject({ state: "deleting" });

        await expect(resumeGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [
                { id: "h:x", rev: "2-tombstone" },
                { id: "h:y", rev: "4-tombstone" },
            ],
            skipped: [],
        });
        expect(io.closeLosingChunks).toHaveBeenCalledOnce();
        expect(io.readDeletedLeafRevisions).toHaveBeenCalledExactlyOnceWith("h:x", loserTombstone.rev);
        expect(io.readTombstone.mock.calls).toEqual([
            ["h:x", loserTombstone.rev],
            ["h:x", "2-tombstone"],
        ]);
        expect(io.deleteChunks.mock.calls[1]).toEqual([[expect.objectContaining(candidates[1])], "4-control"]);
    });

    it("proves a lost deletion by intent marker and exact parent, and retries only the unchanged source", async () => {
        const { io, deleteSource, state } = fixture();
        io.deleteChunks.mockImplementationOnce(async ([first]) => {
            deleteSource(first);
            throw new Error("lost partial bulk response");
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        expect(state()).toMatchObject({ state: "deleting" });

        await expect(resumeGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [
                { id: "h:x", rev: "2-tombstone" },
                { id: "h:y", rev: "4-tombstone" },
            ],
            skipped: [],
        });
        expect(io.deleteChunks.mock.calls[1]).toEqual([[io.deleteChunks.mock.calls[0][0][1]], "4-control"]);
        expect(io.readTombstone).toHaveBeenCalledWith("h:x", "2-tombstone");
        expect(io.stageCompletion).toHaveBeenCalledWith(
            expect.objectContaining({ runId: request.runId }),
            expect.objectContaining({ state: "open", completedGeneration: 1 })
        );
    });

    it.each([
        "bare 404",
        "foreign marker",
        "wrong type",
        "wrong parent",
        "authorised losing leaf promoted",
        "new protection",
        "unavailable holder",
    ])("keeps the run locked with %s evidence", async (reason) => {
        const { io, deleteSource, state, rows, tombstones } = fixture();
        if (reason === "authorised losing leaf promoted") {
            rows.set("h:x", live(candidates[0], { _conflicts: ["1-losing"] }));
            io.closeLosingChunks.mockImplementationOnce(async () => {
                rows.set("h:x", live(candidates[0]));
            });
        }
        io.deleteChunks.mockImplementationOnce(async ([first]) => {
            if (reason !== "new protection") {
                deleteSource(first);
            }
            throw new Error("ambiguous bulk response");
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        const tombstone = tombstones.get("h:x/2-tombstone");
        switch (reason) {
            case "bare 404":
                rows.delete("h:x");
                break;
            case "foreign marker":
                tombstone!.data = "foreign";
                break;
            case "wrong type":
                tombstone!.type = "plain";
                break;
            case "wrong parent":
                tombstone!._revisions = { start: 2, ids: ["tombstone", "different"] };
                break;
            case "authorised losing leaf promoted":
                rows.set("h:x", live({ id: "h:x", rev: "1-losing" }));
                break;
            case "new protection":
                io.recheckCandidates.mockResolvedValue(new Set(["h:y"]));
                break;
            case "unavailable holder":
                io.readRetainedChunks.mockResolvedValue(new Map());
                break;
        }
        await expect(resumeGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        expect(state()).toMatchObject({ state: "reconciling", completedGeneration: 0 });
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });

    it("never resends writes after settlement, even when staging the result was interrupted", async () => {
        const { io, state, documents } = fixture();
        const page = gcResultPageId(remoteId, 1, 0);
        const write = io.writeDocument.getMockImplementation()!;
        io.writeDocument.mockImplementation(async (doc) => {
            if (doc._id === page && !documents.has(page)) {
                throw new Error("page not written");
            }
            return write(doc);
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        expect(state()).toMatchObject({ state: "deleting" });
        expect(gcCollectionRunDocumentIds(remoteId, request.runId).every((id) => documents.has(id))).toBe(true);

        io.writeDocument.mockImplementation(write);
        await expect(resumeGcBatch(request, io)).resolves.toMatchObject({ kind: "completed", generation: 1 });
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });

    it("resumes the interrupted page and publishes all 301 deletions under one GC generation", async () => {
        const { io, rows, state, deleteSource } = fixture();
        const selected = Array.from({ length: 301 }, (_, index) => ({ id: `h:page-${index}`, rev: "1-source" }));
        for (const source of selected) {
            rows.set(source.id, live(source));
        }
        const offered = { ...request, candidates: selected };
        io.deleteChunks.mockImplementationOnce(async (sources) => {
            expect(sources).toHaveLength(100);
            expect(state()).toMatchObject({ state: "deleting", completedGeneration: 0 });
            return sources.map(deleteSource);
        });
        io.deleteChunks.mockImplementationOnce(async (sources) => {
            expect(sources).toHaveLength(100);
            expect(state()).toMatchObject({ state: "deleting", completedGeneration: 0 });
            sources.slice(0, 30).forEach(deleteSource);
            throw new Error("response lost after the second request was partly applied");
        });

        await expect(collectGcBatch(offered, io)).resolves.toMatchObject({ kind: "interrupted" });
        expect(state()).toMatchObject({ state: "deleting", completedGeneration: 0 });
        expect(io.deleteChunks).toHaveBeenCalledTimes(2);
        await expect(resumeGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: selected.map(({ id }) => ({ id, rev: "2-tombstone" })),
            skipped: [],
        });
        expect(io.deleteChunks.mock.calls.map(([sources]) => sources.length)).toEqual([100, 100, 70, 100, 1]);
        expect(io.deleteChunks.mock.calls[2][0][0].id).toBe("h:page-130");
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1, result: { pageCount: 2 } });
    });

    it("leaves an oversized set of losing revisions and collects an independent candidate", async () => {
        const { io, rows, state } = fixture();
        const [large, small] = candidates;
        const conflicts = Array.from({ length: 30_000 }, (_, index) => `1-${index.toString(16).padStart(32, "0")}`);
        rows.set(large.id, live(large, { _conflicts: conflicts }));

        await expect(collectGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [{ id: small.id, rev: "4-tombstone" }],
            skipped: [large],
        });
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1 });
        expect(io.closeLosingChunks).not.toHaveBeenCalled();
    });

    it("holds a newly protected source on a later, never-sent page after an interruption", async () => {
        const { io, rows, state, deleteSource } = fixture();
        const selected = Array.from({ length: 102 }, (_, index) => ({ id: `h:later-${index}`, rev: "1-source" }));
        for (const source of selected) {
            rows.set(source.id, live(source));
        }
        const protectedLater = selected[100];
        io.deleteChunks.mockImplementationOnce(async (sources) => {
            expect(sources).toHaveLength(100);
            sources.forEach(deleteSource);
            throw new Error("response lost");
        });
        await expect(collectGcBatch({ ...request, candidates: selected }, io)).resolves.toMatchObject({ kind: "interrupted" });
        io.recheckCandidates.mockResolvedValue(new Set([selected[101].id]));
        await expect(resumeGcBatch(request, io)).resolves.toMatchObject({
            kind: "completed",
            generation: 1,
            skipped: [protectedLater],
        });
        expect(rows.get(protectedLater.id)).toEqual(live(protectedLater));
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1, result: { deletionCount: 101 } });
        expect(io.deleteChunks.mock.calls.map(([sources]) => sources.length)).toEqual([100, 1]);
    });

    it("settles Y after its lost response while X has a live revision outside every authorised write", async () => {
        const { io, rows, deleteSource, state } = fixture();
        rows.set("h:x", live(candidates[0], { _conflicts: ["1-losing"] }));
        io.closeLosingChunks.mockImplementationOnce(async () => {
            rows.set("h:x", live({ id: "h:x", rev: "3-new-live" }, { _conflicts: ["1-source"] }));
        });
        io.deleteChunks.mockImplementationOnce(async (sources) => {
            expect(sources.map(({ id }) => id)).toEqual(["h:y"]);
            sources.forEach(deleteSource);
            throw new Error("Y was deleted without a response");
        });
        await expect(collectGcBatch(request, io)).resolves.toMatchObject({ kind: "interrupted" });
        await expect(resumeGcBatch(request, io)).resolves.toEqual({
            kind: "completed",
            generation: 1,
            deletions: [{ id: "h:y", rev: "4-tombstone" }],
            skipped: [candidates[0]],
        });
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1 });
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });

    it("reads the exact already-open result after the control response is lost", async () => {
        const { io, state } = fixture();
        const cas = io.compareAndSwapControl.getMockImplementation()!;
        io.compareAndSwapControl.mockImplementation(async (rev, members, control) => {
            const next = await cas(rev, members, control);
            if (control.state === "open") {
                throw new Error("response lost after open CAS");
            }
            return next;
        });
        const completed = await collectGcBatch(request, io);
        expect(completed).toMatchObject({ kind: "completed", generation: 1 });
        expect(state()).toMatchObject({ state: "open", completedGeneration: 1 });
        await expect(resumeGcBatch(request, io)).resolves.toEqual(completed);
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });

    it("refuses resume or cancellation from a different physical enrolment", async () => {
        const { io } = fixture();
        io.deleteChunks.mockRejectedValueOnce(new Error("lost response"));
        await collectGcBatch(request, io);
        const different = { ...request, owner: { ...own, databaseId: "different" } };
        await expect(resumeGcBatch(different, io)).resolves.toEqual({ kind: "blocked", reason: "run-mismatch" });
        await expect(cancelGcBatch(request, io)).resolves.toEqual({ kind: "blocked", reason: "run-mismatch" });
        expect(io.compareAndSwapControl).toHaveBeenCalledTimes(2);
        expect(io.deleteChunks).toHaveBeenCalledOnce();
    });
});
