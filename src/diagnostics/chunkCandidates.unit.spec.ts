import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import type { DocumentID, EntryDoc } from "../common/types.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "../replication/couchdb/GC/deviceAgreementAuthority.ts";
import {
    DiagnosticReadError,
    createLocalDiagnosticSource,
    inspectChunkCandidates,
    type ChunkCandidateFileEvidence,
    type DiagnosticDatabaseSource,
    type DiagnosticRevisionRequest,
    type DiagnosticRevisionReadResult,
} from "./index.ts";

PouchDB.plugin(MemoryAdapter);

let databaseSequence = 0;

type FixtureRevision = EntryDoc & { _revisions: { start: number; ids: string[] } };

function revision(id: string, path: string[], children: string[], fields: object = {}): FixtureRevision {
    return {
        _id: id,
        _rev: `${path.length}-${path.at(-1)}`,
        _revisions: { start: path.length, ids: [...path].reverse() },
        type: "plain",
        path: id,
        children,
        ...fields,
    } as FixtureRevision;
}

function participant(id: string, files: readonly ChunkCandidateFileEvidence[] = []) {
    return { id, evidence: { coverage: { status: "complete" as const }, files } };
}

function agreementControl(id: string = DEVICE_AGREEMENT_CONTROL_ID, fields: object = {}): FixtureRevision {
    return {
        _id: id,
        _rev: "1-authority",
        _revisions: { start: 1, ids: ["authority"] },
        version: 1,
        remoteId: "a".repeat(64),
        members: [
            {
                deviceId: "observed-device",
                databaseId: "physical-db",
                floor: { publication: 2, fingerprint: "b".repeat(64), lastAppliedGC: 1 },
            },
        ],
        ...fields,
    } as unknown as FixtureRevision;
}

