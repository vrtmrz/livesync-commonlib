import { Sha256 } from "@aws-crypto/sha256-js";
import { Semaphore, withSemaphore } from "octagonal-wheels/concurrency/semaphore";
import { isChunk } from "../../common/typeUtils.ts";
import { parseRevisionIdentifier } from "../../pouchdb/revisionIdentity.ts";
import { uint8ArrayToHexString } from "../../string_and_binary/convert.ts";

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

const MAX_DOCUMENT_BYTES = 1_000_000;
const MAX_PARTICIPANTS = 128;
const MAX_DETAIL_PAGES = 4096;
const PARALLEL_READS = 4;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const HEX_DIGIT = /^[0-9a-f]$/;

type EvidenceHeader = Omit<DeviceSyncSummaryEvidence, "anchors">;
type ChildPages = readonly (readonly [digit: string, digest: string])[];
type HeadContents = { anchors: readonly DeviceSyncSummaryAnchor[] } | { root: string };
type Head = {
    kind: "head";
    version: 1;
    remoteId: string;
    deviceId: string;
} & EvidenceHeader &
    DeviceSyncSummaryFingerprint &
    HeadContents;
type PageBase = { version: 1; owner: string; prefix: string };
type Page = PageBase &
    ({ kind: "anchors"; anchors: readonly DeviceSyncSummaryAnchor[] } | { kind: "index"; children: ChildPages });
type Owner = { remoteId: string; deviceId: string; namespace: string; headId: string };
type PageLocation = { id: string; rev: string };
type LoadedHead = {
    rev: string;
    evidence: DeviceSyncSummaryEvidence;
    fingerprint: DeviceSyncSummaryFingerprint;
    pages: ReadonlyMap<string, PageLocation>;
};

