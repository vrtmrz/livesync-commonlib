import { isChunk } from "../../common/typeUtils.ts";
import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import { decodeAgreementMembers, type DeviceAgreementMember } from "./deviceAgreementAuthority.ts";
import type {
    DeviceSyncSummaryFingerprint,
    DeviceSyncSummarySession,
    DeviceSyncSummaryStore,
} from "./deviceSyncSummary.ts";
import {
    compareStrings,
    digestEntries,
    entriesFitBeforeEncoding,
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isPublication,
    isRecord,
    prepareWithinLimit,
    readSummaryPages,
    readSummaryRoster,
    requireValid,
    retirePages,
    retireSupersededPages,
    stageSummaryPages,
    summaryOwner,
    validRoster,
    type SummaryOwner,
    type SummaryPageCodec,
    type SummaryPageLocation,
} from "./deviceSummaryTransport.ts";

export type { DeviceAgreementMember } from "./deviceAgreementAuthority.ts";

export interface DeviceAgreementFile {
    id: string;
    agreements?: { latest: string; previous?: string };
    revisions?: readonly { revision: string; chunkIds?: readonly string[] }[];
}

export interface DeviceAgreementReport {
    owner: DeviceSyncSummaryFingerprint;
    members: readonly DeviceAgreementMember[];
    coverage: "complete" | "partial";
    files: readonly DeviceAgreementFile[];
}

export type DeviceAgreementReportParticipant =
    | { deviceId: string; report?: undefined; edition?: undefined }
    | { deviceId: string; report: DeviceAgreementReport; edition: string };

const REPORT_PROTOCOL = "livesync-device-agreement-report-v1";
const fileCodec = {
    kind: "files",
    routeDomain: "file-route",
    decodeEntries: decodeFiles,
} satisfies SummaryPageCodec<DeviceAgreementFile>;

type ReportHeader = Omit<DeviceAgreementReport, "files">;
type ReportDocument = {
    kind: "agreement-report";
    version: 1;
    remoteId: string;
    deviceId: string;
    edition: string;
} & ReportHeader &
    ({ files: readonly DeviceAgreementFile[] } | { root: string });
type LoadedReport = {
    report: DeviceAgreementReport;
    edition: string;
    rev: string;
    pages: ReadonlyMap<string, SummaryPageLocation>;
};

function decodeOwner(value: unknown): DeviceSyncSummaryFingerprint {
    requireValid(isRecord(value) && hasOnlyKeys(value, ["databaseId", "publication", "fingerprint"]));
    const { databaseId, publication, fingerprint } = value;
    requireValid(isNonEmptyString(databaseId) && isPublication(publication) && isDigest(fingerprint));
    return { databaseId, publication, fingerprint };
}

function decodeHeader(value: Record<string, unknown>, deviceId: string): ReportHeader {
    const owner = decodeOwner(value.owner);
    const members = decodeAgreementMembers(value.members);
    const { coverage } = value;
    requireValid(coverage === "complete" || coverage === "partial");
    requireValid(members.some((member) => member.deviceId === deviceId && member.databaseId === owner.databaseId));
    return { owner, members, coverage };
}

function isRevision(value: unknown): value is string {
    return typeof value === "string" && parseRevisionIdentifier(value) !== undefined;
}

function decodeAgreements(value: unknown): NonNullable<DeviceAgreementFile["agreements"]> {
    requireValid(isRecord(value) && hasOnlyKeys(value, ["latest", "previous"]));
    const { latest, previous } = value;
    requireValid(isRevision(latest));
    if (previous === undefined) {
        return { latest };
    }
    requireValid(isRevision(previous) && previous !== latest);
    return { latest, previous };
}

function decodeChunkIds(value: unknown): string[] {
    requireValid(Array.isArray(value));
    const chunkIds = new Set<string>();
    for (const id of value as unknown[]) {
        requireValid(typeof id === "string" && isChunk(id));
        chunkIds.add(id);
    }
    return [...chunkIds].sort(compareStrings);
}

function decodeRevisions(value: unknown): NonNullable<DeviceAgreementFile["revisions"]> {
    requireValid(Array.isArray(value));
    const revisions: { revision: string; chunkIds?: readonly string[] }[] = [];
    const seen = new Set<string>();
    for (const raw of value as unknown[]) {
        requireValid(isRecord(raw) && hasOnlyKeys(raw, ["revision", "chunkIds"]));
        const { revision, chunkIds } = raw;
        requireValid(isRevision(revision) && !seen.has(revision));
        seen.add(revision);
        revisions.push(chunkIds === undefined ? { revision } : { revision, chunkIds: decodeChunkIds(chunkIds) });
    }
    return revisions.sort((left, right) => compareStrings(left.revision, right.revision));
}

function decodeFiles(value: unknown): DeviceAgreementFile[] {
    requireValid(Array.isArray(value));
    const files: DeviceAgreementFile[] = [];
    const seen = new Set<string>();
    for (const raw of value as unknown[]) {
        requireValid(isRecord(raw) && hasOnlyKeys(raw, ["id", "agreements", "revisions"]));
        const { id, agreements, revisions } = raw;
        requireValid(isNonEmptyString(id) && !seen.has(id));
        seen.add(id);
        const file: DeviceAgreementFile = { id };
        if (agreements !== undefined) {
            file.agreements = decodeAgreements(agreements);
        }
        if (revisions !== undefined) {
            file.revisions = decodeRevisions(revisions);
        }
        files.push(file);
    }
    return files.sort((left, right) => compareStrings(left.id, right.id));
}

