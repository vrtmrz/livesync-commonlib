import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, E2EEAlgorithms, type DatabaseEntry, type DocumentID } from "@lib/common/types.ts";
import {
    DEVICE_AGREEMENT_CONTROL_ID,
    projectDeviceAgreementAuthority,
    type DeviceAgreementMember,
} from "./deviceAgreementAuthority.ts";
import {
    releaseCouchDBGcRecovery,
    removeCouchDBGcDevice,
    type CouchDBGcMembershipContext,
} from "./couchDBGcManagement.ts";
import { digestEntries } from "./deviceSummaryTransport.ts";
import {
    publishDeviceSyncSummary,
    type DeviceSyncSummaryParticipant,
    type DeviceSyncSummaryStore,
} from "./deviceSyncSummary.ts";
import { gcCollectionRunDocumentIds, type GcCollectionPlan } from "./gcCollector.ts";
import { createGcCollectorRecoveryStore } from "./gcCollectorRecovery.ts";
import { buildGcGenerationResult, type GcDeletion, type GcOpenGenerationControl } from "./gcGeneration.ts";
import {
    readGcRecoveryCompletion,
    stageGcRecoveryCompletion,
    type GcRecoveryCompletion,
    type GcRecoveryIO,
} from "./gcRecoveryCompletion.ts";
import { gcRepairRequestDocumentId, publishGcRepairRequest, serviceGcRepairRequests } from "./gcRepairRequests.ts";
import { readGcRecoveryReleaseReceipt } from "./gcRecoveryReleaseReceipt.ts";
import { isGcRecoveryReleased, pruneGcReleasedLocalRecovery, releaseGcRecovery } from "./gcRecoveryRelease.ts";
import { settleRetiredGcMetadataReferences } from "./gcLiveMetadataReferences.ts";
import { createVaultRemoteLocalDocuments } from "./remoteLocalDocument.ts";

const MemoryPouch = PouchDB.plugin(MemoryAdapter).defaults({ adapter: "memory" });
const remoteId = "a".repeat(64);
const owner = { deviceId: "collector", databaseId: "collector-db" };
const peer = { deviceId: "peer", databaseId: "peer-db" };
const members = [owner, peer];
const sources = [
    { id: "h:one", rev: "1-source", data: "body one" },
    { id: "h:two", rev: "3-source", data: "body two" },
];
const deletions = [
    { id: sources[0].id, rev: "2-deletion" },
    { id: sources[1].id, rev: "4-deletion" },
];
const plan: GcCollectionPlan = {
    remoteId,
    runId: "completed-run",
    started: 1,
    precedingGeneration: 0,
    controlRevision: "1-start",
    owner,
    members,
    candidates: sources.map(({ id, rev }) => ({ id, rev })),
};
const settings = {
    ...DEFAULT_SETTINGS,
    encrypt: true,
    passphrase: "repair test passphrase",
    E2EEAlgorithm: E2EEAlgorithms.V2,
};
const { control, pages } = buildGcGenerationResult(remoteId, 1, deletions);
const controlId = DEVICE_AGREEMENT_CONTROL_ID as DocumentID;
const requestId = gcRepairRequestDocumentId(remoteId, peer);
const databases: PouchDB.Database<DatabaseEntry>[] = [];

function database() {
    const db = new MemoryPouch<DatabaseEntry>(`gc-release-${crypto.randomUUID()}`);
    databases.push(db);
    return db;
}

afterEach(async () => {
    await Promise.all(databases.splice(0).map((db) => db.destroy()));
});

function head(member: DeviceAgreementMember, generation: number): DeviceSyncSummaryParticipant {
    return {
        deviceId: member.deviceId,
        databaseId: member.databaseId,
        status: "verified",
        publication: 1,
        fingerprint: "f".repeat(64),
        evidence: { databaseId: member.databaseId, lastAppliedGC: generation, through: 1, anchors: [] },
    };
}

