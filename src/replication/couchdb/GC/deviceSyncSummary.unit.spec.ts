import { describe, expect, it, vi } from "vitest";
import {
    publishAppliedDeviceSyncSummary,
    publishDeviceSyncSummary,
    publishDeviceSyncSummaryForReadmission,
    readDeviceSyncSummaries,
    type DeviceSyncSummaryEvidence,
    type DeviceSyncSummarySession,
    type DeviceSyncSummaryStore,
} from "./deviceSyncSummary.ts";

type Payload = { kind: string; publication?: number; [key: string]: unknown };
type Doc = { rev: string; payload: Payload };

function memoryStore(scale = 1) {
    const docs = new Map<string, Doc>();
    const reads: string[] = [];
    const writes: { id: string; kind: string; bytes: number }[] = [];
    const removals: string[] = [];
    const failures = {
        read: undefined as string | undefined,
        rejectPageNumber: undefined as number | undefined,
        rejectAfterHeadWrite: false,
        rejectRemoval: false,
    };
    let pageAttempts = 0;
    let revision = 0;
    const store: DeviceSyncSummaryStore = {
        async read(id) {
            reads.push(id);
            if (id === failures.read) {
                throw new Error("Read failed");
            }
            return structuredClone(docs.get(id));
        },
        async prepare(id, payload, rev) {
            const body = structuredClone(payload as Payload);
            const bytes = new TextEncoder().encode(JSON.stringify({ _id: id, _rev: rev, body })).byteLength * scale;
            return {
                bytes,
                async write() {
                    if (body.kind !== "head" && ++pageAttempts === failures.rejectPageNumber) {
                        throw new Error("Page PUT failed before acceptance");
                    }
                    if (docs.get(id)?.rev !== rev) {
                        throw new Error("Unexpected revision");
                    }
                    writes.push({ id, kind: body.kind, bytes });
                    docs.set(id, { rev: `0-${++revision}`, payload: body });
                    if (body.kind === "head" && failures.rejectAfterHeadWrite) {
                        throw new Error("Head PUT acknowledgement lost");
                    }
                },
            };
        },
        async remove(id, rev) {
            if (failures.rejectRemoval || docs.get(id)?.rev !== rev) {
                throw new Error("Removal failed");
            }
            removals.push(id);
            docs.delete(id);
        },
    };
    return { store, docs, reads, writes, removals, failures };
}

function session(store: DeviceSyncSummaryStore, deviceId = "joined-private-a", remoteId = "remote-1") {
    return { store, remoteId, deviceId, deviceIds: ["joined-private-a", "joined-private-b"] };
}

function smallEvidence(databaseId = "db-1"): DeviceSyncSummaryEvidence {
    return {
        databaseId,
        through: "opaque-seq-2",
        lastAppliedGC: null,
        anchors: [
            { id: "file-private-z", rev: "1-z", chunkIds: ["h:z", "h:", "h:a", "h:z"] },
            { id: "file-private-a", rev: "1-a" },
            { id: "file-private-b", rev: "1-b", chunkIds: [] },
        ],
    };
}

function largeEvidence(): DeviceSyncSummaryEvidence {
    return {
        ...smallEvidence(),
        anchors: Array.from({ length: 50 }, (_, index) => ({
            id: `file-private-${index.toString().padStart(2, "0")}`,
            rev: "1-alpha",
            chunkIds: [`h:${"💾".repeat(300)}`],
        })),
    };
}

