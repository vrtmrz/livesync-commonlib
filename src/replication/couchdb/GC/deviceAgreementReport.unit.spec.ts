import { describe, expect, it } from "vitest";
import { publishDeviceAgreementReport, readDeviceAgreementReports, type DeviceAgreementReport } from "../../index.ts";
import { publishDeviceSyncSummary, readDeviceSyncSummaries, type DeviceSyncSummaryStore } from "./deviceSyncSummary.ts";

type Payload = { kind: string; [key: string]: unknown };
type StoredDocument = { rev: string; payload: Payload };

function memoryStore(encodedScale = 1) {
    const docs = new Map<string, StoredDocument>();
    const reads: string[] = [];
    const writes: { id: string; kind: string; bytes: number }[] = [];
    const removed: string[] = [];
    const faults = { pageWrite: 0, reportAcknowledgement: false };
    let sequence = 0;
    const store: DeviceSyncSummaryStore = {
        async read(id) {
            reads.push(id);
            return structuredClone(docs.get(id));
        },
        async prepare(id, value, rev) {
            const payload = structuredClone(value as Payload);
            const bytes =
                new TextEncoder().encode(JSON.stringify({ _id: id, _rev: rev, payload })).byteLength * encodedScale;
            return {
                bytes,
                async write() {
                    if (payload.kind !== "agreement-report" && faults.pageWrite > 0 && --faults.pageWrite === 0) {
                        throw new Error("Page write failed before acceptance");
                    }
                    if (docs.get(id)?.rev !== rev) {
                        throw new Error("Revision conflict");
                    }
                    writes.push({ id, kind: payload.kind, bytes });
                    docs.set(id, { payload, rev: `0-${++sequence}` });
                    if (payload.kind === "agreement-report" && faults.reportAcknowledgement) {
                        throw new Error("Agreement report acknowledgement lost");
                    }
                },
            };
        },
        async remove(id, rev) {
            if (docs.get(id)?.rev !== rev) {
                throw new Error("Revision conflict");
            }
            removed.push(id);
            docs.delete(id);
        },
    };
    return { docs, reads, writes, removed, faults, store };
}

const deviceIds = ["device-a", "device-b"];
const owner = { databaseId: "database-a", publication: 4, fingerprint: "a".repeat(64) };

function session(store: DeviceSyncSummaryStore, deviceId = deviceIds[0], remoteId = "database-instance-1") {
    return { remoteId, deviceId, deviceIds, store };
}

function report(): DeviceAgreementReport {
    return {
        owner,
        members: [
            { deviceId: deviceIds[0], databaseId: owner.databaseId },
            {
                deviceId: deviceIds[1],
                databaseId: "database-b",
                floor: { publication: 3, fingerprint: "b".repeat(64), lastAppliedGC: 2 },
            },
        ],
        coverage: "complete",
        files: [
            {
                id: "file-a",
                agreements: { latest: "4-a", previous: "3-a" },
                revisions: [
                    { revision: "2-a", chunkIds: [] },
                    { revision: "3-a" },
                    { revision: "4-a", chunkIds: ["h:", "h:a", "h:b"] },
                ],
            },
            { id: "file-b" },
        ],
    };
}

function largeReport(): DeviceAgreementReport {
    return {
        ...report(),
        files: Array.from({ length: 50 }, (_, index) => ({
            id: `file-${index.toString().padStart(2, "0")}`,
            agreements: { latest: "4-a" },
            revisions: [{ revision: "4-a", chunkIds: [`h:${"💾".repeat(300)}`] }],
        })),
    };
}

function verifiedReport(deviceId: string, report: DeviceAgreementReport) {
    return { deviceId, report, edition: expect.stringMatching(/^[\da-f]{64}$/) };
}