async function fixture() {
    const remote = database();
    const local = database();
    const peerLocal = database();
    const documents = createVaultRemoteLocalDocuments(remote, settings, async () => new Uint8Array(32).fill(7));
    const putDocument = async <Doc extends DatabaseEntry>(doc: Doc) => (await documents.prepare(doc)).write();
    const writeControl = (gc: GcOpenGenerationControl, members: readonly DeviceAgreementMember[], revision?: string) =>
        remote.put({
            _id: controlId,
            ...(revision ? { _rev: revision } : {}),
            version: 1,
            remoteId,
            gc,
            members,
        });
    const runDocuments = gcCollectionRunDocumentIds(remoteId, plan.runId);
    const {
        remoteId: planRemoteId,
        runId,
        owner: planOwner,
        started,
        candidates,
        precedingGeneration,
        controlRevision,
        members: planMembers,
    } = plan;
    await putDocument({
        _id: runDocuments[0] as DocumentID,
        version: 1,
        plan,
        digest: digestEntries(
            [
                "livesync-gc-plan-v1",
                {
                    remoteId: planRemoteId,
                    runId,
                    owner: planOwner,
                    started,
                    precedingGeneration,
                    controlRevision,
                    members: planMembers,
                },
            ],
            candidates
        ),
    });
    for (const id of runDocuments.slice(1)) {
        await putDocument({ _id: id as DocumentID, version: 1 });
    }
    for (const page of pages) {
        await putDocument({ ...page, _id: page._id as DocumentID });
    }
    await stageGcRecoveryCompletion(documents, plan, control);
    await writeControl(control, members);
    const acknowledged = new Map(members.map(({ deviceId }) => [deviceId, 1]));
    const live = new Set<string>();
    const verifyChunk = async (id: DocumentID, data: string) =>
        sources.some((source) => source.id === id && source.data === data);

    function recoveryIO(member: DeviceAgreementMember, db: PouchDB.Database<DatabaseEntry>): GcRecoveryIO {
        const binding = { remoteId, ...member };
        return {
            binding,
            documents,
            recovery: createGcCollectorRecoveryStore(db, binding, verifyChunk),
            readAuthority: async () => {
                const doc = await remote.get<{
                    gc: GcOpenGenerationControl;
                    members: readonly DeviceAgreementMember[];
                }>(controlId);
                return {
                    revision: doc._rev,
                    deviceIds: doc.members.map(({ deviceId }) => deviceId),
                    members: doc.members,
                    gc: doc.gc,
                };
            },
            readHeads: async ({ members }) =>
                (members ?? []).map((member) => head(member, acknowledged.get(member.deviceId) ?? 0)),
            compareAndSwapControl: async (revision, members, gc) => (await writeControl(gc, members, revision)).rev,
            verifyLive: async (requested) => {
                if (requested.some(({ id }) => !live.has(id))) {
                    throw new Error("Chunk is still deleted.");
                }
            },
        };
    }

    const holder = recoveryIO(owner, local);
    await holder.recovery.retain(plan, sources);
    await holder.recovery.bindResult(plan.runId, 1, control.result!.digest);
    return {
        acknowledged,
        documents,
        holder,
        live,
        peer: recoveryIO(peer, peerLocal),
        remote,
        local,
        verifyChunk,
        reopenHolder: () => recoveryIO(owner, local),
        runDocuments,
        writeControl,
    };
}