function decodeDocument(value: unknown, owner: SummaryOwner): ReportDocument {
    requireValid(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "kind",
                "version",
                "remoteId",
                "deviceId",
                "edition",
                "owner",
                "members",
                "coverage",
                "files",
                "root",
            ])
    );
    const { kind, version, remoteId, deviceId, edition, files, root } = value;
    requireValid(
        kind === "agreement-report" &&
            version === 1 &&
            remoteId === owner.remoteId &&
            deviceId === owner.deviceId &&
            isDigest(edition) &&
            (files === undefined) !== (root === undefined)
    );
    const base = { kind, version, remoteId, deviceId, ...decodeHeader(value, deviceId), edition } as const;
    if (files !== undefined) {
        return { ...base, files: decodeFiles(files) };
    }
    requireValid(isDigest(root));
    return { ...base, root };
}

function editionOf(address: SummaryOwner, report: DeviceAgreementReport): string {
    return digestEntries(
        [REPORT_PROTOCOL, "edition", address.remoteId, address.deviceId, report.owner, report.members, report.coverage],
        report.files
    );
}

async function readReport(store: DeviceSyncSummaryStore, address: SummaryOwner): Promise<LoadedReport | undefined> {
    const doc = await store.read(address.headId);
    if (doc === undefined) {
        return undefined;
    }
    const { owner, members, coverage, edition, ...stored } = decodeDocument(doc.payload, address);
    const details =
        "root" in stored
            ? await readSummaryPages(store, address, fileCodec, stored.root)
            : { entries: stored.files, pages: new Map<string, SummaryPageLocation>() };
    const report = { owner, members, coverage, files: details.entries };
    requireValid(editionOf(address, report) === edition && isNonEmptyString(doc.rev));
    return { report, edition, rev: doc.rev, pages: details.pages };
}

function checkOwnerPublication(owner: DeviceSyncSummaryFingerprint, previous: DeviceSyncSummaryFingerprint): void {
    requireValid(
        owner.databaseId === previous.databaseId &&
            (owner.publication > previous.publication ||
                (owner.publication === previous.publication && owner.fingerprint === previous.fingerprint))
    );
}

/**
 * Publishes a report bound to the caller's verified Head. The caller serialises its owner
 * publications and supplies the Head and history from the same enrolment. `true` identifies
 * an acknowledged edition or an identical verified edition.
 */
export async function publishDeviceAgreementReport(
    session: DeviceSyncSummarySession,
    report: DeviceAgreementReport
): Promise<boolean> {
    const { remoteId, deviceId, store } = session;
    const address = summaryOwner(REPORT_PROTOCOL, remoteId, deviceId);
    const created: SummaryPageLocation[] = [];
    let ownerWriteStarted = false;
    try {
        requireValid(
            validRoster(session) && isRecord(report) && hasOnlyKeys(report, ["owner", "members", "coverage", "files"])
        );
        const header = decodeHeader(report, deviceId);
        const files = decodeFiles(report.files);
        const edition = editionOf(address, { ...header, files });
        const current = await readReport(store, address);
        if (current !== undefined) {
            checkOwnerPublication(header.owner, current.report.owner);
            if (current.edition === edition) {
                return true;
            }
        }

        const document = { kind: "agreement-report", version: 1, remoteId, deviceId, ...header, edition };
        const staging = {
            owner: address,
            store,
            codec: fileCodec,
            currentPages: current?.pages ?? new Map(),
            included: new Set<string>(),
            created,
        };
        let prepared = entriesFitBeforeEncoding(files)
            ? await prepareWithinLimit(store, address.headId, { ...document, files }, current?.rev)
            : undefined;
        if (prepared === undefined && files.length > 0) {
            const root = await stageSummaryPages(staging, files);
            prepared = await prepareWithinLimit(store, address.headId, { ...document, root }, current?.rev);
        }
        requireValid(prepared);
        ownerWriteStarted = true;
        await prepared.write();
        await retireSupersededPages(staging);
        return true;
    } catch {
        if (!ownerWriteStarted) {
            await retirePages(store, created);
        }
        return false;
    }
}

/**
 * Reads reports from the current roster with bounded parallelism. Missing or unverifiable
 * editions leave their slots unknown. The collector checks current Head and enrolment
 * bindings before using coverage and may retain earlier verified positive references.
 */
export async function readDeviceAgreementReports(
    session: DeviceSyncSummarySession
): Promise<readonly DeviceAgreementReportParticipant[]> {
    return await readSummaryRoster<DeviceAgreementReportParticipant>(
        session,
        async (deviceId) => {
            const address = summaryOwner(REPORT_PROTOCOL, session.remoteId, deviceId);
            const loaded = await readReport(session.store, address);
            if (loaded !== undefined) {
                return { deviceId, report: loaded.report, edition: loaded.edition };
            }
        },
        (deviceId) => ({ deviceId })
    );
}
