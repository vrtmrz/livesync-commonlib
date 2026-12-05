import { afterEach, describe, expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { DEFAULT_SETTINGS, E2EEAlgorithms, type DatabaseEntry, type DocumentID } from "../../../common/types.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    isDeviceAgreementControlDocument,
    projectDeviceAgreementAuthority,
    type DeviceAgreementAuthority,
} from "./deviceAgreementAuthority.ts";
import {
    digestGcResult,
    gcResultPageId,
    isGcChunkId,
    readGcGenerationResult,
    type GcDeletion,
    type GcOpenGenerationControl,
} from "./generation.ts";
import { LOCAL_GC_POSITION_ID, readPhysicalGCPosition } from "../../GC/localGCPosition.ts";
import { digestEntries } from "../../GC/protocolDigest.ts";
import { planGcGeneration, readGcLocalState, reserveGCGeneration, writeGcLocalState } from "./generationState.ts";
import { createVaultRemoteLocalDocuments } from "../remoteLocalDocument.ts";

const remoteId = "a".repeat(64);
const binding = { remoteId, deviceId: "enrolled-device", databaseId: "physical-local-db" };
const members = [{ deviceId: binding.deviceId, databaseId: binding.databaseId }];
const deviceIds = [binding.deviceId];
const deletions = [
    { id: "h:x", rev: "2-delete-x" },
    { id: "h:y", rev: "3-delete-y" },
];
const generation = 1;

function open(result: readonly GcDeletion[] = deletions): GcOpenGenerationControl {
    return {
        state: "open",
        completedGeneration: generation,
        result: {
            pageCount: Math.max(1, result.length),
            deletionCount: result.length,
            digest: digestGcResult(remoteId, generation, result),
        },
    };
}

function page(index: number, entries = [deletions[index]], result = open().result) {
    return {
        _id: gcResultPageId(remoteId, generation, index) as DocumentID,
        _rev: "0-1",
        version: 1,
        remoteId,
        generation,
        index,
        result,
        deletions: entries,
    };
}

function control(gc?: unknown) {
    return {
        _id: DEVICE_AGREEMENT_CONTROL_ID,
        _rev: "2-control",
        version: 1,
        remoteId,
        members,
        ...(gc === undefined ? {} : { gc }),
    };
}

function project(gc?: unknown, overrides: object = {}) {
    const doc = { ...control(gc), ...overrides };
    return projectDeviceAgreementAuthority(
        [{ key: doc._id, id: doc._id, value: { rev: doc._rev }, doc }],
        remoteId,
        deviceIds,
        binding
    );
}

const MemoryPouch = PouchDB.plugin(MemoryAdapter).defaults({ adapter: "memory" });
const databases: PouchDB.Database[] = [];

