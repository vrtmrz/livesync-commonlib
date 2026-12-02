import { Sha256 } from "@aws-crypto/sha256-js";
import { Semaphore, withSemaphore } from "octagonal-wheels/concurrency/semaphore";
import { uint8ArrayToHexString } from "../../string_and_binary/convert.ts";
import type { DeviceSyncSummarySession, DeviceSyncSummaryStore } from "./deviceSyncSummary.ts";
import {
    compareStrings,
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isRecord,
    requireValid,
    validParticipantCount,
} from "./deviceSummaryValidation.ts";

export {
    compareStrings,
    hasOnlyKeys,
    isDigest,
    isNonEmptyString,
    isNonNegativeSafeInteger,
    isPublication,
    isRecord,
    requireValid,
} from "./deviceSummaryValidation.ts";

const MAX_DOCUMENT_BYTES = 1_000_000;
const MAX_DETAIL_PAGES = 4096;
const PARALLEL_READS = 4;
const HEX_DIGIT = /^[0-9a-f]$/;

export type SummaryOwner = { protocol: string; remoteId: string; deviceId: string; namespace: string; headId: string };
export type SummaryPageLocation = { id: string; rev: string };
type Entry = { id: string };
type ChildPages = readonly (readonly [digit: string, digest: string])[];
type Page<T> = { prefix: string } & ({ entries: readonly T[] } | { children: ChildPages });

export type SummaryPageCodec<T> = {
    kind: "anchors" | "files";
    routeDomain: "anchor-route" | "file-route";
    decodeEntries(value: unknown): T[];
};

type SummaryPageStaging<T> = {
    owner: SummaryOwner;
    store: DeviceSyncSummaryStore;
    codec: SummaryPageCodec<T>;
    currentPages: ReadonlyMap<string, SummaryPageLocation>;
    included: Set<string>;
    created: SummaryPageLocation[];
};

export function digestEntries(header: unknown, entries: Iterable<unknown>): string {
    const hash = new Sha256();
    hash.update(JSON.stringify(header));
    for (const entry of entries) {
        hash.update(JSON.stringify(entry));
    }
    return uint8ArrayToHexString(hash.digestSync());
}

function digest(protocol: string, purpose: string, value: unknown): string {
    return digestEntries([protocol, purpose, value], []);
}

export function summaryOwner(protocol: string, remoteId: string, deviceId: string): SummaryOwner {
    const namespace = digest(protocol, "owner", [remoteId, deviceId]);
    return { protocol, remoteId, deviceId, namespace, headId: `_local/${namespace}` };
}

function pageId(owner: SummaryOwner, pageDigest: string): string {
    return `_local/${digest(owner.protocol, "page-id", [owner.namespace, pageDigest])}`;
}

function routeEntry(owner: SummaryOwner, codec: SummaryPageCodec<unknown>, id: string): string {
    return digest(owner.protocol, codec.routeDomain, id);
}

export function validRoster(session: DeviceSyncSummarySession): boolean {
    const { remoteId, deviceId, deviceIds } = session;
    return (
        isNonEmptyString(remoteId) &&
        validParticipantCount(deviceIds.length) &&
        deviceIds.every(isNonEmptyString) &&
        new Set(deviceIds).size === deviceIds.length &&
        deviceIds.includes(deviceId)
    );
}