describe("CouchDB GC durable repair and release", () => {
    it("services only exact active requests from the original holder while the requester is away", async () => {
        const f = await fixture();
        await expect(publishGcRepairRequest(f.peer, { ...deletions[0], rev: "4-different" })).rejects.toThrow();
        await expect(f.documents.read(requestId)).resolves.toBeUndefined();
        await publishGcRepairRequest(f.peer, deletions[0]);
        await publishGcRepairRequest(f.peer, deletions[0]);
        await publishGcRepairRequest(f.peer, deletions[1]);
        expect(await f.remote.get(requestId)).toMatchObject({ encryption: "livesync-local-hkdf" });
        expect(await f.documents.read(requestId)).toMatchObject({ deletions });
        expect((await f.remote.allDocs()).rows.map(({ id }) => id)).toEqual([controlId]);
        const restore = vi.fn(async ({ id }: { id: string }) => {
            f.live.add(id);
        });
        await serviceGcRepairRequests(f.peer, restore);
        expect(restore).not.toHaveBeenCalled();
        const restarted = f.reopenHolder();
        await serviceGcRepairRequests(restarted, restore);
        expect(restore.mock.calls.flat()).toEqual(
            deletions.map((deletion) => ({
                ...deletion,
                runId: plan.runId,
                generation: 1,
            }))
        );
        await serviceGcRepairRequests(restarted, restore);
        expect(restore).toHaveBeenCalledTimes(2);
        await expect(f.documents.read(requestId)).resolves.toMatchObject({ deletions });
    });

    it("keeps the result and bodies until effective Heads, injected settlement, and requested content verify", async () => {
        const f = await fixture();
        const settled = vi.fn(async () => true);
        f.acknowledged.set(peer.deviceId, 0);
        await expect(releaseGcRecovery(f.holder)).resolves.toBe(false);
        await expect(releaseGcRecovery(f.holder, settled)).resolves.toBe(false);
        expect(settled).not.toHaveBeenCalled();
        await publishGcRepairRequest(f.peer, deletions[0]);
        f.acknowledged.set(peer.deviceId, 1);
        await expect(releaseGcRecovery(f.holder, async () => false)).resolves.toBe(false);
        await expect(releaseGcRecovery(f.holder, settled)).resolves.toBe(false);
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(f.holder.readAuthority()).resolves.toMatchObject({ gc: control });

        f.live.add(deletions[0].id);
        await expect(releaseGcRecovery(f.holder, settled)).resolves.toBe(true);
        await expect(f.holder.recovery.read()).resolves.toBeUndefined();
        await expect(f.documents.read(requestId)).resolves.toBeUndefined();
        for (const id of [...f.runDocuments, ...pages.map(({ _id }) => _id)]) {
            await expect(f.documents.read(id)).resolves.toBeUndefined();
        }
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeUndefined();
        await expect(isGcRecoveryReleased(f.holder, await f.holder.readAuthority())).resolves.toBe(true);
    });

    it("holds the retained result when post-retirement Metadata references are inconclusive", async () => {
        const f = await fixture();
        const verifyRetiredLiveMetadataReferences = vi.fn(async () => false);
        const io = { ...f.holder, verifyRetiredLiveMetadataReferences };

        await expect(releaseGcRecovery(io, async () => true)).resolves.toBe(false);

        expect(verifyRetiredLiveMetadataReferences).toHaveBeenCalledOnce();
        await expect(readGcRecoveryReleaseReceipt(f.documents, remoteId, owner)).resolves.toBeUndefined();
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeDefined();
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
    });

    it("releases with current acknowledgements after verifying an empty remote Metadata-reference set", async () => {
        const f = await fixture();
        const verifyRetiredLiveMetadataReferences = vi.fn(
            (_completion: GcRecoveryCompletion, currentDeletions: readonly GcDeletion[]) =>
                settleRetiredGcMetadataReferences(
                    f.remote,
                    currentDeletions,
                    f.verifyChunk,
                    async () => {
                        throw new Error("The empty reference set cannot require a Chunk restore.");
                    },
                    () => {}
                )
        );
        const io = { ...f.holder, verifyRetiredLiveMetadataReferences };

        await expect(releaseGcRecovery(io)).resolves.toBe(true);

        expect(verifyRetiredLiveMetadataReferences).toHaveBeenCalledOnce();
        await expect(f.holder.recovery.read()).resolves.toBeUndefined();
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeUndefined();
    });

    it.each([false, true])("uses the production remote scan after explicit removal %s", async (removePeer) => {
        const f = await fixture();
        const records = new Map<string, { payload: unknown; rev: string }>();
        const summaries: DeviceSyncSummaryStore = {
            async read(id) {
                const record = records.get(id);
                return record ? structuredClone(record) : undefined;
            },
            async prepare(id, payload, rev) {
                return {
                    bytes: new TextEncoder().encode(JSON.stringify(payload)).byteLength,
                    async write() {
                        records.set(id, { payload: structuredClone(payload), rev: rev ?? "1-summary" });
                    },
                };
            },
            async remove(id, rev) {
                if (records.get(id)?.rev === rev) {
                    records.delete(id);
                }
            },
        };
        const deviceIds = members.map(({ deviceId }) => deviceId);
        for (const member of removePeer ? [owner] : members) {
            await expect(
                publishDeviceSyncSummary(
                    { remoteId, deviceId: member.deviceId, deviceIds, store: summaries },
                    { databaseId: member.databaseId, through: 1, anchors: [], lastAppliedGC: 1 }
                )
            ).resolves.toBeDefined();
        }
        const binding = { remoteId, ...owner };
        let roster = deviceIds;
        const context: CouchDBGcMembershipContext = {
            binding,
            remote: f.remote as never,
            local: f.local as never,
            documents: f.documents,
            summaries,
            readAuthority: async () => {
                const { rows } = await f.remote.allDocs({ keys: [controlId], include_docs: true, conflicts: true });
                return projectDeviceAgreementAuthority(rows, remoteId, roster, binding);
            },
            readAppliedPosition: async () => 1,
            ensureOwnMilestoneRecord: async () => {},
            verifyChunk: f.verifyChunk,
            checkActive: () => {},
        };

        if (removePeer) {
            await expect(releaseCouchDBGcRecovery(context, {})).resolves.toBe(false);
            const { revision } = await context.readAuthority();
            await removeCouchDBGcDevice(context, {
                ...peer,
                remoteId,
                expectedRevision: revision!,
                completedGeneration: 1,
            });
            roster = [owner.deviceId];
        }
        await expect(releaseCouchDBGcRecovery(context, {})).resolves.toBe(true);
        if (removePeer) {
            await expect(context.readAuthority()).resolves.toMatchObject({ members: [owner], excluded: [peer] });
        }
        await expect(f.holder.recovery.read()).resolves.toBeUndefined();
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeUndefined();
    });

    it("rejects stale retirement when another enrolment registers a repair and retries interrupted cleanup", async () => {
        const f = await fixture();
        const issue = async () => publishGcRepairRequest(f.peer, deletions[0]);
        const raced = {
            ...f.holder,
            compareAndSwapControl: async (...args: Parameters<GcRecoveryIO["compareAndSwapControl"]>) => {
                await issue();
                return f.holder.compareAndSwapControl(...args);
            },
        };
        await expect(releaseGcRecovery(raced, async () => true)).rejects.toMatchObject({ status: 409 });
        await expect(f.holder.readAuthority()).resolves.toMatchObject({ gc: control });
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(releaseGcRecovery(f.holder, async () => true)).resolves.toBe(false);

        f.live.add(deletions[0].id);
        const interrupted = {
            ...f.holder,
            documents: {
                ...f.documents,
                remove: async (id: string, rev: string) => {
                    if (id === f.runDocuments[0]) {
                        throw new Error("cleanup interrupted");
                    }
                    await f.documents.remove(id, rev);
                },
            },
        };
        await expect(releaseGcRecovery(interrupted, async () => true)).rejects.toThrow("cleanup interrupted");
        await expect(f.documents.read(pages[0]._id)).resolves.toBeUndefined();
        await expect(readGcRecoveryReleaseReceipt(f.documents, remoteId, owner)).resolves.toMatchObject({
            generation: 1,
            runId: plan.runId,
            resultDigest: control.result!.digest,
        });
        const authority = await f.holder.readAuthority();
        expect(authority.gc).toEqual({ state: "open", completedGeneration: 1 });
        await expect(isGcRecoveryReleased(f.holder, authority)).resolves.toBe(false);
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(releaseGcRecovery(f.reopenHolder())).resolves.toBe(true);
    });

    it("recovers a durable request after its notification and the retirement response are lost", async () => {
        const f = await fixture();
        const conflict = Object.assign(new Error("request control lost retirement race"), { status: 409 });
        const losingRequester = {
            ...f.peer,
            compareAndSwapControl: async () => {
                throw conflict;
            },
        };
        const raced = {
            ...f.holder,
            restoreRepairRequest: async ({ id }: { id: string }) => {
                f.live.add(id);
            },
            compareAndSwapControl: async (
                revision: string,
                currentMembers: readonly DeviceAgreementMember[],
                gc: GcOpenGenerationControl
            ) => {
                await expect(publishGcRepairRequest(losingRequester, deletions[0])).rejects.toMatchObject({
                    status: 409,
                });
                expect(await f.documents.read(requestId)).toMatchObject({ deletions: [deletions[0]] });
                await f.holder.compareAndSwapControl(revision, currentMembers, gc);
                throw new Error("retirement response lost");
            },
        };

        await expect(releaseGcRecovery(raced, async () => true)).rejects.toThrow("retirement response lost");
        await expect(f.holder.readAuthority()).resolves.toMatchObject({
            gc: { state: "open", completedGeneration: 1 },
        });
        await expect(readGcRecoveryReleaseReceipt(f.documents, remoteId, owner)).resolves.toBeUndefined();
        await expect(f.documents.read(requestId)).resolves.toBeDefined();
        await expect(f.holder.recovery.read()).resolves.toBeDefined();

        const restarted = {
            ...f.reopenHolder(),
            restoreRepairRequest: async ({ id }: { id: string }) => {
                f.live.add(id);
            },
        };
        await expect(releaseGcRecovery(restarted)).resolves.toBe(true);
        expect(f.live.has(deletions[0].id)).toBe(true);
        await expect(f.documents.read(requestId)).resolves.toBeUndefined();
        await expect(f.holder.recovery.read()).resolves.toBeUndefined();
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeUndefined();
    });

    it("does not resume cleanup from missing result pages without an exact release receipt", async () => {
        const f = await fixture();
        const authority = await f.holder.readAuthority();
        await f.writeControl({ state: "open", completedGeneration: 1 }, members, authority.revision);
        const page = await f.documents.read(pages[0]._id);
        expect(page).toBeDefined();
        await f.documents.remove(pages[0]._id, page!._rev);

        await expect(releaseGcRecovery(f.reopenHolder())).rejects.toThrow();
        await expect(readGcRecoveryReleaseReceipt(f.documents, remoteId, owner)).resolves.toBeUndefined();
        await expect(f.documents.read(pages[0]._id)).resolves.toBeUndefined();
        await expect(readGcRecoveryCompletion(f.documents, remoteId, 1)).resolves.toBeDefined();
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
    });

    it("leaves an unserved request and source for the holder after another member retires", async () => {
        const f = await fixture();
        const conflict = Object.assign(new Error("request control lost retirement race"), { status: 409 });
        const losingRequester = {
            ...f.peer,
            compareAndSwapControl: async () => {
                throw conflict;
            },
        };
        const racedPeer = {
            ...f.peer,
            compareAndSwapControl: async (
                revision: string,
                currentMembers: readonly DeviceAgreementMember[],
                gc: GcOpenGenerationControl
            ) => {
                await expect(publishGcRepairRequest(losingRequester, deletions[0])).rejects.toMatchObject({
                    status: 409,
                });
                return await f.peer.compareAndSwapControl(revision, currentMembers, gc);
            },
        };

        await expect(releaseGcRecovery(racedPeer, async () => true)).resolves.toBe(false);
        const retired = await f.peer.readAuthority();
        expect(retired.gc).toEqual({ state: "open", completedGeneration: 1 });
        await expect(f.documents.read(requestId)).resolves.toBeDefined();
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(readGcRecoveryReleaseReceipt(f.documents, remoteId, owner)).resolves.toBeUndefined();

        const restore = vi.fn(async ({ id }: { id: string }) => {
            f.live.add(id);
        });
        await serviceGcRepairRequests(f.reopenHolder(), restore, retired);
        expect(restore).toHaveBeenCalledOnce();
        await expect(f.documents.read(requestId)).resolves.toBeUndefined();
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(releaseGcRecovery(f.peer)).resolves.toBe(true);
        await pruneGcReleasedLocalRecovery(f.reopenHolder());
        await expect(f.holder.recovery.read()).resolves.toBeUndefined();
    });

    it("retires with another enrolled operator and prunes the exact holder later", async () => {
        const f = await fixture();
        await pruneGcReleasedLocalRecovery(f.holder);
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        await expect(releaseGcRecovery(f.peer, async () => true)).resolves.toBe(true);
        await expect(isGcRecoveryReleased(f.peer, await f.peer.readAuthority())).resolves.toBe(true);
        await expect(f.holder.recovery.read()).resolves.toBeDefined();
        const restarted = f.reopenHolder();
        await pruneGcReleasedLocalRecovery(restarted);
        await expect(restarted.recovery.read()).resolves.toBeUndefined();
        await expect(isGcRecoveryReleased(restarted, await restarted.readAuthority())).resolves.toBe(true);
    });

    it("uses current effective membership while retaining outstanding requests of removed enrolments", async () => {
        const f = await fixture();
        await publishGcRepairRequest(f.peer, deletions[0]);
        f.acknowledged.set(peer.deviceId, 0);
        const authority = await f.holder.readAuthority();
        await f.writeControl(control, [owner], authority.revision!);
        await expect(publishGcRepairRequest(f.peer, deletions[1])).rejects.toThrow();
        await expect(releaseGcRecovery(f.holder, async () => true)).resolves.toBe(false);
        f.live.add(deletions[0].id);
        await expect(releaseGcRecovery(f.holder, async () => true)).resolves.toBe(true);
    });
});
