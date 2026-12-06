import { MILESTONE_DOCID, type EntryDoc } from "@lib/common/types.ts";
import { PouchDB } from "@lib/pouchdb/pouchdb-test.ts";
import {
    LOCAL_GC_POSITION_ID,
    readLocalGCPosition,
    assertLocalGCResetAllowed,
    positionForGCRemote,
} from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyCouchDBGCAcceptance, couchDBPushOptions } from "./remoteAcceptance.ts";
import { COUCHDB_GC_CONTROL_ID, readCouchDBGCControl } from "./controlDocument.ts";

const databases: PouchDB.Database<EntryDoc>[] = [];

function createDatabase() {
    const db = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    databases.push(db);
    return db;
}

async function owned(db: PouchDB.Database<EntryDoc>) {
    return { db, info: await db.info(), close: () => db.close() };
}

async function writeControl(db: PouchDB.Database) {
    await db.put({ _id: COUCHDB_GC_CONTROL_ID, state: "open", completedGeneration: 0, members: [] });
}

async function writeMilestone(db: PouchDB.Database, created: unknown = 100) {
    await db.put({ _id: MILESTONE_DOCID, created });
}

async function expectedRemoteId(remote: PouchDB.Database, created = 100) {
    return JSON.stringify([await physicalDatabaseId(remote), created]);
}