describe("GC V4 candidate inspection", () => {
    let remote: PouchDB.Database<EntryDoc>;

    beforeEach(() => {
        remote = new PouchDB<EntryDoc>(`diagnostic-gc-${++databaseSequence}`, { adapter: "memory" });
    });

    afterEach(async () => {
        await remote.destroy();
    });

    async function store(revisions: FixtureRevision[], chunks: string[]) {
        await remote.bulkDocs(revisions, { new_edits: false });
        await remote.bulkDocs(chunks.map((id) => ({ _id: id as DocumentID, type: "leaf" as const, data: id })));
    }

    function sourceWithRevisionPaths(overrides: Record<string, DiagnosticReadError> = {}) {
        async function readExact({ id, rev }: DiagnosticRevisionRequest): Promise<EntryDoc> {
            if (overrides[rev]) throw overrides[rev];
            try {
                return await remote.get(id, { rev, revs: true });
            } catch (error) {
                if (typeof error === "object" && error !== null && "status" in error && error.status === 404) {
                    throw new DiagnosticReadError("revision-unavailable", true);
                }
                throw error;
            }
        }
        const getRevisions = vi.fn(
            async (requests: readonly DiagnosticRevisionRequest[]) =>
                await Promise.all(
                    requests.map(async (request): Promise<DiagnosticRevisionReadResult> => {
                        try {
                            return { ...request, document: await readExact(request) };
                        } catch (error) {
                            return { ...request, error };
                        }
                    })
                )
        );
        return {
            ...createLocalDiagnosticSource(remote),
            getRevisions,
            get: vi.fn<DiagnosticDatabaseSource["get"]>((id, options) => readExact({ id, rev: options?.rev ?? "" })),
        };
    }

    it("reads CouchDB revision paths in batches and skips only confirmed missing intermediates", async () => {
        const id = "couchdb.md";
        const hashes = ["discarded", "previous", "agreed", "compacted", "intermediate", "head"];
        const chunkIds = hashes.map((hash) => `h:${hash}`);
        await store(
            hashes.flatMap((hash, index) =>
                hash === "compacted" ? [] : [revision(id, hashes.slice(0, index + 1), [chunkIds[index]])]
            ),
            [...chunkIds, "h:orphan"]
        );
        const agreements = { latest: "3-agreed", previous: "2-previous" };
        const participants = [participant("A", [{ id, agreements }])];
        const source = sourceWithRevisionPaths();

        expect(await inspectChunkCandidates({ source, participants })).toMatchObject({
            status: "complete",
            protected: ["h:agreed", "h:head", "h:intermediate", "h:previous"],
            candidates: ["h:compacted", "h:discarded", "h:orphan"],
            held: [],
        });
        expect(source.get).not.toHaveBeenCalled();
        const batches = source.getRevisions.mock.calls.map(([batch]) => batch.map(({ rev }) => rev).sort());
        expect(batches).toEqual([["6-head"], ["2-previous", "3-agreed", "4-compacted", "5-intermediate"]]);
        expect(source.getRevisions.mock.calls.every(([batch]) => batch.every((request) => request.id === id))).toBe(
            true
        );

        const denied = sourceWithRevisionPaths({ "5-intermediate": new DiagnosticReadError("document-unreadable") });
        expect(await inspectChunkCandidates({ source: denied, participants })).toMatchObject({
            status: "partial",
            candidates: [],
            held: ["h:compacted", "h:discarded", "h:intermediate", "h:orphan"],
            issues: [{ reason: "revision-unavailable", id, revision: "5-intermediate" }],
        });
    });

    it("resolves a protection-only revision without widening the qualified interval", async () => {
        const id = "readmission.md";
        const path = ["discarded", "oldPoint", "previous", "latest"];
        const chunks = ["h:discarded", "h:old-point", "h:previous", "h:latest", "h:orphan"];
        await store(
            path.map((_, index) => revision(id, path.slice(0, index + 1), [chunks[index]])),
            chunks
        );
        const agreements = { latest: "4-latest", previous: "3-previous" };
        const participants = [participant("A", [{ id, agreements, revisions: [{ revision: "2-oldPoint" }] }])];
        const source = sourceWithRevisionPaths();
        expect(await inspectChunkCandidates({ source, participants })).toMatchObject({
            status: "complete",
            protected: ["h:latest", "h:old-point", "h:previous"],
            candidates: ["h:discarded", "h:orphan"],
            held: [],
        });

        const denied = sourceWithRevisionPaths({ "2-oldPoint": new DiagnosticReadError("document-unreadable") });
        expect(await inspectChunkCandidates({ source: denied, participants })).toMatchObject({
            status: "partial",
            protected: ["h:latest", "h:previous"],
            candidates: [],
            held: ["h:discarded", "h:old-point", "h:orphan"],
            issues: [{ reason: "revision-unavailable", id, revision: "2-oldPoint" }],
        });
        const exact = [
            participant("A", [{ id, agreements, revisions: [{ revision: "2-oldPoint", chunkIds: ["h:old-point"] }] }]),
        ];
        expect(await inspectChunkCandidates({ source: denied, participants: exact })).toMatchObject({
            status: "complete",
            protected: ["h:latest", "h:old-point", "h:previous"],
            candidates: ["h:discarded", "h:orphan"],
            held: [],
        });
    });

    it("protects the nearest readable shared revision below a compacted common point", async () => {
        const id = "compacted-conflict.md";
        const path = ["discarded", "previous", "olderBase", "compactedBase"];
        await store(
            [
                revision(id, path.slice(0, 1), ["h:discarded"]),
                revision(id, path.slice(0, 2), ["h:previous"]),
                revision(id, path.slice(0, 3), ["h:older-base"]),
                revision(id, [...path, "left"], ["h:left"]),
                revision(id, [...path, "right"], ["h:right"]),
            ],
            ["h:discarded", "h:previous", "h:older-base", "h:compacted-base", "h:left", "h:right", "h:orphan"]
        );
        const source = sourceWithRevisionPaths();
        expect(
            await inspectChunkCandidates({
                source,
                participants: [
                    participant("A", [
                        {
                            id,
                            agreements: { latest: "4-compactedBase", previous: "2-previous" },
                            revisions: [{ revision: "4-compactedBase", chunkIds: ["h:compacted-base"] }],
                        },
                    ]),
                ],
            })
        ).toMatchObject({
            status: "complete",
            protected: ["h:compacted-base", "h:left", "h:older-base", "h:previous", "h:right"],
            candidates: ["h:discarded", "h:orphan"],
        });
        const batches = source.getRevisions.mock.calls.map(([batch]) => batch.map(({ rev }) => rev).sort());
        expect(batches).toEqual([["5-left", "5-right"], ["2-previous", "4-compactedBase"], ["3-olderBase"]]);
    });

    it("holds when the known shared ancestry has no readable body or exact participant references", async () => {
        const id = "unavailable-base.md";
        await store(
            [revision(id, ["root", "base", "left"], ["h:left"]), revision(id, ["root", "base", "right"], ["h:right"])],
            ["h:base", "h:left", "h:right", "h:orphan"]
        );
        const source = sourceWithRevisionPaths();
        expect(await inspectChunkCandidates({ source, participants: [participant("A")] })).toMatchObject({
            status: "partial",
            protected: ["h:left", "h:right"],
            candidates: [],
            held: ["h:base", "h:orphan"],
            issues: [{ reason: "revision-unavailable", id, revision: "2-base" }],
        });
        expect(
            await inspectChunkCandidates({
                source,
                participants: [participant("A", [{ id, revisions: [{ revision: "2-base", chunkIds: ["h:base"] }] }])],
            })
        ).toMatchObject({ status: "complete", protected: ["h:base", "h:left", "h:right"], candidates: ["h:orphan"] });
    });

    it("holds alternatives when an exact head has a malformed revision path", async () => {
        const id = "malformed-ancestry.md";
        const head = revision(id, ["root", "head"], ["h:head"]);
        await store([head], ["h:head", "h:orphan"]);
        const source = sourceWithRevisionPaths();
        const malformed = { ...head, _revisions: { start: 2, ids: ["wrong", "root"] } };
        source.getRevisions.mockResolvedValueOnce([{ id, rev: "2-head", document: malformed }]);
        expect(await inspectChunkCandidates({ source, participants: [] })).toMatchObject({
            status: "partial",
            protected: ["h:head"],
            candidates: [],
            held: ["h:orphan"],
            issues: [{ reason: "revision-history-unavailable", id, revision: "2-head" }],
        });
    });

    it("uses the observers' distinct agreements and reads references outside the output range", async () => {
        const id = "a.md";
        const history = ["root", "beforeA", "discard", "beforeB", "agreedA", "agreedB", "between", "head"];
        const refs = [
            "h:10-shared",
            "h:11-beforeA",
            "h:12-discarded-interval",
            "h:13-beforeB",
            "h:14-agreedA",
            "h:15-agreedB",
            "h:16-protected-interval",
            "h:17-head",
        ];
        const orphan = "h:18-orphan";
        await store(
            [
                ...history.map((_, index) => revision(id, history.slice(0, index + 1), [refs[index]])),
                revision("z-outside.md", ["other"], [refs[0], refs[0]]),
            ],
            [...refs, orphan, "h:20-outside", "h:19-deleted"]
        );
        await remote.remove(await remote.get("h:19-deleted"));

        const source = createLocalDiagnosticSource(remote);
        const infoBefore = await remote.info();
        const read = vi.spyOn(source, "get");
        const result = await inspectChunkCandidates({
            source,
            participants: [
                participant("A", [{ id, agreements: { latest: "5-agreedA", previous: "2-beforeA" } }]),
                participant("B", [{ id, agreements: { latest: "6-agreedB", previous: "4-beforeB" } }]),
            ],
            range: { startInclusive: "h:10", endExclusive: "h:20" },
        });

        expect(result).toMatchObject({
            status: "complete",
            protected: refs.filter((id) => id !== "h:12-discarded-interval"),
            candidates: ["h:12-discarded-interval", orphan],
            held: [],
            coverage: { documentsInspected: 2, enumerationComplete: true, changedDuringRun: false },
        });
        expect(read.mock.calls.every(([id]) => !id.startsWith("h:"))).toBe(true);
        expect((await remote.info()).update_seq).toBe(infoBefore.update_seq);
    });

    it("uses all live branches when current conflict histories contain divergent observer points", async () => {
        const id = "conflicted.md";
        await store(
            [
                revision(id, ["root"], ["h:root"]),
                revision(id, ["root", "common"], ["h:base"]),
                revision(id, ["root", "common", "left"], ["h:left"]),
                revision(id, ["root", "common", "left", "leftHead"], ["h:left-head"]),
                revision(id, ["root", "common", "right"], ["h:right"]),
                revision(id, ["root", "common", "right", "rightHead"], ["h:right-head"]),
            ],
            ["h:root", "h:base", "h:left", "h:left-head", "h:right", "h:right-head", "h:orphan"]
        );
        const result = await inspectChunkCandidates({
            source: createLocalDiagnosticSource(remote),
            participants: [
                participant("A", [{ id, agreements: { latest: "3-left", previous: "2-common" } }]),
                participant("B", [
                    { id, anchor: "4-rightHead", agreements: { latest: "3-right", previous: "2-common" } },
                ]),
            ],
        });
        expect(result).toMatchObject({
            status: "complete",
            protected: ["h:base", "h:left", "h:left-head", "h:right", "h:right-head", "h:root"],
            candidates: ["h:orphan"],
            coverage: { documentsRetainingAllAvailableHistory: 1 },
        });
    });

    it("protects both merge bases of three live leaves, other files, and reported revisions in either leaf order", async () => {
        const forward = "three-way-forward.md";
        const reverse = "three-way-reverse.md";
        const branches = (id: string, prefix: string) => [
            revision(id, ["root"], [`h:${prefix}-root-base`]),
            revision(id, ["root", "left"], [`h:${prefix}-left-branch`]),
            revision(id, ["root", "left", "a"], [`h:${prefix}-leaf-a`]),
            revision(id, ["root", "right"], [`h:${prefix}-right-branch`]),
            revision(id, ["root", "right", "bc"], [`h:${prefix}-bc-base`]),
            revision(id, ["root", "right", "bc", "b"], [`h:${prefix}-leaf-b`]),
            revision(id, ["root", "right", "bc", "c"], [`h:${prefix}-leaf-c`]),
        ];
        const branchReferences = (prefix: string) => [
            `h:${prefix}-root-base`,
            `h:${prefix}-left-branch`,
            `h:${prefix}-leaf-a`,
            `h:${prefix}-right-branch`,
            `h:${prefix}-bc-base`,
            `h:${prefix}-leaf-b`,
            `h:${prefix}-leaf-c`,
        ];
        await store(
            [
                ...branches(forward, "forward"),
                ...branches(reverse, "reverse").reverse(),
                revision("other-file.md", ["head"], ["h:shared", "h:other-file"]),
            ],
            [
                ...branchReferences("forward"),
                ...branchReferences("reverse"),
                "h:shared",
                "h:other-file",
                "h:reported-only",
                "h:orphan",
            ]
        );

        const localSource = createLocalDiagnosticSource(remote);
        const enumerateLeaves = localSource.enumerateLeaves!;
        const source: DiagnosticDatabaseSource = {
            ...localSource,
            async *enumerateLeaves() {
                for await (const leaves of enumerateLeaves()) {
                    if (leaves.id === forward) {
                        yield { ...leaves, revisions: [...leaves.revisions].sort() };
                    } else if (leaves.id === reverse) {
                        yield { ...leaves, revisions: [...leaves.revisions].sort().reverse() };
                    } else {
                        yield leaves;
                    }
                }
            },
        };

        const result = await inspectChunkCandidates({
            source,
            participants: [
                participant("A", [
                    {
                        id: forward,
                        revisions: [{ revision: "9-reported", chunkIds: ["h:shared", "h:reported-only"] }],
                    },
                ]),
            ],
        });

        expect(result.status).toBe("complete");
        expect(result.protected).toEqual(
            expect.arrayContaining([
                ...branchReferences("forward"),
                ...branchReferences("reverse"),
                "h:shared",
                "h:other-file",
                "h:reported-only",
            ])
        );
        for (const id of result.protected) {
            expect(result.candidates).not.toContain(id);
        }
        expect(result.candidates).toContain("h:orphan");
    });

    it("protects the live conflict divergence, its nearest available shared ancestor, and a deleted branch anchor", async () => {
        const conflict = "active-conflict.md";
        const resolved = "resolved.md";
        await store(
            [
                revision(conflict, ["root"], ["h:obsolete"]),
                revision(conflict, ["root", "previous"], ["h:previous"]),
                revision(conflict, ["root", "previous", "latest"], ["h:latest"]),
                revision(conflict, ["root", "previous", "latest", "base"], ["h:base"]),
                revision(conflict, ["root", "previous", "latest", "base", "left"], ["h:divergence"]),
                revision(conflict, ["root", "previous", "latest", "base", "left", "leftHead"], ["h:left"]),
                revision(conflict, ["root", "previous", "latest", "base", "right"], ["h:right"]),
                revision(resolved, ["root"], []),
                revision(resolved, ["root", "previous"], []),
                revision(resolved, ["root", "previous", "latest"], []),
                revision(resolved, ["root", "previous", "latest", "live"], ["h:live"]),
                revision(resolved, ["root", "previous", "latest", "deletedAnchor"], ["h:anchor"], { _deleted: true }),
            ],
            [
                "h:obsolete",
                "h:previous",
                "h:latest",
                "h:base",
                "h:divergence",
                "h:left",
                "h:right",
                "h:live",
                "h:anchor",
            ]
        );
        const agreements = { latest: "3-latest", previous: "2-previous" };
        const result = await inspectChunkCandidates({
            source: createLocalDiagnosticSource(remote),
            participants: [
                participant("A", [
                    { id: conflict, agreements },
                    { id: resolved, anchor: "4-deletedAnchor", agreements },
                ]),
            ],
        });
        expect(result).toMatchObject({
            status: "complete",
            protected: ["h:anchor", "h:base", "h:divergence", "h:latest", "h:left", "h:live", "h:previous", "h:right"],
            candidates: ["h:obsolete"],
        });
    });

    it("allows missing straight-line revisions and requires exact references for an unavailable agreement body", async () => {
        const id = "sparse.md";
        await store(
            [
                revision(id, ["previous"], ["h:previous"]),
                revision(id, ["previous", "missingPrevious", "latest"], ["h:latest"]),
                revision(id, ["previous", "missingPrevious", "latest", "missingIntermediate", "head"], ["h:head"]),
            ],
            ["h:previous", "h:missing-previous", "h:latest", "h:missing-intermediate", "h:head", "h:orphan"]
        );
        const source = createLocalDiagnosticSource(remote);
        const head = await remote.get(id, { revs_info: true });
        expect(head._revs_info).toEqual(
            expect.arrayContaining([
                { rev: "2-missingPrevious", status: "missing" },
                { rev: "4-missingIntermediate", status: "missing" },
            ])
        );
        const agreements = { latest: "3-latest", previous: "1-previous" };
        const readMissingRevisionReferences = vi.fn(
            async (): Promise<readonly string[] | undefined> => ["h:missing-previous"]
        );
        expect(
            await inspectChunkCandidates({
                source,
                participants: [participant("A", [{ id, agreements }])],
                readMissingRevisionReferences,
            })
        ).toMatchObject({
            status: "complete",
            candidates: ["h:missing-intermediate", "h:missing-previous", "h:orphan"],
            protected: ["h:head", "h:latest", "h:previous"],
        });
        expect(readMissingRevisionReferences).not.toHaveBeenCalled();

        const compactedAgreement = { latest: "3-latest", previous: "2-missingPrevious" };
        expect(
            await inspectChunkCandidates({
                source,
                participants: [participant("A", [{ id, agreements: compactedAgreement }])],
            })
        ).toMatchObject({
            status: "partial",
            candidates: [],
            held: ["h:missing-intermediate", "h:missing-previous", "h:orphan", "h:previous"],
            issues: [{ reason: "revision-unavailable", id, revision: "2-missingPrevious" }],
        });
        const participants = [participant("A", [{ id, agreements: compactedAgreement }])];
        expect(await inspectChunkCandidates({ source, participants, readMissingRevisionReferences })).toMatchObject({
            status: "complete",
            protected: ["h:head", "h:latest", "h:missing-previous"],
            candidates: ["h:missing-intermediate", "h:orphan", "h:previous"],
        });
        expect(readMissingRevisionReferences).toHaveBeenCalledExactlyOnceWith(id, "2-missingPrevious");

        readMissingRevisionReferences.mockClear();
        const denied = sourceWithRevisionPaths({ "2-missingPrevious": new DiagnosticReadError("document-unreadable") });
        expect(
            await inspectChunkCandidates({ source: denied, participants, readMissingRevisionReferences })
        ).toMatchObject({
            status: "partial",
            candidates: [],
            issues: [{ reason: "revision-unavailable", id, revision: "2-missingPrevious" }],
        });
        expect(readMissingRevisionReferences).not.toHaveBeenCalled();

        readMissingRevisionReferences.mockResolvedValueOnce([]);
        expect(await inspectChunkCandidates({ source, participants, readMissingRevisionReferences })).toMatchObject({
            status: "complete",
            protected: ["h:head", "h:latest"],
            candidates: ["h:missing-intermediate", "h:missing-previous", "h:orphan", "h:previous"],
        });

        readMissingRevisionReferences.mockResolvedValueOnce(["h:missing-previous", "not-a-chunk"]);
        expect(await inspectChunkCandidates({ source, participants, readMissingRevisionReferences })).toMatchObject({
            status: "partial",
            protected: ["h:head", "h:latest"],
            candidates: [],
            issues: [{ reason: "revision-unavailable", id, revision: "2-missingPrevious" }],
        });

        expect(
            await inspectChunkCandidates({
                source,
                readMissingRevisionReferences,
                participants: [
                    {
                        id: "A",
                        evidence: { coverage: { status: "partial" }, files: [{ id, agreements: compactedAgreement }] },
                    },
                ],
            })
        ).toMatchObject({
            status: "partial",
            protected: ["h:head", "h:latest", "h:missing-previous"],
            candidates: [],
            held: ["h:missing-intermediate", "h:orphan", "h:previous"],
        });

        readMissingRevisionReferences.mockClear();
        expect(
            await inspectChunkCandidates({
                source,
                readMissingRevisionReferences,
                participants: [
                    participant("A", [
                        {
                            id,
                            agreements: compactedAgreement,
                            revisions: [{ revision: "2-missingPrevious", chunkIds: ["h:missing-previous"] }],
                        },
                    ]),
                ],
            })
        ).toMatchObject({
            status: "complete",
            protected: ["h:head", "h:latest", "h:missing-previous"],
            candidates: ["h:missing-intermediate", "h:orphan", "h:previous"],
        });
        expect(readMissingRevisionReferences).not.toHaveBeenCalled();
    });

    it("allows a compacted intermediate only when all required references are still known", async () => {
        const id = "compacted.md";
        const hashes = ["previous", "agreed", "intermediate", "head"];
        const chunkIds = ["h:previous", "h:agreed", "h:intermediate", "h:head"];
        await store(
            hashes.map((_, index) => revision(id, hashes.slice(0, index + 1), [chunkIds[index]])),
            [...chunkIds, "h:orphan"]
        );
        const source = createLocalDiagnosticSource(remote);
        const agreements = { latest: "2-agreed", previous: "1-previous" };
        expect(
            await inspectChunkCandidates({ source, participants: [participant("A", [{ id, agreements }])] })
        ).toMatchObject({
            status: "complete",
            protected: [...chunkIds].sort(),
            candidates: ["h:orphan"],
        });
        await remote.compact();
        await expect(remote.get(id, { rev: "3-intermediate" })).rejects.toMatchObject({ status: 404 });
        expect(
            await inspectChunkCandidates({ source, participants: [participant("A", [{ id, agreements }])] })
        ).toMatchObject({
            status: "partial",
            protected: ["h:head"],
            candidates: [],
            held: ["h:agreed", "h:intermediate", "h:orphan", "h:previous"],
        });
        const revisions = [
            { revision: "2-agreed", chunkIds: ["h:agreed"] },
            { revision: "1-previous", chunkIds: ["h:previous"] },
        ];
        expect(
            await inspectChunkCandidates({ source, participants: [participant("A", [{ id, agreements, revisions }])] })
        ).toMatchObject({
            status: "complete",
            protected: ["h:agreed", "h:head", "h:previous"],
            candidates: ["h:intermediate", "h:orphan"],
        });
    });

    it("retains every available revision when a preceding agreement has never been observed", async () => {
        const id = "initial.md";
        await store(
            [
                revision(id, ["old"], ["h:old"]),
                revision(id, ["old", "agreed"], ["h:agreed"]),
                revision(id, ["old", "agreed", "head"], ["h:head"]),
            ],
            ["h:old", "h:agreed", "h:head", "h:orphan"]
        );

        expect(
            await inspectChunkCandidates({
                source: createLocalDiagnosticSource(remote),
                participants: [participant("A", [{ id, agreements: { latest: "2-agreed" } }])],
            })
        ).toMatchObject({
            status: "complete",
            protected: ["h:agreed", "h:head", "h:old"],
            candidates: ["h:orphan"],
            coverage: { documentsRetainingAllAvailableHistory: 1 },
        });
    });

    it("keeps positive device-only and unsent evidence when other participant coverage is incomplete", async () => {
        await store(
            [revision("remote.md", ["head"], ["h:head"])],
            ["h:head", "h:device-anchor", "h:device-earlier-revision", "h:pending", "h:unknown", "h:orphan"]
        );
        const source = createLocalDiagnosticSource(remote);
        const device = {
            id: "A",
            evidence: {
                coverage: { status: "complete" as const },
                pendingChunkIds: ["h:pending", "h:pending"],
                files: [
                    {
                        id: "not-yet-pushed.md",
                        anchor: "2-device",
                        revisions: [
                            { revision: "2-device", chunkIds: ["h:device-anchor"] },
                            { revision: "1-earlier", chunkIds: ["h:device-earlier-revision"] },
                        ],
                    },
                ],
            },
        };
        const protectedIds = ["h:device-anchor", "h:device-earlier-revision", "h:head", "h:pending"];
        expect(
            await inspectChunkCandidates({
                source,
                participants: [
                    device,
                    {
                        id: "B",
                        evidence: {
                            coverage: { status: "partial", possibleChunkIds: ["h:unknown", "h:head"] },
                            files: [],
                        },
                    },
                ],
            })
        ).toMatchObject({
            status: "partial",
            protected: protectedIds,
            candidates: ["h:orphan"],
            held: ["h:unknown"],
            issues: [{ reason: "participant-coverage", participant: "B", scope: "bounded" }],
        });
        expect(await inspectChunkCandidates({ source, participants: [device, { id: "B" }] })).toMatchObject({
            status: "partial",
            protected: protectedIds,
            candidates: [],
            held: ["h:orphan", "h:unknown"],
            issues: [{ reason: "participant-coverage", participant: "B", scope: "all" }],
        });
    });

    it("uses legacy and special children without treating unknown references as absence", async () => {
        await store(
            [
                revision("legacy.md", ["legacy"], ["h:legacy"], { type: "notes" }),
                revision("i:internal.conf", ["internal"], ["h:internal"], { type: "internalfile" }),
                revision("obsydian_livesync_version", ["version"], [], { type: "versioninfo", children: undefined }),
                revision("inline.md", ["inline"], [], {
                    type: undefined,
                    data: ["legacy inline"],
                    children: undefined,
                }),
            ],
            ["h:legacy", "h:internal", "h:partial-positive", "h:orphan"]
        );
        const source = createLocalDiagnosticSource(remote);
        expect(await inspectChunkCandidates({ source, participants: [] })).toMatchObject({
            status: "complete",
            protected: ["h:internal", "h:legacy"],
            candidates: ["h:orphan", "h:partial-positive"],
        });
        await remote.put(
            revision("unknown.md", ["unknown"], ["h:partial-positive"], {
                children: ["h:partial-positive", { futureFormat: "h:orphan" }],
            }),
            { new_edits: false } as PouchDB.Core.PutOptions
        );
        expect(await inspectChunkCandidates({ source, participants: [] })).toMatchObject({
            status: "partial",
            protected: ["h:internal", "h:legacy", "h:partial-positive"],
            candidates: [],
            held: ["h:orphan"],
            issues: [{ reason: "unsupported-references", id: "unknown.md", revision: "1-unknown" }],
        });
    });

    it("continues inspecting candidates when a supported GC control document is present", async () => {
        await store([agreementControl()], ["h:orphan"]);
        expect(await inspectChunkCandidates({ source: sourceWithRevisionPaths(), participants: [] })).toMatchObject({
            status: "complete",
            protected: [],
            candidates: ["h:orphan"],
            held: [],
            issues: [],
        });
    });

    it("protects Metadata references from a conflicting leaf under the control ID", async () => {
        const id = DEVICE_AGREEMENT_CONTROL_ID;
        await store([agreementControl(), revision(id, ["file"], ["h:live"])], ["h:live", "h:orphan"]);
        const result = await inspectChunkCandidates({ source: sourceWithRevisionPaths(), participants: [] });
        expect(result.protected).toEqual(["h:live"]);
        expect(result.candidates).not.toContain("h:live");
    });

    it.each([
        ["control fields under another ID", "other-document", {}],
        ["unsupported version", DEVICE_AGREEMENT_CONTROL_ID, { version: 2 }],
        ["invalid remote identity", DEVICE_AGREEMENT_CONTROL_ID, { remoteId: "not-a-remote-identity" }],
        [
            "invalid floor",
            DEVICE_AGREEMENT_CONTROL_ID,
            {
                members: [{ deviceId: "observed-device", databaseId: "physical-db", floor: { publication: 2 } }],
            },
        ],
        ["unknown document fields", DEVICE_AGREEMENT_CONTROL_ID, { future: { references: ["h:orphan"] } }],
    ] as const)("keeps unrelated chunks held for %s", async (_case, id, fields) => {
        await store([agreementControl(id, fields)], ["h:orphan"]);
        expect(await inspectChunkCandidates({ source: sourceWithRevisionPaths(), participants: [] })).toMatchObject({
            status: "partial",
            protected: [],
            candidates: [],
            held: ["h:orphan"],
            issues: [{ reason: "unsupported-references", id, revision: "1-authority" }],
        });
    });

    it("holds all alternatives when the source changes during paginated inspection", async () => {
        const id = "remote.md";
        const chunks = Array.from({ length: 257 }, (_, index) => `h:${index.toString().padStart(3, "0")}`);
        await store([revision(id, ["head"], [chunks[0]])], chunks);
        const source = createLocalDiagnosticSource(remote);
        const get = source.get;
        let updated = false;
        source.get = async (...args) => {
            if (!updated) {
                updated = true;
                const old = await remote.get(id);
                await remote.put({ ...old, children: [chunks[1]] });
            }
            return await get(...args);
        };
        const result = await inspectChunkCandidates({ source, participants: [] });
        expect(result).toMatchObject({
            status: "partial",
            candidates: [],
            coverage: { changedDuringRun: true, enumerationComplete: true },
            issues: [{ reason: "source-changed" }],
        });
        expect(result.protected).toContain(chunks[0]);
        expect(result.protected.length + result.held.length).toBe(chunks.length);
    });
});