export async function readSummaryRoster<T>(
    session: DeviceSyncSummarySession,
    read: (deviceId: string) => Promise<T | undefined>,
    unknown: (deviceId: string) => T
): Promise<T[]> {
    if (!validRoster(session)) {
        return [...new Set(session.deviceIds)].filter(isNonEmptyString).map(unknown);
    }
    const permits = Semaphore(PARALLEL_READS);
    return await Promise.all(
        session.deviceIds.map((deviceId) =>
            withSemaphore(permits, async () => {
                try {
                    return (await read(deviceId)) ?? unknown(deviceId);
                } catch {
                    return unknown(deviceId);
                }
            })
        )
    );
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

function pagePayload<T>(owner: SummaryOwner, codec: SummaryPageCodec<T>, page: Page<T>) {
    const base = { version: 1, owner: owner.namespace, prefix: page.prefix };
    return "entries" in page
        ? { ...base, kind: codec.kind, [codec.kind]: page.entries }
        : { ...base, kind: "index", children: page.children };
}

function decodePage<T extends Entry>(
    value: unknown,
    owner: SummaryOwner,
    codec: SummaryPageCodec<T>,
    prefix: string
): Page<T> {
    requireValid(isRecord(value) && value.version === 1 && value.owner === owner.namespace && value.prefix === prefix);
    if (value.kind === codec.kind) {
        requireValid(hasOnlyKeys(value, ["kind", "version", "owner", "prefix", codec.kind]));
        const entries = codec.decodeEntries(value[codec.kind]);
        requireValid(entries.length > 0 && entries.every(({ id }) => routeEntry(owner, codec, id).startsWith(prefix)));
        return { prefix, entries };
    }
    requireValid(
        value.kind === "index" &&
            prefix.length < 64 &&
            hasOnlyKeys(value, ["kind", "version", "owner", "prefix", "children"])
    );
    return { prefix, children: decodeChildPages(value.children) };
}

async function readPage<T extends Entry>(
    store: DeviceSyncSummaryStore,
    owner: SummaryOwner,
    codec: SummaryPageCodec<T>,
    prefix: string,
    pageDigest: string
): Promise<{ page: Page<T>; location: SummaryPageLocation } | undefined> {
    const id = pageId(owner, pageDigest);
    const doc = await store.read(id);
    if (doc === undefined) {
        return undefined;
    }
    const page = decodePage(doc.payload, owner, codec, prefix);
    requireValid(
        digest(owner.protocol, "page-content", pagePayload(owner, codec, page)) === pageDigest &&
            isNonEmptyString(doc.rev)
    );
    return { page, location: { id, rev: doc.rev } };
}

async function readPageTree<T extends Entry>(
    store: DeviceSyncSummaryStore,
    owner: SummaryOwner,
    codec: SummaryPageCodec<T>,
    prefix: string,
    pageDigest: string,
    pages: Map<string, SummaryPageLocation>,
    entries: T[]
): Promise<void> {
    requireValid(pages.size < MAX_DETAIL_PAGES && !pages.has(pageDigest));
    const loaded = await readPage(store, owner, codec, prefix, pageDigest);
    requireValid(loaded);
    pages.set(pageDigest, loaded.location);
    if ("entries" in loaded.page) {
        for (const entry of loaded.page.entries) {
            entries.push(entry);
        }
        return;
    }
    for (const [digit, child] of loaded.page.children) {
        await readPageTree(store, owner, codec, prefix + digit, child, pages, entries);
    }
}

export async function readSummaryPages<T extends Entry>(
    store: DeviceSyncSummaryStore,
    owner: SummaryOwner,
    codec: SummaryPageCodec<T>,
    root: string
): Promise<{ entries: T[]; pages: ReadonlyMap<string, SummaryPageLocation> }> {
    const entries: T[] = [];
    const pages = new Map<string, SummaryPageLocation>();
    await readPageTree(store, owner, codec, "", root, pages, entries);
    entries.sort((left, right) => compareStrings(left.id, right.id));
    return { entries, pages };
}

export function entriesFitBeforeEncoding(entries: readonly unknown[]): boolean {
    // Plaintext UTF-16 length is a lower bound for the store's plaintext or encrypted JSON.
    let length = 0;
    for (const entry of entries) {
        length += JSON.stringify(entry).length;
        if (length >= MAX_DOCUMENT_BYTES) {
            return false;
        }
    }
    return true;
}

export async function prepareWithinLimit(store: DeviceSyncSummaryStore, id: string, value: unknown, rev?: string) {
    const prepared = await store.prepare(id, value, rev);
    requireValid(Number.isSafeInteger(prepared.bytes) && prepared.bytes > 0);
    return prepared.bytes <= MAX_DOCUMENT_BYTES ? prepared : undefined;
}

async function stagePage<T extends Entry>(staging: SummaryPageStaging<T>, page: Page<T>): Promise<string | undefined> {
    const { owner, store, codec, currentPages, included, created } = staging;
    requireValid(included.size < MAX_DETAIL_PAGES);
    const payload = pagePayload(owner, codec, page);
    const pageDigest = digest(owner.protocol, "page-content", payload);
    if (!currentPages.has(pageDigest)) {
        const id = pageId(owner, pageDigest);
        const prepared = await prepareWithinLimit(store, id, payload);
        if (prepared === undefined) {
            return undefined;
        }
        const existing = await readPage(store, owner, codec, page.prefix, pageDigest);
        if (existing === undefined) {
            await prepared.write();
            const verified = await readPage(store, owner, codec, page.prefix, pageDigest);
            requireValid(verified);
            created.push(verified.location);
        }
    }
    included.add(pageDigest);
    return pageDigest;
}

type RoutedEntry<T> = { route: string; entry: T };

async function stagePageTree<T extends Entry>(
    staging: SummaryPageStaging<T>,
    prefix: string,
    routed: readonly RoutedEntry<T>[]
): Promise<string> {
    const entries = routed.map(({ entry }) => entry);
    if (entriesFitBeforeEncoding(entries)) {
        const leaf = await stagePage(staging, { prefix, entries });
        if (leaf !== undefined) {
            return leaf;
        }
    }
    requireValid(routed.length > 1 && prefix.length < 64);
    const groups = new Map<string, RoutedEntry<T>[]>();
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
    const index = await stagePage(staging, { prefix, children });
    requireValid(index);
    return index;
}

export async function stageSummaryPages<T extends Entry>(
    staging: SummaryPageStaging<T>,
    entries: readonly T[]
): Promise<string> {
    const { owner, codec } = staging;
    const routed = entries.map((entry) => ({ route: routeEntry(owner, codec, entry.id), entry }));
    return await stagePageTree(staging, "", routed);
}

export async function retirePages(store: DeviceSyncSummaryStore, pages: Iterable<SummaryPageLocation>): Promise<void> {
    for (const { id, rev } of pages) {
        try {
            await store.remove(id, rev);
        } catch {
            // A failed retirement cannot invalidate an acknowledged owner document.
        }
    }
}

export async function retireSupersededPages<T>(staging: SummaryPageStaging<T>): Promise<void> {
    const superseded = [...staging.currentPages.entries()]
        .filter(([pageDigest]) => !staging.included.has(pageDigest))
        .map(([, location]) => location);
    await retirePages(staging.store, superseded);
}