async function writePosition(
    db: PouchDB.Database,
    values: Partial<NonNullable<Awaited<ReturnType<typeof readLocalGCPosition>>>> = {}
) {
    return await db.put({
        _id: LOCAL_GC_POSITION_ID,
        remoteId: "old-remote",
        databaseId: await physicalDatabaseId(db),
        deviceId: "device",
        lastAppliedGC: 0,
        ...values,
    });
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

describe("CouchDB GC admission", () => {
    it.each([false, true])(
        "replicates the ordinary file named livesync-gc-control-v1 (GC enabled: %s)",
        async (enabled) => {
            const local = createDatabase();
            const remote = createDatabase();
            const id = "livesync-gc-control-v1";
            const metadata = { _id: id, path: id, type: "plain", children: ["h:+example"], mtime: 1, ctime: 1, size: 1 };
            await (local as PouchDB.Database).put(metadata);
            if (enabled) {
                await writeMilestone(remote);
                await writeControl(remote);
            }

            await verifyCouchDBGCAcceptance(await owned(remote), {}, local, "device");
            await local.replicate.to(remote, couchDBPushOptions());

            await expect(remote.get(id)).resolves.toMatchObject(metadata);
            if (enabled) {
                await expect(readCouchDBGCControl(remote)).resolves.toMatchObject({ _id: "/sys:gc:control-v1", state: "open" });
            } else {
                await expect(readCouchDBGCControl(remote)).resolves.toBeUndefined();
            }
        }
    );

    it("rejects explicit opt-out only for a Coordinated GC remote", async () => {
        const local = createDatabase();
        const remote = createDatabase();
        const connection = await owned(remote);
        const disabled = { useCoordinatedGC: false, readChunksOnline: false };

        await expect(verifyCouchDBGCAcceptance(connection, disabled, local, "device")).resolves.toBe(connection);

        await writeControl(remote);
        await writeMilestone(remote);
        await expect(verifyCouchDBGCAcceptance(connection, disabled, local, "device")).rejects.toMatchObject({
            name: "GCSettingsIncompatibleError",
            reason: "opt-in-required",
            message: "Please enable 'Use Coordinated Garbage Collection' before connecting to a Coordinated GC remote.",
        });
        const legacy = await verifyCouchDBGCAcceptance(connection, {}, local, "device");
        expect(legacy.bindGCPosition).toBeTypeOf("function");
    });

    it("rejects on-demand fetch only for a Coordinated GC remote", async () => {
        const local = createDatabase();
        const remote = createDatabase();
        const connection = await owned(remote);

        await expect(verifyCouchDBGCAcceptance(connection, { readChunksOnline: true }, local, "device")).resolves.toBe(
            connection
        );
        await writeControl(remote);
        await writeMilestone(remote);
        await expect(
            verifyCouchDBGCAcceptance(connection, { readChunksOnline: true }, local, "device")
        ).rejects.toMatchObject({ reason: "read-chunks-online", message: expect.stringContaining("Fetch chunks on demand") });
        await expect(
            verifyCouchDBGCAcceptance(connection, { useEden: true }, local, "device")
        ).rejects.toMatchObject({ reason: "use-eden", message: expect.stringContaining("Incubate Chunks in Document") });
        const admitted = await verifyCouchDBGCAcceptance(connection, {}, local, "device");
        await admitted.bindGCPosition?.();
        await expect(readLocalGCPosition(local)).resolves.toMatchObject({
            remoteId: await expectedRemoteId(remote),
            databaseId: await physicalDatabaseId(local),
            lastAppliedGC: 0,
        });
    });

    it.each([{ applyingGeneration: 1 }, { lastAppliedGC: 1 }])(
        "refuses another remote after application begins (%j)",
        async (position) => {
            const local = createDatabase();
            const remote = createDatabase();
            await writeMilestone(remote);
            await writePosition(local, position);
            await expect(verifyCouchDBGCAcceptance(await owned(remote), {}, local, "device")).rejects.toThrow(
                "Please back up unsynchronised edits"
            );
        }
    );

    it("does not bind the local position if cancelled during the physical database ID read", async () => {
        const local = createDatabase();
        const remote = createDatabase();
        await writeControl(remote);
        await writeMilestone(remote);
        const admitted = await verifyCouchDBGCAcceptance(await owned(remote), {}, local, "device");
        const bind: (signal: AbortSignal) => Promise<void> = admitted.bindGCPosition!;

        const databaseId = await physicalDatabaseId(local);
        const controller = new AbortController();
        const cancellation = new Error("The maintenance session closed.");
        vi.spyOn(local as typeof local & { id(): Promise<string> }, "id")
            .mockResolvedValueOnce(databaseId)
            .mockImplementationOnce(async () => {
                controller.abort(cancellation);
                return databaseId;
            });
        const put = vi.spyOn(local, "put");

        await expect(bind(controller.signal)).rejects.toBe(cancellation);
        expect(put).not.toHaveBeenCalled();
        expect(await readLocalGCPosition(local)).toBeUndefined();
    });

    it("clears the old Push position at G0 and excludes foreign control revisions from Push", async () => {
        const local = createDatabase();
        const remote = createDatabase();
        await writePosition(local, { lastConfirmedPushSeq: "25-old" });
        await (local as PouchDB.Database).bulkDocs(
            [
                { _id: COUCHDB_GC_CONTROL_ID, _rev: "1-a", state: "open", completedGeneration: 0, members: [] },
                { _id: COUCHDB_GC_CONTROL_ID, _rev: "1-b", state: "open", completedGeneration: 0, members: [] },
                { _id: "h:+example", _rev: "1-c", type: "leaf", data: "Chunk content" },
            ],
            { new_edits: false }
        );

        const admitted = await verifyCouchDBGCAcceptance(await owned(remote), {}, local, "device");
        // Legacy admission can precede the normal creation of the remote milestone.
        await writeMilestone(remote);
        expect((await readLocalGCPosition(local))?.lastConfirmedPushSeq).toBe("25-old");
        await admitted.bindGCPosition?.();
        const rebound = await readLocalGCPosition(local);
        expect(rebound?.remoteId).toBe(await expectedRemoteId(remote));
        expect(rebound).not.toHaveProperty("lastConfirmedPushSeq");

        await local.replicate.to(remote, couchDBPushOptions());
        await expect(remote.get(COUCHDB_GC_CONTROL_ID)).rejects.toMatchObject({ status: 404 });
        await expect(remote.get("h:+example")).resolves.toMatchObject({ data: "Chunk content" });
        await expect(readCouchDBGCControl(local)).rejects.toThrow("conflicting revisions");
    });

    it("distinguishes a recreated CouchDB with the same adapter identity by its stored milestone", async () => {
        const local = createDatabase();
        const remote: PouchDB.Database = createDatabase();
        await writeControl(remote);
        await writeMilestone(remote);
        const id = await physicalDatabaseId(remote);
        await writePosition(local, { lastAppliedGC: 1, remoteId: await expectedRemoteId(remote) });
        const connection = await owned(remote as PouchDB.Database<EntryDoc>);
        await expect(verifyCouchDBGCAcceptance(connection, {}, local, "device")).resolves.toMatchObject({
            gcRemoteId: await expectedRemoteId(remote),
        });

        const milestone = await remote.get(MILESTONE_DOCID);
        await remote.put({ ...milestone, created: 200 });
        expect(await physicalDatabaseId(remote)).toBe(id);
        await expect(verifyCouchDBGCAcceptance(connection, {}, local, "device")).rejects.toThrow(
            "Please back up unsynchronised edits"
        );
    });

    it.each(["control", "bound"] as const)("requires a valid stored milestone when %s is present", async (caseName) => {
        const local = createDatabase();
        const remote = createDatabase();
        if (caseName === "control") {
            await writeControl(remote);
        } else {
            await writePosition(local, { lastAppliedGC: 1 });
        }
        const connection = await owned(remote);
        await expect(verifyCouchDBGCAcceptance(connection, {}, local, "device")).rejects.toThrow("stored milestone");
        await writeMilestone(remote, "100");
        await expect(verifyCouchDBGCAcceptance(connection, {}, local, "device")).rejects.toThrow("stored milestone");
    });

    it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
        "rejects a stored GC milestone creation time of %s",
        async (created) => {
            const remote = createDatabase();
            await writeControl(remote);
            await writeMilestone(remote, created);
            await expect(verifyCouchDBGCAcceptance(await owned(remote), {}, undefined, "device")).rejects.toThrow(
                "stored milestone"
            );
        }
    );

    it.each(["position", "run", "database"] as const)(
        "refuses a G0 active run with a mismatched %s identity",
        async (mismatch) => {
            const local = createDatabase();
            const remote = createDatabase();
            await writeMilestone(remote);
            const remoteId = await expectedRemoteId(remote);
            const databaseId = await physicalDatabaseId(local);
            await writePosition(local, {
                remoteId: mismatch === "position" ? "old" : remoteId,
                activeRun: { remoteId: mismatch === "run" ? "old" : remoteId, runId: "run" },
                databaseId: mismatch === "database" ? "old" : databaseId,
            });
            const position = await readLocalGCPosition(local);
            expect(() => positionForGCRemote(position, remoteId, { databaseId, deviceId: "device" })).toThrow(
                /bound to another|different physical database/
            );
            await expect(verifyCouchDBGCAcceptance(await owned(remote), {}, local, "device")).rejects.toThrow(
                /bound to another|different physical database/
            );
        }
    );

    it("rejects a malformed run marker", async () => {
        const local = createDatabase();
        await writePosition(local, { activeRun: { remoteId: "old", runId: "" } });
        await expect(readLocalGCPosition(local)).rejects.toThrow("checkpoint is invalid");
    });

    it("excludes control arriving after an ordinary legacy Push has been admitted", async () => {
        const local = createDatabase();
        const remote = createDatabase();
        const connection = await owned(remote);
        await expect(verifyCouchDBGCAcceptance(connection, { readChunksOnline: true }, local, "device")).resolves.toBe(
            connection
        );

        await writeControl(local);
        await (local as PouchDB.Database).put({ _id: "h:+example", type: "leaf", data: "Chunk content" });
        await local.replicate.to(remote, couchDBPushOptions());
        await expect(remote.get(COUCHDB_GC_CONTROL_ID)).rejects.toMatchObject({ status: 404 });
        await expect(remote.get("h:+example")).resolves.toMatchObject({ data: "Chunk content" });
    });

    it("refuses a destructive reset with one local read even if the run owns another remote", async () => {
        const local = createDatabase();
        await writePosition(local, { activeRun: { remoteId: "different-remote", runId: "run" } });
        const read = vi.spyOn(local, "get");
        await expect(assertLocalGCResetAllowed(local)).rejects.toThrow("owns an unfinished Coordinated GC run");
        expect(read).toHaveBeenCalledExactlyOnceWith(LOCAL_GC_POSITION_ID);
    });
});