describe("Device Sync Summary", () => {
    it("publishes a small Head with one PUT and compares canonical positive evidence", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const evidence = smallEvidence();
        const first = await publishDeviceSyncSummary(own, evidence);
        expect(first).toMatchObject({ databaseId: "db-1", publication: 1, fingerprint: /^[\da-f]{64}$/ });
        expect(remote.writes).toEqual([
            { id: expect.stringMatching(/^_local\/[\da-f]{64}$/), kind: "head", bytes: expect.any(Number) },
        ]);
        const canonical = {
            ...evidence,
            anchors: [
                evidence.anchors[1],
                evidence.anchors[2],
                { ...evidence.anchors[0], chunkIds: ["h:", "h:a", "h:z"] },
            ],
        };
        await expect(publishDeviceSyncSummary(own, canonical, first)).resolves.toEqual(first);
        expect(remote.writes).toHaveLength(1);
        await expect(readDeviceSyncSummaries(own)).resolves.toEqual([
            { deviceId: own.deviceId, status: "verified", evidence: canonical, ...first },
            { deviceId: own.deviceIds[1], status: "unknown" },
        ]);
        await expect(publishDeviceSyncSummary(own, { ...canonical, through: 2 }, first)).resolves.toMatchObject({
            publication: 2,
        });
        expect(remote.writes).toHaveLength(2);
    });

    it("advances the ordinary owner's position while preserving its verified coverage and Chunk references", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const initial = vi.fn(async () => smallEvidence());
        const first = await publishDeviceSyncSummary(own, smallEvidence());
        const [head] = remote.writes;
        remote.reads.length = 0;
        const applied = { databaseId: "db-1", lastAppliedGC: 1 };

        const receipt = await publishAppliedDeviceSyncSummary(own, applied, initial, first);
        expect(receipt).toMatchObject({ publication: 2 });
        await expect(publishAppliedDeviceSyncSummary(own, applied, initial, receipt)).resolves.toEqual(receipt);
        expect(initial).not.toHaveBeenCalled();
        expect(remote.writes.map(({ id }) => id)).toEqual([head.id, head.id]);
        expect(remote.reads).toEqual([head.id, head.id]);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            {
                status: "verified",
                evidence: {
                    through: smallEvidence().through,
                    lastAppliedGC: 1,
                    anchors: [
                        { id: "file-private-a", rev: "1-a" },
                        { id: "file-private-b", rev: "1-b", chunkIds: [] },
                        { id: "file-private-z", rev: "1-z", chunkIds: ["h:", "h:a", "h:z"] },
                    ],
                },
            },
            { status: "unknown" },
        ]);
    });

    it("uses initial evidence only when the owner has no known Head", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const initial = vi.fn(async () => smallEvidence());
        const applied = { databaseId: "db-1", lastAppliedGC: 1 };
        const receipt = await publishAppliedDeviceSyncSummary(own, applied, initial);
        expect(receipt).toMatchObject({ publication: 1 });
        expect(initial).toHaveBeenCalledOnce();

        const [head] = remote.writes;
        const prior = remote.docs.get(head.id)!;
        await expect(
            publishAppliedDeviceSyncSummary(own, { ...applied, lastAppliedGC: 0 }, initial)
        ).resolves.toBeUndefined();
        await expect(
            publishAppliedDeviceSyncSummary(own, { ...applied, databaseId: "other-db" }, initial)
        ).resolves.toBeUndefined();
        remote.docs.set(head.id, { ...prior, payload: { ...prior.payload, fingerprint: "a".repeat(64) } });
        await expect(publishAppliedDeviceSyncSummary(own, applied, initial)).resolves.toBeUndefined();
        remote.docs.delete(head.id);
        await expect(publishAppliedDeviceSyncSummary(own, applied, initial, receipt)).resolves.toBeUndefined();
        expect(initial).toHaveBeenCalledOnce();
        expect(remote.writes).toHaveLength(1);
    });

    it("publishes a fresh Head with unchanged evidence through the owner-only readmission path", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const evidence = { ...smallEvidence(), lastAppliedGC: 0 };
        const first = await publishDeviceSyncSummaryForReadmission(own, evidence);
        expect(first).toMatchObject({ databaseId: "db-1", publication: 1 });
        const [head] = remote.writes;
        const excluded = { ...own, deviceIds: [own.deviceIds[1]] };
        remote.reads.length = 0;

        await expect(publishDeviceSyncSummary(excluded, evidence, first)).resolves.toBeUndefined();
        const next = await publishDeviceSyncSummaryForReadmission(excluded, evidence, first);
        expect(next).toEqual({ ...first, publication: 2 });
        expect(remote.writes.map(({ id }) => id)).toEqual([head.id, head.id]);
        expect(remote.reads).toEqual([head.id, head.id]);
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: next! })).resolves.toMatchObject([
            { status: "verified", publication: 2, evidence: { lastAppliedGC: 0 } },
            { status: "unknown" },
        ]);
    });

    it("cannot replace a verified applied position with older or unknown evidence", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const evidence = { ...smallEvidence(), lastAppliedGC: 4 };
        const first = await publishDeviceSyncSummary(own, evidence);
        expect(first).toMatchObject({ publication: 1 });
        await expect(publishDeviceSyncSummary(own, evidence, first)).resolves.toEqual(first);
        await expect(publishDeviceSyncSummary(own, smallEvidence(), first)).resolves.toBeUndefined();
        await expect(publishDeviceSyncSummary(own, { ...evidence, lastAppliedGC: 3 }, first)).resolves.toBeUndefined();
        expect(remote.writes).toHaveLength(1);
        await expect(publishDeviceSyncSummary(own, { ...evidence, lastAppliedGC: 5 }, first)).resolves.toMatchObject({
            publication: 2,
        });
    });

    it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN])(
        "rejects invalid GC position %s",
        async (generation) => {
            const remote = memoryStore();
            const own = session(remote.store);
            const evidence = { ...smallEvidence(), lastAppliedGC: generation };
            await expect(publishDeviceSyncSummary(own, evidence)).resolves.toBeUndefined();
            await expect(publishDeviceSyncSummaryForReadmission(own, evidence)).resolves.toBeUndefined();
            expect(remote.writes).toEqual([]);
        }
    );

    it.each([
        ["stale publication", (before: Doc, _written: Doc) => before],
        [
            "later publication",
            (_before: Doc, written: Doc) => ({
                ...written,
                payload: { ...written.payload, publication: written.payload.publication! + 1 },
            }),
        ],
        ...Object.entries({
            deviceId: "other-device",
            remoteId: "other-remote",
            databaseId: "other-db",
            lastAppliedGC: 5,
            anchors: [],
        }).map(
            ([key, value]) =>
                [
                    `wrong ${key}`,
                    (_before: Doc, written: Doc): Doc => ({
                        ...written,
                        payload: { ...written.payload, [key]: value },
                    }),
                ] as const
        ),
    ] as const)("rejects %s on readback and retains older pages", async (_label, readback) => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, largeEvidence());
        expect(first).toMatchObject({ publication: 1 });
        const { id } = remote.writes.at(-1)!;
        const before = remote.docs.get(id)!;
        const older = [...remote.docs.keys()];
        const store = {
            ...remote.store,
            async read(requested: string) {
                const doc = (await remote.store.read(requested)) as Doc | undefined;
                return requested === id && doc && doc.rev !== before.rev ? readback(before, doc) : doc;
            },
        };

        const evidence = { ...smallEvidence(), lastAppliedGC: 4 };
        await expect(
            publishDeviceSyncSummaryForReadmission({ ...own, store }, evidence, first)
        ).resolves.toBeUndefined();
        expect(remote.docs.get(id)?.payload.publication).toBe(2);
        expect([...remote.docs.keys()]).toEqual(older);
        expect(remote.removals).toEqual([]);
    });

    it("rereads reused details and keeps the pages if readback is incomplete", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const evidence = { ...largeEvidence(), lastAppliedGC: 4 };
        const first = await publishDeviceSyncSummaryForReadmission(own, evidence);
        expect(first).toMatchObject({ publication: 1 });
        const { id: head } = remote.writes.at(-1)!;
        const older = [...remote.docs.keys()];
        const page = remote.writes.find(({ kind }) => kind === "anchors")!.id;
        const store = {
            ...remote.store,
            async read(id: string) {
                if (id === page && remote.docs.get(head)?.payload.publication === 2) {
                    return undefined;
                }
                return await remote.store.read(id);
            },
        };

        await expect(
            publishDeviceSyncSummaryForReadmission({ ...own, store }, evidence, first)
        ).resolves.toBeUndefined();
        expect(remote.docs.get(head)?.payload.publication).toBe(2);
        expect([...remote.docs.keys()]).toEqual(older);
        expect(remote.removals).toEqual([]);
    });

    it("publishes validated, final-size-bounded detail pages before the compact Head and reuses unchanged pages", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const evidence = largeEvidence();
        const first = await publishDeviceSyncSummary(own, evidence);
        expect(first?.publication).toBe(1);
        const written = remote.writes.slice();
        expect(written.length).toBeGreaterThan(5);
        expect(written.at(-1)?.kind).toBe("head");
        expect(written.at(-1)?.bytes).toBeLessThan(60_000);
        expect(written.every(({ id, bytes }) => /^_local\/[\da-f]{64}$/.test(id) && bytes <= 1_000_000)).toBe(true);
        const headId = written.at(-1)!.id;
        expect(remote.docs.get(headId)?.payload).toHaveProperty("root", expect.stringMatching(/^[\da-f]{64}$/));
        expect(remote.docs.get(headId)?.payload).not.toHaveProperty("anchors");
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", evidence },
            { status: "unknown" },
        ]);

        const updated = {
            ...evidence,
            anchors: evidence.anchors.map((anchor, index) => (index === 10 ? { ...anchor, rev: "2-beta" } : anchor)),
        };
        await expect(publishDeviceSyncSummary(own, updated, first)).resolves.toMatchObject({ publication: 2 });
        const updates = remote.writes.slice(written.length);
        expect(updates.length).toBeLessThan(written.length / 2);
        expect(updates.at(-1)).toMatchObject({ id: headId, kind: "head" });
        expect(remote.removals.length).toBe(updates.length - 1);
        expect(remote.removals).not.toContain(headId);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", evidence: updated },
            { status: "unknown" },
        ]);
    });

    it("keeps the old Head and cleans verified staged pages on a known abort before replacing it", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, smallEvidence());
        const originalHead = remote.writes[0].id;
        remote.failures.rejectPageNumber = 2;
        await expect(publishDeviceSyncSummary(own, largeEvidence(), first)).resolves.toBeUndefined();
        expect([...remote.docs.keys()]).toEqual([originalHead]);
        expect(remote.removals).toEqual([remote.writes[1].id]);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", publication: 1 },
            { status: "unknown" },
        ]);
    });

    it("retains complete attachments when the Head write acknowledgement is indeterminate", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, smallEvidence());
        remote.failures.rejectAfterHeadWrite = true;
        const evidence = largeEvidence();
        await expect(publishDeviceSyncSummary(own, evidence, first)).resolves.toBeUndefined();
        expect(remote.removals).toEqual([]);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", publication: 2, evidence },
            { status: "unknown" },
        ]);
    });

    it("keeps an acknowledged Head when retiring superseded summary pages fails", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, largeEvidence());
        const count = remote.docs.size;
        remote.failures.rejectRemoval = true;
        await expect(publishDeviceSyncSummary(own, smallEvidence(), first)).resolves.toMatchObject({ publication: 2 });
        expect(remote.docs.size).toBe(count);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", publication: 2 },
            { status: "unknown" },
        ]);
    });

    it("keeps a verified Head when a single anchor cannot fit in any final encoded page", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, smallEvidence());
        const oversized = {
            ...largeEvidence(),
            anchors: [{ id: "large", rev: "1-big", chunkIds: [`h:${"x".repeat(20_000)}`] }],
        };
        await expect(publishDeviceSyncSummary(own, oversized, first)).resolves.toBeUndefined();
        expect(remote.writes).toHaveLength(1);
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject([
            { status: "verified", publication: 1 },
            { status: "unknown" },
        ]);
    });

    it("leaves only the failed participant unknown when a page is absent or corrupted", async () => {
        const remote = memoryStore(120);
        const own = session(remote.store);
        const first = await publishDeviceSyncSummary(own, largeEvidence());
        const other = session(remote.store, own.deviceIds[1]);
        await publishDeviceSyncSummary(other, smallEvidence("db-2"));
        const [pageId, page] = [...remote.docs.entries()].find(([, { payload }]) => payload.kind === "anchors")!;
        const expected = [
            { deviceId: own.deviceId, status: "unknown" },
            { deviceId: other.deviceId, status: "verified" },
        ];
        remote.docs.delete(pageId);
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: first! })).resolves.toMatchObject(expected);
        remote.docs.set(pageId, { ...page, payload: { ...page.payload, anchors: [{ id: "different", rev: "1-x" }] } });
        await expect(readDeviceSyncSummaries(own)).resolves.toMatchObject(expected);
    });

    it("rejects stale, equivocal, and different-enrolment Heads against the highest observed fingerprint", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const first = (await publishDeviceSyncSummary(own, smallEvidence()))!;
        const id = remote.writes[0].id;
        const initialDoc = structuredClone(remote.docs.get(id)!);
        const second = (await publishDeviceSyncSummary(own, { ...smallEvidence(), through: 2 }, first))!;
        const expected = [
            { deviceId: own.deviceId, status: "unknown" },
            { deviceId: own.deviceIds[1], status: "unknown" },
        ];
        remote.docs.set(id, initialDoc);
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: second })).resolves.toEqual(expected);
        await expect(publishDeviceSyncSummary(own, smallEvidence(), second)).resolves.toBeUndefined();
        remote.docs.set(id, { ...initialDoc, payload: { ...initialDoc.payload, publication: second.publication } });
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: second })).resolves.toEqual(expected);
        await expect(publishDeviceSyncSummary(own, smallEvidence("new-db"))).resolves.toBeUndefined();

        const alternate = memoryStore();
        const alternateSession = session(alternate.store);
        await publishDeviceSyncSummary(alternateSession, smallEvidence("new-db"));
        const otherDb = alternate.docs.get(id)!;
        remote.docs.set(id, { ...otherDb, payload: { ...otherDb.payload, publication: second.publication + 1 } });
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: second })).resolves.toEqual(expected);
    });

    it("checks decoded evidence even if the Head claims the accepted fingerprint", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const first = (await publishDeviceSyncSummary(own, smallEvidence()))!;
        const id = remote.writes[0].id;
        const old = remote.docs.get(id)!;
        remote.docs.set(id, { ...old, payload: { ...old.payload, through: "forged" } });
        await expect(readDeviceSyncSummaries(own, { [own.deviceId]: first })).resolves.toMatchObject([
            { status: "unknown" },
            { status: "unknown" },
        ]);
        await expect(publishDeviceSyncSummary(own, smallEvidence())).resolves.toBeUndefined();
        expect(remote.writes).toHaveLength(1);
    });

    it("fails closed on missing accepted Head, undecodable existing Head, invalid roster, and another remote's Head", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const first = (await publishDeviceSyncSummary(own, smallEvidence()))!;
        const id = remote.writes[0].id;
        remote.failures.read = id;
        await expect(publishDeviceSyncSummary(own, smallEvidence(), first)).resolves.toBeUndefined();
        remote.docs.delete(id);
        remote.failures.read = undefined;
        await expect(publishDeviceSyncSummary(own, smallEvidence(), first)).resolves.toBeUndefined();

        const invalid = { ...own, deviceIds: Array.from({ length: 129 }, (_, index) => `participant-${index}`) };
        const readCount = remote.reads.length;
        await expect(readDeviceSyncSummaries(invalid)).resolves.toEqual(
            invalid.deviceIds.map((deviceId) => ({ deviceId, status: "unknown" }))
        );
        await expect(publishDeviceSyncSummary(invalid, smallEvidence())).resolves.toBeUndefined();
        const unenrolled = { ...own, deviceId: "outside-roster" };
        await expect(readDeviceSyncSummaries(unenrolled)).resolves.toEqual(
            own.deviceIds.map((deviceId) => ({ deviceId, status: "unknown" }))
        );
        await expect(publishDeviceSyncSummary(unenrolled, smallEvidence())).resolves.toBeUndefined();
        expect(remote.reads).toHaveLength(readCount);
        expect(remote.writes).toHaveLength(1);

        await publishDeviceSyncSummary(own, smallEvidence());
        const elsewhere = session(remote.store, own.deviceId, "another-remote");
        await expect(readDeviceSyncSummaries(elsewhere)).resolves.toMatchObject([
            { status: "unknown" },
            { status: "unknown" },
        ]);
        const otherId = remote.reads.at(-2)!;
        remote.docs.set(otherId, remote.docs.get(id)!);
        await expect(readDeviceSyncSummaries(elsewhere)).resolves.toMatchObject([
            { status: "unknown" },
            { status: "unknown" },
        ]);
    });

    it("bounds concurrent reads and preserves roster order", async () => {
        let active = 0;
        let peak = 0;
        const store: DeviceSyncSummaryStore = {
            ...memoryStore().store,
            async read() {
                peak = Math.max(peak, ++active);
                await Promise.resolve();
                active--;
                return undefined;
            },
        };
        const deviceIds = Array.from({ length: 16 }, (_, index) => `device-${index}`);
        const own: DeviceSyncSummarySession = { store, remoteId: "remote", deviceId: deviceIds[0], deviceIds };
        await expect(readDeviceSyncSummaries(own)).resolves.toEqual(
            deviceIds.map((deviceId) => ({ deviceId, status: "unknown" }))
        );
        expect(peak).toBe(4);
    });
});