function database() {
    const db = new MemoryPouch<DatabaseEntry>(`gc-generation-${crypto.randomUUID()}`);
    databases.push(db);
    return db;
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

describe("CouchDB GC generation control and results", () => {
    it("retains the existing non-empty GC Chunk ID guard", () => {
        expect(isGcChunkId("h:")).toBe(false);
        expect(isGcChunkId("h:known")).toBe(true);
        expect(isGcChunkId("file.md")).toBe(false);
    });

    it("projects an open generation and still recognises the membership-only control", () => {
        expect(project()).toEqual({ revision: "2-control", deviceIds, members });
        expect(project(open())).toEqual({ revision: "2-control", deviceIds, members, gc: open() });
        expect(isDeviceAgreementControlDocument(control())).toBe(true);
        expect(isDeviceAgreementControlDocument(control(open()))).toBe(true);
    });

    it.each([
        { state: "open", completedGeneration: 0, result: open().result },
        { state: "open", completedGeneration: -1 },
        { state: "open", completedGeneration: 1, result: { ...open().result, pageCount: 100_000 } },
        { state: "open", completedGeneration: 1, result: { ...open().result, deletionCount: 0 } },
        { state: "open", completedGeneration: 1, plan: ["h:unexpected-reference"] },
        { state: "preparing", completedGeneration: 0 },
    ])("rejects unsupported generation metadata %j", (gc) => {
        expect(() => project(gc)).toThrow();
        expect(isDeviceAgreementControlDocument(control(gc))).toBe(false);
    });

    it("rejects a conflicting control and a different remote binding", () => {
        expect(() => project(open(), { _conflicts: ["2-other"] })).toThrow();
        expect(() => project(open(), { remoteId: "b".repeat(64) })).toThrow();
    });

    it("reads every page in both a populated and an empty result", async () => {
        const read = vi.fn(async (id: string) => [page(0), page(1)].find((entry) => entry._id === id));
        await expect(readGcGenerationResult(read, remoteId, open())).resolves.toEqual(deletions);
        expect(read.mock.calls).toEqual([[page(0)._id], [page(1)._id]]);

        const empty = open([]);
        const emptyPage = page(0, [], empty.result);
        const readEmpty = vi.fn(async (_id: string) => emptyPage);
        await expect(readGcGenerationResult(readEmpty, remoteId, empty)).resolves.toEqual([]);
        expect(readEmpty.mock.calls).toEqual([[emptyPage._id]]);
        await expect(readGcGenerationResult(async () => undefined, remoteId, empty)).rejects.toThrow();
    });

    it.each([
        ["absent", undefined],
        ["wrong ID", { ...page(1), _id: page(0)._id }],
        ["wrong generation", { ...page(1), generation: 2 }],
        ["wrong remote", { ...page(1), remoteId: "b".repeat(64) }],
        ["wrong index", { ...page(1), index: 0 }],
        ["conflicting page", { ...page(1), _conflicts: ["0-2"] }],
        ["unexpected Chunk", page(1, [{ id: "h:z", rev: "3-delete-y" }])],
        ["duplicate Chunk", page(1, [deletions[0]])],
        ["invalid Chunk ID", page(1, [{ id: "file.md", rev: "3-delete-y" }])],
        ["invalid revision", page(1, [{ id: "h:y", rev: "bad" }])],
    ])("rejects a result whose later page is %s", async (_reason, second) => {
        const read = async (id: string) => (id === page(0)._id ? page(0) : second);
        await expect(readGcGenerationResult(read, remoteId, open())).rejects.toThrow();
    });

    it("rejects a control rewritten to describe only a prefix of the published result", async () => {
        const read = async (id: string) => [page(0), page(1)].find((entry) => entry._id === id);
        await expect(readGcGenerationResult(read, remoteId, open())).resolves.toEqual(deletions);
        await expect(readGcGenerationResult(read, remoteId, open([deletions[0]]))).rejects.toThrow();
    });

    it("rejects an incomplete manifest even when every named page is readable", async () => {
        const read = async (id: string) => [page(0), page(1)].find((entry) => entry._id === id);
        await expect(
            readGcGenerationResult(read, remoteId, { ...open(), result: { ...open().result!, deletionCount: 3 } })
        ).rejects.toThrow();
    });

    it("requires vault-authenticated pages and checks their decoded result", async () => {
        const db = database();
        const settings = {
            ...DEFAULT_SETTINGS,
            encrypt: true,
            passphrase: "result test passphrase",
            E2EEAlgorithm: E2EEAlgorithms.V2,
            acceptUnencryptedContent: true,
        };
        const seed = async () => new Uint8Array(32).fill(12);
        const vault = createVaultRemoteLocalDocuments(db, settings, seed);
        const first = page(0);
        const second = page(1);
        const { _rev: _firstRev, ...firstBody } = first;
        const { _rev: _secondRev, ...secondBody } = second;
        await (await vault.prepare(firstBody)).write();
        const plaintext = await db.put(secondBody);

        expect(await db.get(first._id)).toMatchObject({ encryption: "livesync-local-hkdf" });
        await expect(readGcGenerationResult(vault.read, remoteId, open())).rejects.toThrow("Expected an encrypted");

        await (await vault.prepare({ ...secondBody, _rev: plaintext.rev })).write();
        await expect(readGcGenerationResult(vault.read, remoteId, open())).resolves.toEqual(deletions);
        const wrongVault = createVaultRemoteLocalDocuments(db, { ...settings, passphrase: "wrong passphrase" }, seed);
        await expect(readGcGenerationResult(wrongVault.read, remoteId, open())).rejects.toThrow();
    });
});

describe("CouchDB GC local applied generation", () => {
    it("permits an unconfigured remote, and bootstraps only the verified enrolled G0 database", async () => {
        expect(planGcGeneration({ revision: null, deviceIds }, binding, undefined)).toEqual({ kind: "unconfigured" });
        expect(planGcGeneration(project(), binding, undefined)).toEqual({ kind: "baseline" });
        expect(planGcGeneration(project({ state: "open", completedGeneration: 0 }), binding, undefined)).toEqual({
            kind: "baseline",
        });
        expect(() => planGcGeneration(project(open()), binding, undefined)).toThrow();
        expect(() => planGcGeneration(project(), { ...binding, databaseId: "new-database" }, undefined)).toThrow();
        expect(() => planGcGeneration(project(), { ...binding, deviceId: "unenrolled" }, undefined)).toThrow();
    });

    it("blocks every locked phase before permitting local enrolment or catch-up", async () => {
        const db = database();
        const baseline = await writeGcLocalState(db, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
        for (const state of ["preparing", "deleting", "reconciling", "manual-recovery"]) {
            const locked = project({
                state,
                completedGeneration: 0,
                runId: "run-1",
                owner: binding.deviceId,
                started: 1,
            });
            expect(() => planGcGeneration(locked, binding, baseline)).toThrow("locked");
        }
    });

    it("rejects generation gaps, retired results while behind, enrolment floors, and a lost configured control", async () => {
        const db = database();
        const baseline = await writeGcLocalState(db, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
        expect(planGcGeneration(project(open()), binding, baseline)).toEqual({ kind: "catch-up", control: open() });
        const floor = { publication: 1, fingerprint: "b".repeat(64), lastAppliedGC: 1 };
        const readmitted = project(open(), { members: [{ ...members[0], floor }] });
        const rejected: DeviceAgreementAuthority[] = [
            project({ ...open(), completedGeneration: 2 }),
            project({ state: "open", completedGeneration: 1 }),
            readmitted,
            { revision: null, deviceIds },
        ];
        for (const authority of rejected) {
            expect(() => planGcGeneration(authority, binding, baseline)).toThrow();
        }
    });

    it("persists residual rechecks across later generations and scopes them to the whole binding", async () => {
        const db = database();
        const baseline = await writeGcLocalState(db, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
        await writeGcLocalState(db, binding, baseline, {
            lastAppliedGC: 1,
            rechecks: new Map([["h:x", "2-delete-x"]]),
        });
        await db.close();
        const reopened = new MemoryPouch(db.name);
        databases.splice(databases.indexOf(db), 1, reopened);
        const first = await readGcLocalState(reopened, binding);
        expect(first).toMatchObject({ lastAppliedGC: 1, rechecks: new Map([["h:x", "2-delete-x"]]) });
        expect(planGcGeneration(project({ state: "open", completedGeneration: 1 }), binding, first)).toEqual({
            kind: "current",
        });
        expect(() => planGcGeneration(project(), binding, first)).toThrow();
        await writeGcLocalState(reopened, binding, first, {
            lastAppliedGC: 2,
            rechecks: new Map([
                ["h:x", "2-delete-x"],
                ["h:y", "3-delete-y"],
            ]),
        });
        await expect(readGcLocalState(reopened, binding)).resolves.toMatchObject({
            lastAppliedGC: 2,
            rechecks: new Map([
                ["h:x", "2-delete-x"],
                ["h:y", "3-delete-y"],
            ]),
        });
        for (const different of [
            { remoteId: "b".repeat(64) },
            { deviceId: "another-node" },
            { databaseId: "another-local-database" },
        ]) {
            await expect(readGcLocalState(reopened, { ...binding, ...different })).resolves.toBeUndefined();
        }
        await expect(readGcLocalState(database(), binding)).resolves.toBeUndefined();
    });

    it("rejects invalid states and stale concurrent updates without acknowledging a later generation", async () => {
        const db = database();
        await expect(
            writeGcLocalState(db, binding, undefined, { lastAppliedGC: 1, rechecks: new Map() })
        ).rejects.toThrow();
        const baseline = await writeGcLocalState(db, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
        await writeGcLocalState(db, binding, baseline, {
            lastAppliedGC: 1,
            rechecks: new Map([["h:x", "2-delete-x"]]),
        });
        await expect(
            writeGcLocalState(db, binding, baseline, { lastAppliedGC: 1, rechecks: new Map() })
        ).rejects.toMatchObject({
            status: 409,
        });
        await expect(readGcLocalState(db, binding)).resolves.toMatchObject({
            lastAppliedGC: 1,
            rechecks: new Map([["h:x", "2-delete-x"]]),
        });
    });

    it("reserves the physical database before G1 is applied and prevents replacing it with another remote's G0", async () => {
        const db = database();
        const baseline = await writeGcLocalState(db, binding, undefined, { lastAppliedGC: 0, rechecks: new Map() });
        await expect(readPhysicalGCPosition(db)).resolves.toEqual({ kind: "unbound" });
        const reservation = await reserveGCGeneration(db, binding, baseline, 1);

        await db.close();
        const reopened = new MemoryPouch(db.name);
        databases.splice(databases.indexOf(db), 1, reopened);
        await expect(readPhysicalGCPosition(reopened)).resolves.toEqual({ kind: "applying", remoteId });
        await expect(readGcLocalState(reopened, binding)).resolves.toMatchObject({ lastAppliedGC: 0 });
        await expect(writeGcLocalState(reopened, { ...binding, remoteId: "b".repeat(64) }, undefined, {
            lastAppliedGC: 0, rechecks: new Map(),
        })).rejects.toThrow("position could not be verified");

        await writeGcLocalState(reopened, binding, reservation, { lastAppliedGC: 1, rechecks: new Map() });
        await expect(readPhysicalGCPosition(reopened)).resolves.toEqual({ kind: "applied", remoteId, lastAppliedGC: 1 });
    });

    it("treats an earlier preview control as affiliation until the local checkpoint is verified", async () => {
        const db = database();
        const protocol = "livesync-gc-applied-v1";
        const legacyId = `_local/${protocol}-${digestEntries([protocol, remoteId, binding.deviceId, binding.databaseId], [])}`;
        await db.put({ _id: DEVICE_AGREEMENT_CONTROL_ID, gc: open(), remoteId, version: 1, members });
        await db.put({ _id: legacyId, ...binding, lastAppliedGC: 1, rechecks: [], version: 1 });

        await expect(readPhysicalGCPosition(db)).resolves.toEqual({ kind: "applying", remoteId });
        const existing = await readGcLocalState(db, binding);
        expect(existing).toMatchObject({ documentId: legacyId, lastAppliedGC: 1 });
        await writeGcLocalState(db, binding, existing, { lastAppliedGC: 1, rechecks: new Map() });

        await expect(readGcLocalState(db, binding)).resolves.toMatchObject({ documentId: LOCAL_GC_POSITION_ID });
        await expect(readPhysicalGCPosition(db)).resolves.toEqual({ kind: "applied", remoteId, lastAppliedGC: 1 });
    });
});
