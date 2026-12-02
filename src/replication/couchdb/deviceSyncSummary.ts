import { isChunk } from "../../common/typeUtils.ts";
import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import type { DeviceAgreementAuthority } from "./deviceAgreementAuthority.ts";
import {
    compareStrings,
    digestEntries,
    entriesFitBeforeEncoding,
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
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

export interface DeviceSyncSummaryStore {
    read(id: string): Promise<{ payload: unknown; rev: string } | undefined>;
    prepare(id: string, payload: unknown, rev?: string): Promise<{ bytes: number; write(): Promise<void> }>;
    remove(id: string, rev: string): Promise<void>;
}

export interface DeviceSyncSummarySession {
    remoteId: string;
    deviceId: string;
    deviceIds: readonly string[];
    store: DeviceSyncSummaryStore;
    readAgreementAuthority?(): Promise<DeviceAgreementAuthority>;
    readAppliedGC?(): Promise<number | null>;
    publishForReadmission?(
        evidence: DeviceSyncSummaryReadmissionEvidence,
        previous?: DeviceSyncSummaryFingerprint,
        check?: () => void
    ): Promise<DeviceSyncSummaryFingerprint | undefined>;
}

export interface DeviceSyncSummaryAnchor {
    id: string;
    rev: string;
    chunkIds?: readonly string[];
}

export interface DeviceSyncSummaryEvidence {
    databaseId: string;
    through: number | string;
    anchors: readonly DeviceSyncSummaryAnchor[];
    lastAppliedGC: number | null;
}

export interface DeviceSyncSummaryReadmissionEvidence extends DeviceSyncSummaryEvidence {
    lastAppliedGC: number;
}

export interface DeviceSyncSummaryFingerprint {
    databaseId: string;
    publication: number;
    fingerprint: string;
}

export type DeviceSyncSummaryParticipant =
    | { deviceId: string; status: "unknown" }
    | ({ deviceId: string; status: "verified"; evidence: DeviceSyncSummaryEvidence } & DeviceSyncSummaryFingerprint);

const SUMMARY_PROTOCOL = "livesync-device-summary-v1";
const anchorCodec = {
    kind: "anchors",
    routeDomain: "anchor-route",
    decodeEntries: decodeAnchors,
} satisfies SummaryPageCodec<DeviceSyncSummaryAnchor>;

type EvidenceHeader = Omit<DeviceSyncSummaryEvidence, "anchors">;
type HeadContents = { anchors: readonly DeviceSyncSummaryAnchor[] } | { root: string };
type Head = {
    kind: "head";
    version: 1;
    remoteId: string;
    deviceId: string;
} & EvidenceHeader &
    DeviceSyncSummaryFingerprint &
    HeadContents;
type LoadedHead = {
    rev: string;
    evidence: DeviceSyncSummaryEvidence;
    fingerprint: DeviceSyncSummaryFingerprint;
    pages: ReadonlyMap<string, SummaryPageLocation>;
};

function isSequence(value: unknown): value is number | string {
    return isNonEmptyString(value) || isNonNegativeSafeInteger(value);
}

function fingerprintEvidence(evidence: DeviceSyncSummaryEvidence): string {
    return digestEntries(["livesync-device-summary-evidence-v1", evidenceHeader(evidence)], evidence.anchors);
}

function evidenceHeader(value: unknown): EvidenceHeader {
    requireValid(isRecord(value));
    const { databaseId, through, lastAppliedGC } = value;
    requireValid(isNonEmptyString(databaseId) && isSequence(through));
    if (lastAppliedGC === null) {
        return { databaseId, through, lastAppliedGC: null };
    }
    requireValid(isNonNegativeSafeInteger(lastAppliedGC));
    return { databaseId, through, lastAppliedGC };
}

function decodeAnchors(value: unknown): DeviceSyncSummaryAnchor[] {
    requireValid(Array.isArray(value));
    const anchors: DeviceSyncSummaryAnchor[] = [];
    const seen = new Set<string>();
    for (const raw of value as unknown[]) {
        requireValid(isRecord(raw) && hasOnlyKeys(raw, ["id", "rev", "chunkIds"]));
        const { id, rev, chunkIds } = raw;
        requireValid(isNonEmptyString(id) && typeof rev === "string" && parseRevisionIdentifier(rev) && !seen.has(id));
        seen.add(id);
        if (chunkIds === undefined) {
            anchors.push({ id, rev });
        } else {
            requireValid(
                Array.isArray(chunkIds) && chunkIds.every((chunk) => isNonEmptyString(chunk) && isChunk(chunk))
            );
            anchors.push({ id, rev, chunkIds: [...new Set<string>(chunkIds)].sort(compareStrings) });
        }
    }
    return anchors.sort((left, right) => compareStrings(left.id, right.id));
}

function decodeHead(value: unknown, owner: SummaryOwner): Head {
    requireValid(
        isRecord(value) &&
            hasOnlyKeys(value, [
                "kind",
                "version",
                "remoteId",
                "deviceId",
                "databaseId",
                "through",
                "lastAppliedGC",
                "publication",
                "fingerprint",
                "anchors",
                "root",
            ])
    );
    const { kind, version, remoteId, deviceId, publication, fingerprint, anchors, root } = value;
    requireValid(
        kind === "head" &&
            version === 1 &&
            remoteId === owner.remoteId &&
            deviceId === owner.deviceId &&
            isPublication(publication) &&
            isDigest(fingerprint)
    );
    requireValid((anchors === undefined) !== (root === undefined));
    const base = { kind, version, remoteId, deviceId, ...evidenceHeader(value), publication, fingerprint } as const;
    if (anchors !== undefined) {
        return { ...base, anchors: decodeAnchors(anchors) };
    }
    requireValid(isDigest(root));
    return { ...base, root };
}

function checkPublication(current: DeviceSyncSummaryFingerprint, previous?: DeviceSyncSummaryFingerprint): void {
    if (previous !== undefined) {
        requireValid(
            current.databaseId === previous.databaseId &&
                (current.publication > previous.publication ||
                    (current.publication === previous.publication && current.fingerprint === previous.fingerprint))
        );
    }
}

async function readHead(
    store: DeviceSyncSummaryStore,
    owner: SummaryOwner,
    previous?: DeviceSyncSummaryFingerprint
): Promise<LoadedHead | undefined> {
    const doc = await store.read(owner.headId);
    if (doc === undefined) {
        return undefined;
    }
    const head = decodeHead(doc.payload, owner);
    const { databaseId, publication, fingerprint } = head;
    const seen = { databaseId, publication, fingerprint };
    checkPublication(seen, previous);
    const details =
        "root" in head
            ? await readSummaryPages(store, owner, anchorCodec, head.root)
            : { entries: head.anchors, pages: new Map<string, SummaryPageLocation>() };
    const evidence = { ...evidenceHeader(head), anchors: details.entries };
    requireValid(fingerprintEvidence(evidence) === fingerprint && isNonEmptyString(doc.rev));
    return { rev: doc.rev, evidence, fingerprint: seen, pages: details.pages };
}

/**
 * Publishes one owner's positive evidence. The caller serialises publications for the enrolment.
 * The returned fingerprint identifies a verified prior Head or an acknowledged new Head.
 * `undefined` means the publication could not be established. An interrupted write can leave
 * reusable detail pages because portable local-document APIs cannot enumerate this namespace.
 */
export async function publishDeviceSyncSummary(
    session: DeviceSyncSummarySession,
    evidence: DeviceSyncSummaryEvidence,
    previous?: DeviceSyncSummaryFingerprint
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    if (!validRoster(session)) {
        return undefined;
    }
    return await publishOwnerSummary(session, evidence, { previous });
}

/** Advance the owner's applied GC position using its existing positive evidence when available. */
export async function publishAppliedDeviceSyncSummary(
    session: DeviceSyncSummarySession,
    applied: Pick<DeviceSyncSummaryReadmissionEvidence, "databaseId" | "lastAppliedGC">,
    initial: () => Promise<Omit<DeviceSyncSummaryEvidence, "lastAppliedGC">>,
    previous?: DeviceSyncSummaryFingerprint
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    try {
        requireValid(validRoster(session));
        const { databaseId, lastAppliedGC } = applied;
        requireValid(isNonEmptyString(databaseId) && isNonNegativeSafeInteger(lastAppliedGC));

        const { deviceId, remoteId, store } = session;
        const owner = summaryOwner(SUMMARY_PROTOCOL, remoteId, deviceId);
        const current = await readHead(store, owner, previous);
        requireValid(current !== undefined || previous === undefined);
        const evidence = current?.evidence ?? (await initial());
        requireValid(evidence.databaseId === databaseId);
        return await publishOwnerSummary(
            { deviceId, remoteId, store },
            { ...evidence, lastAppliedGC },
            { previous, observed: { head: current } }
        );
    } catch {
        return undefined;
    }
}

/** Advances the owner's Head and verifies the new publication for a separate readmission decision. */
export async function publishDeviceSyncSummaryForReadmission(
    session: DeviceSyncSummarySession,
    evidence: DeviceSyncSummaryReadmissionEvidence,
    previous?: DeviceSyncSummaryFingerprint,
    check?: () => void
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    try {
        check?.();
        requireValid(isNonEmptyString(session.remoteId) && isNonEmptyString(session.deviceId));
        requireValid(isNonNegativeSafeInteger(evidence.lastAppliedGC));
        const receipt = session.publishForReadmission
            ? await session.publishForReadmission(evidence, previous, check)
            : await publishOwnerSummaryForReadmission(session, evidence, previous, { check });
        check?.();
        return receipt;
    } catch {
        return undefined;
    }
}

type OwnerSession = Pick<DeviceSyncSummarySession, "remoteId" | "deviceId" | "store">;
type ReadmissionVerification = { check?: () => void; checkBinding?: () => Promise<void> };

/** Used by providers with a separate owner-bound management transport. */
export async function publishOwnerSummaryForReadmission(
    session: OwnerSession,
    evidence: DeviceSyncSummaryReadmissionEvidence,
    previous: DeviceSyncSummaryFingerprint | undefined,
    verification: ReadmissionVerification
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    return await publishOwnerSummary(session, evidence, { previous, readmission: verification });
}

function guardStore(store: DeviceSyncSummaryStore, check: () => void): DeviceSyncSummaryStore {
    return {
        read(id) {
            check();
            return store.read(id);
        },
        async prepare(id, payload, rev) {
            check();
            const prepared = await store.prepare(id, payload, rev);
            return {
                bytes: prepared.bytes,
                write() {
                    check();
                    return prepared.write();
                },
            };
        },
        remove(id, rev) {
            check();
            return store.remove(id, rev);
        },
    };
}

async function publishOwnerSummary(
    session: OwnerSession,
    evidence: DeviceSyncSummaryEvidence,
    {
        previous,
        readmission,
        observed,
    }: {
        previous?: DeviceSyncSummaryFingerprint;
        readmission?: ReadmissionVerification;
        observed?: { head: LoadedHead | undefined };
    }
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    const { deviceId, remoteId } = session;
    const store = readmission?.check ? guardStore(session.store, readmission.check) : session.store;
    const owner = summaryOwner(SUMMARY_PROTOCOL, remoteId, deviceId);
    const created: SummaryPageLocation[] = [];
    let headWriteStarted = false;
    try {
        const header = evidenceHeader(evidence);
        requireValid(!readmission || header.lastAppliedGC !== null);
        const anchors = decodeAnchors(evidence.anchors);
        const fingerprint = fingerprintEvidence({ ...header, anchors });
        const current = observed ? observed.head : await readHead(store, owner, previous);
        requireValid(current !== undefined || previous === undefined);
        requireValid(current === undefined || current.fingerprint.databaseId === header.databaseId);
        const applied = current?.evidence.lastAppliedGC;
        if (applied !== undefined && applied !== null) {
            requireValid(header.lastAppliedGC !== null && header.lastAppliedGC >= applied);
        }
        if (!readmission && current?.fingerprint.fingerprint === fingerprint) {
            return current.fingerprint;
        }
        const publication = current === undefined ? 1 : current.fingerprint.publication + 1;
        requireValid(isPublication(publication));
        const head = { kind: "head", version: 1, remoteId, deviceId, ...header, publication, fingerprint } as const;
        const staging = {
            owner,
            store,
            codec: anchorCodec,
            currentPages: current?.pages ?? new Map(),
            included: new Set<string>(),
            created,
        };
        let prepared = entriesFitBeforeEncoding(anchors)
            ? await prepareWithinLimit(store, owner.headId, { ...head, anchors }, current?.rev)
            : undefined;
        if (prepared === undefined && anchors.length > 0) {
            const root = await stageSummaryPages(staging, anchors);
            prepared = await prepareWithinLimit(store, owner.headId, { ...head, root }, current?.rev);
        }
        requireValid(prepared);
        headWriteStarted = true;
        await prepared.write();
        const written = { databaseId: header.databaseId, publication, fingerprint };
        if (readmission) {
            const verified = await readHead(store, owner, written);
            requireValid(verified?.fingerprint.publication === written.publication);
            await readmission.checkBinding?.();
        }
        await retireSupersededPages(staging);
        return written;
    } catch {
        if (!headWriteStarted) {
            await retirePages(store, created);
        }
        return undefined;
    }
}

/**
 * Reads only the current roster's Heads and validates referenced detail pages. A failed or stale
 * read marks that participant unknown. Callers may retain previously verified positive evidence
 * separately. An unsupported roster leaves each supplied participant unknown without remote reads.
 */
export async function readDeviceSyncSummaries(
    session: DeviceSyncSummarySession,
    previous?: Readonly<Record<string, DeviceSyncSummaryFingerprint>>
): Promise<DeviceSyncSummaryParticipant[]> {
    return await readSummaryRoster<DeviceSyncSummaryParticipant>(
        session,
        async (deviceId) => {
            const prior = previous && Object.hasOwn(previous, deviceId) ? previous[deviceId] : undefined;
            const owner = summaryOwner(SUMMARY_PROTOCOL, session.remoteId, deviceId);
            const loaded = await readHead(session.store, owner, prior);
            if (loaded !== undefined) {
                return { deviceId, status: "verified", evidence: loaded.evidence, ...loaded.fingerprint };
            }
        },
        (deviceId) => ({ deviceId, status: "unknown" })
    );
}