function requireValid(condition: unknown): asserts condition {
    if (!condition) {
        throw new Error("Invalid or unsupported device sync summary");
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isDigest(value: unknown): value is string {
    return typeof value === "string" && HEX_DIGEST.test(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSequence(value: unknown): value is number | string {
    return isNonEmptyString(value) || isNonNegativeSafeInteger(value);
}

function isPublication(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left === right ? 0 : 1;
}

function digest(domain: string, value: unknown): string {
    const hash = new Sha256();
    hash.update(JSON.stringify(["livesync-device-summary-v1", domain, value]));
    return uint8ArrayToHexString(hash.digestSync());
}

function fingerprintEvidence(evidence: DeviceSyncSummaryEvidence): string {
    const hash = new Sha256();
    hash.update(JSON.stringify(["livesync-device-summary-evidence-v1", evidenceHeader(evidence)]));
    for (const anchor of evidence.anchors) {
        hash.update(JSON.stringify(anchor));
    }
    return uint8ArrayToHexString(hash.digestSync());
}

function ownerOf(remoteId: string, deviceId: string): Owner {
    const namespace = digest("owner", [remoteId, deviceId]);
    return { remoteId, deviceId, namespace, headId: `_local/${namespace}` };
}

function pageId(owner: Owner, pageDigest: string): string {
    return `_local/${digest("page-id", [owner.namespace, pageDigest])}`;
}

function anchorRoute(id: string): string {
    return digest("anchor-route", id);
}

function validRoster(session: DeviceSyncSummarySession): boolean {
    const { remoteId, deviceId, deviceIds } = session;
    return (
        isNonEmptyString(remoteId) &&
        deviceIds.length > 0 &&
        deviceIds.length <= MAX_PARTICIPANTS &&
        deviceIds.every(isNonEmptyString) &&
        new Set(deviceIds).size === deviceIds.length &&
        deviceIds.includes(deviceId)
    );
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

function decodeHead(value: unknown, owner: Owner): Head {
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

function decodeChildPages(value: unknown): ChildPages {
    requireValid(Array.isArray(value) && value.length > 0 && value.length <= 16);
    const children: [string, string][] = [];
    const seen = new Set<string>();
    for (const pair of value as unknown[]) {
        requireValid(Array.isArray(pair) && pair.length === 2);
        const [digit, digest] = pair;
        requireValid(typeof digit === "string" && HEX_DIGIT.test(digit) && !seen.has(digit) && isDigest(digest));
        seen.add(digit);
        children.push([digit, digest]);
    }
    return children.sort(([left], [right]) => compareStrings(left, right));
}

function decodePage(value: unknown, expectedOwner: Owner, expectedPrefix: string): Page {
    requireValid(
        isRecord(value) &&
            value.version === 1 &&
            value.owner === expectedOwner.namespace &&
            value.prefix === expectedPrefix
    );
    const base = { version: 1, owner: expectedOwner.namespace, prefix: expectedPrefix } as const;
    if (value.kind === "anchors") {
        requireValid(hasOnlyKeys(value, ["kind", "version", "owner", "prefix", "anchors"]));
        const anchors = decodeAnchors(value.anchors);
        requireValid(anchors.length > 0 && anchors.every(({ id }) => anchorRoute(id).startsWith(expectedPrefix)));
        return { ...base, kind: "anchors", anchors };
    }
    requireValid(
        value.kind === "index" &&
            expectedPrefix.length < 64 &&
            hasOnlyKeys(value, ["kind", "version", "owner", "prefix", "children"])
    );
    return { ...base, kind: "index", children: decodeChildPages(value.children) };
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

async function readPage(
    store: DeviceSyncSummaryStore,
    owner: Owner,
    prefix: string,
    pageDigest: string
): Promise<{ page: Page; location: PageLocation } | undefined> {
    const id = pageId(owner, pageDigest);
    const doc = await store.read(id);
    if (doc === undefined) {
        return undefined;
    }
    const page = decodePage(doc.payload, owner, prefix);
    requireValid(digest("page-content", page) === pageDigest && isNonEmptyString(doc.rev));
    return { page, location: { id, rev: doc.rev } };
}

async function readPageTree(
    store: DeviceSyncSummaryStore,
    owner: Owner,
    prefix: string,
    pageDigest: string,
    pages: Map<string, PageLocation>,
    anchors: DeviceSyncSummaryAnchor[]
): Promise<void> {
    requireValid(pages.size < MAX_DETAIL_PAGES && !pages.has(pageDigest));
    const loaded = await readPage(store, owner, prefix, pageDigest);
    requireValid(loaded);
    pages.set(pageDigest, loaded.location);
    if (loaded.page.kind === "anchors") {
        for (const anchor of loaded.page.anchors) {
            anchors.push(anchor);
        }
        return;
    }
    for (const [digit, child] of loaded.page.children) {
        await readPageTree(store, owner, prefix + digit, child, pages, anchors);
    }
}

async function readHead(
    store: DeviceSyncSummaryStore,
    owner: Owner,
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
    const pages = new Map<string, PageLocation>();
    const anchors: DeviceSyncSummaryAnchor[] = [];
    if ("root" in head) {
        await readPageTree(store, owner, "", head.root, pages, anchors);
        anchors.sort((left, right) => compareStrings(left.id, right.id));
    }
    const evidence = { ...evidenceHeader(head), anchors: "anchors" in head ? head.anchors : anchors };
    requireValid(fingerprintEvidence(evidence) === fingerprint && isNonEmptyString(doc.rev));
    return { rev: doc.rev, evidence, fingerprint: seen, pages };
}

function anchorsFitBeforeEncoding(anchors: readonly DeviceSyncSummaryAnchor[]): boolean {
    // Plaintext UTF-16 length is a lower bound for the store's plaintext or encrypted JSON.
    let length = 0;
    for (const anchor of anchors) {
        length += JSON.stringify(anchor).length;
        if (length >= MAX_DOCUMENT_BYTES) {
            return false;
        }
    }
    return true;
}

async function prepareWithinLimit(store: DeviceSyncSummaryStore, id: string, value: unknown, rev?: string) {
    const prepared = await store.prepare(id, value, rev);
    requireValid(Number.isSafeInteger(prepared.bytes) && prepared.bytes > 0);
    return prepared.bytes <= MAX_DOCUMENT_BYTES ? prepared : undefined;
}

type PageStaging = {
    owner: Owner;
    store: DeviceSyncSummaryStore;
    currentPages: ReadonlyMap<string, PageLocation>;
    included: Set<string>;
    created: PageLocation[];
};

async function stagePage(staging: PageStaging, page: Page): Promise<string | undefined> {
    const { owner, store, currentPages, included, created } = staging;
    requireValid(included.size < MAX_DETAIL_PAGES);
    const pageDigest = digest("page-content", page);
    if (!currentPages.has(pageDigest)) {
        const id = pageId(owner, pageDigest);
        const prepared = await prepareWithinLimit(store, id, page);
        if (prepared === undefined) {
            return undefined;
        }
        const existing = await readPage(store, owner, page.prefix, pageDigest);
        if (existing === undefined) {
            await prepared.write();
            const verified = await readPage(store, owner, page.prefix, pageDigest);
            requireValid(verified);
            created.push(verified.location);
        }
    }
    included.add(pageDigest);
    return pageDigest;
}

type RoutedAnchor = { route: string; anchor: DeviceSyncSummaryAnchor };

async function stagePageTree(staging: PageStaging, prefix: string, routed: readonly RoutedAnchor[]): Promise<string> {
    const base = { version: 1, owner: staging.owner.namespace, prefix } as const;
    const anchors = routed.map(({ anchor }) => anchor);
    if (anchorsFitBeforeEncoding(anchors)) {
        const leaf = await stagePage(staging, { ...base, kind: "anchors", anchors });
        if (leaf !== undefined) {
            return leaf;
        }
    }
    requireValid(routed.length > 1 && prefix.length < 64);
    const groups = new Map<string, RoutedAnchor[]>();
    for (const entry of routed) {
        const digit = entry.route[prefix.length];
        const group = groups.get(digit) ?? [];
        group.push(entry);
        groups.set(digit, group);
    }
    const children: [string, string][] = [];
    for (const [digit, group] of [...groups.entries()].sort(([left], [right]) => compareStrings(left, right))) {
        children.push([digit, await stagePageTree(staging, prefix + digit, group)]);
    }
    const index = await stagePage(staging, { ...base, kind: "index", children });
    requireValid(index);
    return index;
}

async function retirePages(store: DeviceSyncSummaryStore, pages: Iterable<PageLocation>): Promise<void> {
    for (const { id, rev } of pages) {
        try {
            await store.remove(id, rev);
        } catch {
            // A failed retirement cannot invalidate the committed Head.
        }
    }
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
    return await publishOwnerSummary(session, evidence, previous);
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
    return await publishOwnerSummary(session, evidence, previous, verification);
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
    previous?: DeviceSyncSummaryFingerprint,
    readmission?: ReadmissionVerification
): Promise<DeviceSyncSummaryFingerprint | undefined> {
    const { deviceId, remoteId } = session;
    const store = readmission?.check ? guardStore(session.store, readmission.check) : session.store;
    const owner = ownerOf(remoteId, deviceId);
    const created: PageLocation[] = [];
    let headWriteStarted = false;
    try {
        const header = evidenceHeader(evidence);
        requireValid(!readmission || header.lastAppliedGC !== null);
        const anchors = decodeAnchors(evidence.anchors);
        const fingerprint = fingerprintEvidence({ ...header, anchors });
        const current = await readHead(store, owner, previous);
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
        const staging: PageStaging = {
            owner,
            store,
            currentPages: current?.pages ?? new Map(),
            included: new Set(),
            created,
        };
        let prepared = anchorsFitBeforeEncoding(anchors)
            ? await prepareWithinLimit(store, owner.headId, { ...head, anchors }, current?.rev)
            : undefined;
        if (prepared === undefined && anchors.length > 0) {
            const routed = anchors.map((anchor) => ({ route: anchorRoute(anchor.id), anchor }));
            const root = await stagePageTree(staging, "", routed);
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
        const superseded = [...staging.currentPages.entries()]
            .filter(([pageDigest]) => !staging.included.has(pageDigest))
            .map(([, location]) => location);
        await retirePages(store, superseded);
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
    if (!validRoster(session)) {
        return [...new Set(session.deviceIds)]
            .filter(isNonEmptyString)
            .map((deviceId) => ({ deviceId, status: "unknown" }));
    }
    const permits = Semaphore(PARALLEL_READS);
    return await Promise.all(
        session.deviceIds.map((deviceId) =>
            withSemaphore(permits, async (): Promise<DeviceSyncSummaryParticipant> => {
                try {
                    const prior = previous && Object.hasOwn(previous, deviceId) ? previous[deviceId] : undefined;
                    const loaded = await readHead(session.store, ownerOf(session.remoteId, deviceId), prior);
                    if (loaded !== undefined) {
                        return { deviceId, status: "verified", evidence: loaded.evidence, ...loaded.fingerprint };
                    }
                } catch {
                    // The scope remains unknown if this participant's publication could not be verified.
                }
                return { deviceId, status: "unknown" };
            })
        )
    );
}