describe("Device Agreement Report", () => {
    it("keeps the v1 Head separate and coalesces an identical canonical inline edition", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const summary = {
            databaseId: owner.databaseId,
            through: 7,
            lastAppliedGC: 0,
            anchors: [{ id: "file-c", rev: "1-main" }],
        };
        const receipt = await publishDeviceSyncSummary(own, summary);
        expect(receipt).toBeDefined();
        const expected = { ...report(), owner: receipt! };
        await expect(publishDeviceAgreementReport(own, expected)).resolves.toBe(true);
        const [summaryWrite, reportWrite] = remote.writes;
        expect(reportWrite).toMatchObject({
            id: expect.stringMatching(/^_local\/[\da-f]{64}$/),
            kind: "agreement-report",
        });
        expect(reportWrite.id).not.toBe(summaryWrite.id);
        await expect(
            publishDeviceAgreementReport(own, {
                ...expected,
                files: [...expected.files].reverse(),
                members: [...expected.members].reverse(),
            })
        ).resolves.toBe(true);
        expect(remote.writes).toHaveLength(2);
        remote.reads.length = 0;
        await expect(readDeviceAgreementReports(own)).resolves.toEqual([
            verifiedReport(own.deviceId, expected),
            { deviceId: deviceIds[1] },
        ]);
        expect(remote.reads).toHaveLength(2);
        expect(remote.reads).not.toContain(summaryWrite.id);
        await expect(readDeviceSyncSummaries(own)).resolves.toEqual([
            { deviceId: own.deviceId, status: "verified", ...receipt, evidence: summary },
            { deviceId: deviceIds[1], status: "unknown" },
        ]);
    });

    it("binds decoded routing and every report field to the edition", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const first = report();
        expect(await publishDeviceAgreementReport(own, first)).toBe(true);
        const [write] = remote.writes;
        const original = remote.docs.get(write.id)!;
        const unknown = deviceIds.map((deviceId) => ({ deviceId }));
        for (const changed of [
            { remoteId: "replacement-remote" },
            { deviceId: "replacement-owner" },
            { version: 2 },
            { owner: { ...first.owner, publication: first.owner.publication + 1 } },
            { members: [first.members[0], { ...first.members[1], databaseId: "replacement-database" }] },
            {
                members: [
                    first.members[0],
                    { ...first.members[1], floor: { ...first.members[1].floor!, lastAppliedGC: 5 } },
                ],
            },
            { coverage: "partial" },
            { files: [{ id: "replacement-file" }] },
        ]) {
            remote.docs.set(write.id, { ...original, payload: { ...original.payload, ...changed } });
            await expect(readDeviceAgreementReports(own)).resolves.toEqual(unknown);
        }
    });

    it("publishes a changed Head or coverage without allowing an old Head to replace it", async () => {
        const remote = memoryStore();
        const own = session(remote.store);
        const original = report();
        const partial = { ...original, coverage: "partial" } as const;
        const later = { ...partial, owner: { ...owner, publication: owner.publication + 1 } };
        await expect(publishDeviceAgreementReport(own, original)).resolves.toBe(true);
        await expect(publishDeviceAgreementReport(own, partial)).resolves.toBe(true);
        await expect(publishDeviceAgreementReport(own, later)).resolves.toBe(true);
        await expect(publishDeviceAgreementReport(own, original)).resolves.toBe(false);
        expect(remote.writes.map(({ kind }) => kind)).toEqual(Array(3).fill("agreement-report"));
        await expect(readDeviceAgreementReports(own)).resolves.toEqual([
            verifiedReport(own.deviceId, later),
            { deviceId: deviceIds[1] },
        ]);
    });

    it("publishes verified size-bounded pages before the owner and reuses unchanged pages", async () => {
        const remote = memoryStore(40);
        const own = session(remote.store);
        const first = largeReport();
        expect(await publishDeviceAgreementReport(own, first)).toBe(true);
        const initialWrites = [...remote.writes];
        expect(initialWrites.length).toBeGreaterThan(3);
        expect(initialWrites.at(-1)?.kind).toBe("agreement-report");
        expect(initialWrites.slice(0, -1).every(({ kind }) => kind === "files" || kind === "index")).toBe(true);
        expect(initialWrites.every(({ bytes }) => bytes <= 1_000_000)).toBe(true);
        expect(
            initialWrites.slice(0, -1).every(({ id }) => remote.reads.filter((read) => read === id).length === 2)
        ).toBe(true);

        const changed = {
            ...first,
            files: [{ ...first.files[0], agreements: { latest: "5-later" } }, ...first.files.slice(1)],
        };
        expect(await publishDeviceAgreementReport(own, changed)).toBe(true);
        const newWrites = remote.writes.slice(initialWrites.length);
        expect(newWrites.length).toBeGreaterThan(1);
        expect(newWrites.length).toBeLessThan(initialWrites.length);
        expect(newWrites.at(-1)).toMatchObject({ id: initialWrites.at(-1)?.id, kind: "agreement-report" });
        expect(remote.removed.length).toBe(newWrites.length - 1);
        expect(initialWrites.some(({ id, kind }) => kind === "files" && remote.docs.has(id))).toBe(true);
        await expect(readDeviceAgreementReports(own)).resolves.toEqual([
            verifiedReport(own.deviceId, changed),
            { deviceId: deviceIds[1] },
        ]);
    });

    it("retains the earlier edition on a page failure and preserves pages on a lost owner acknowledgement", async () => {
        const remote = memoryStore(40);
        const own = session(remote.store);
        const earlier = report();
        const later = largeReport();
        expect(await publishDeviceAgreementReport(own, earlier)).toBe(true);
        remote.faults.pageWrite = 2;
        await expect(publishDeviceAgreementReport(own, later)).resolves.toBe(false);
        expect(remote.removed).toEqual([remote.writes[1].id]);
        await expect(readDeviceAgreementReports(own)).resolves.toEqual([
            verifiedReport(own.deviceId, earlier),
            { deviceId: deviceIds[1] },
        ]);

        remote.faults.reportAcknowledgement = true;
        await expect(publishDeviceAgreementReport(own, later)).resolves.toBe(false);
        await expect(readDeviceAgreementReports(own)).resolves.toEqual([
            verifiedReport(own.deviceId, later),
            { deviceId: deviceIds[1] },
        ]);
        const countAfterAcknowledgementLoss = remote.writes.length;
        await expect(publishDeviceAgreementReport(own, later)).resolves.toBe(true);
        expect(remote.writes).toHaveLength(countAfterAcknowledgementLoss);
    });

    it("makes only the affected roster slot unknown when a page is absent or corrupt", async () => {
        const remote = memoryStore(40);
        const own = session(remote.store);
        const other = session(remote.store, deviceIds[1]);
        const otherReport = { ...report(), owner: { ...owner, databaseId: "database-b" } };
        expect(await publishDeviceAgreementReport(own, largeReport())).toBe(true);
        expect(await publishDeviceAgreementReport(other, otherReport)).toBe(true);
        const pageId = remote.writes.find(({ kind }) => kind === "files")!.id;
        const page = remote.docs.get(pageId)!;
        const expected = [{ deviceId: own.deviceId }, verifiedReport(other.deviceId, otherReport)];

        remote.docs.delete(pageId);
        await expect(readDeviceAgreementReports(own)).resolves.toEqual(expected);
        remote.docs.set(pageId, { ...page, payload: { ...page.payload, files: [{ id: "altered-file" }] } });
        await expect(readDeviceAgreementReports(own)).resolves.toEqual(expected);
    });

    it("leaves an indivisible oversized file unpublished", async () => {
        const remote = memoryStore(1000);
        const own = session(remote.store);
        const oversized = { ...report(), files: largeReport().files.slice(0, 1) };
        await expect(publishDeviceAgreementReport(own, oversized)).resolves.toBe(false);
        expect(remote.writes).toEqual([]);
    });

    it("limits concurrent reads to four and queries only known owners", async () => {
        let received = 0;
        let inFlight = 0;
        let highWater = 0;
        const waiting: (() => void)[] = [];
        const store = {
            ...memoryStore().store,
            async read() {
                received++;
                inFlight++;
                highWater = Math.max(highWater, inFlight);
                await new Promise<void>((resolve) => waiting.push(resolve));
                inFlight--;
                return undefined;
            },
        };
        const participants = [...deviceIds, "device-c", "device-d", "device-e", "device-f"];
        const result = readDeviceAgreementReports({ ...session(store), deviceIds: participants });
        await expect.poll(() => received).toBe(4);
        waiting.splice(0, 4).forEach((release) => release());
        await expect.poll(() => received).toBe(participants.length);
        waiting.splice(0).forEach((release) => release());
        await expect(result).resolves.toEqual(participants.map((deviceId) => ({ deviceId })));
        expect(highWater).toBe(4);
    });
});
