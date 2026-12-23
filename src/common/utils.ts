import { LRUCache } from "octagonal-wheels/memory/LRUCache";
import { isPlainText } from "@lib/string_and_binary/path.ts";
import { Semaphore } from "octagonal-wheels/concurrency/semaphore";
import { arrayBufferToBase64Single, decodeBinary, writeString } from "@lib/string_and_binary/convert.ts";
import {
    type AnyEntry,
    type DatabaseEntry,
    type EntryLeaf,
    IDPrefixes,
    SYNCINFO_ID,
    type SyncInfo,
    type LoadedEntry,
    type SavingEntry,
    type NewEntry,
    type PlainEntry,
    type CustomRegExpSource,
    type ParsedCustomRegExp,
    type CustomRegExpSourceList,
    type ObsidianLiveSyncSettings,
    type RemoteDBSettings,
    type P2PConnectionInfo,
    type BucketSyncSetting,
    type CouchDBConnection,
    type EncryptionSettings,
} from "./types.ts";
import { normaliseP2PConnectionPath, normaliseP2PMaxWirePayloadBytes } from "./models/setting.p2p.ts";
import { normaliseAcceptUnencryptedContent } from "./models/setting.encryption.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import { joinDelimitedList, replaceAll, replaceAllPairs, splitDelimitedList } from "octagonal-wheels/string";
import { formatDuration } from "octagonal-wheels/notation/duration";
export { replaceAll, replaceAllPairs };
import { concatUInt8Array } from "octagonal-wheels/binary";
export { concatUInt8Array };
import { createBinaryBlob, createTextBlob, isBlobContentEqual, toBlob } from "octagonal-wheels/binary/blob";
export { createBinaryBlob, createTextBlob };

import { delay, fireAndForget } from "octagonal-wheels/promises";
export { delay, fireAndForget };

import { arrayToChunkedArray, unique } from "octagonal-wheels/collection";
export { arrayToChunkedArray, unique };

import { extractObject, isObjectDifferent } from "octagonal-wheels/object";
export { extractObject, isObjectDifferent };

import { sendValue, sendSignal, waitForSignal, waitForValue } from "octagonal-wheels/messagepassing/signal";
export { sendValue, sendSignal, waitForSignal, waitForValue };

import { throttle } from "octagonal-wheels/function";
export { throttle };

import type { SimpleStore } from "octagonal-wheels/databases/SimpleStoreBase";
import { BASE_IS_NEW, EVEN, TARGET_IS_NEW } from "./models/shared.const.symbols.ts";
export type { SimpleStore };

export { sizeToHumanReadable } from "octagonal-wheels/number";
import { compatGlobal } from "./coreEnvFunctions";
import { ensureError } from "./utils.object.ts";

export function resolveWithIgnoreKnownError<T>(p: Promise<T>, def: T): Promise<T> {
    return new Promise((res, rej) => {
        p.then(res).catch((ex) => (isErrorOfMissingDoc(ex) ? res(def) : rej(ensureError(ex))));
    });
}

// Referenced below
// https://zenn.dev/sora_kumo/articles/539d7f6e7f3c63
export const Parallels = (ps = new Set<Promise<unknown>>()) => ({
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    add: (p: Promise<unknown>) => ps.add(!!p.then(() => ps.delete(p)).catch(() => ps.delete(p)) && p),
    wait: (limit: number) => ps.size >= limit && Promise.race(ps),
    all: () => Promise.all(ps),
});
export async function allSettledWithConcurrencyLimit<T>(processes: Promise<T>[], limit: number) {
    const ps = Parallels();
    for (const proc of processes) {
        ps.add(proc);
        await ps.wait(limit);
    }
    (await ps.all()).forEach(() => {});
}

export function getDocData(doc: string | string[]) {
    return typeof doc == "string" ? doc : doc.join("");
}
export function getDocDataAsArray(doc: string | string[]) {
    return typeof doc == "string" ? [doc] : doc;
}

export function getDocDataAsArrayBuffer(doc: string | string[] | ArrayBuffer) {
    if (doc instanceof ArrayBuffer) return new Uint8Array(doc);
    const docData = getDocDataAsArray(doc);
    const s = docData.map((e) => writeString(e));
    return concatUInt8Array(s);
}

export function isTextBlob(blob: Blob) {
    return blob.type === "text/plain";
}
/**
 * Normalises content to a Blob through the legacy Commonlib entry point.
 *
 * @param data - Text, ordered text parts, binary bytes, or an existing Blob.
 * @returns The original Blob, or a new text or binary Blob for other inputs.
 * @remarks
 * This compatibility wrapper retains the `createBlob` name and delegates to
 * `toBlob` from `octagonal-wheels/binary/blob`. Existing Blob instances retain
 * their identity and MIME type. Text retains transparent line endings; binary
 * views contribute only their visible bytes. Calls use the current realm's
 * Blob constructor. Document classification and decoding remain in
 * {@link readAsBlob}; importing this legacy module retains its existing
 * environment initialisation.
 */
export function createBlob(data: string | string[] | Uint8Array<ArrayBuffer> | ArrayBuffer | Blob): Blob {
    return toBlob(data);
}

export function isTextDocument(doc: LoadedEntry) {
    return doc.type === "plain" || doc.datatype === "plain";
}

export function readAsBlob(doc: LoadedEntry) {
    if (isTextDocument(doc)) {
        return createTextBlob(doc.data);
    } else {
        return createBinaryBlob(decodeBinary(doc.data));
    }
}
export function readContent(doc: LoadedEntry) {
    if (isTextDocument(doc)) {
        return getDocData(doc.data);
    } else {
        return decodeBinary(doc.data);
    }
}

const isIndexDBCmpExist = typeof compatGlobal?.indexedDB?.cmp !== "undefined";

async function isArrayBufferContentEqual(left: ArrayBuffer, right: ArrayBuffer): Promise<boolean> {
    return (await arrayBufferToBase64Single(left)) === (await arrayBufferToBase64Single(right));
}

/**
 * Tests whether legacy document-content inputs represent equal bytes.
 *
 * @param docA - Text, ordered text parts, a Blob, or binary bytes.
 * @param docB - The second content value in any supported representation.
 * @returns Whether the normalised inputs contain equal bytes, ignoring MIME types.
 * @remarks
 * Equal strings return immediately. All other inputs are normalised with
 * {@link createBlob}, including distinct strings with identical UTF-8 bytes.
 * Different sizes return false
 * without reading content. IndexedDB comparison availability is selected at
 * module import; that path resolves the current method and receiver before
 * reading both complete Blobs sequentially, including empty inputs.
 * Otherwise, `isBlobContentEqual` from `octagonal-wheels/binary/blob` reads
 * pairs of parts of at most 10,000 bytes, using Commonlib's Base64 encoder and
 * its existing host Buffer fallback. Empty inputs on this path return true
 * without reads. Read and comparison failures propagate unchanged.
 */
export async function isDocContentSame(
    docA: string | string[] | Blob | ArrayBuffer | Uint8Array<ArrayBuffer>,
    docB: string | string[] | Blob | ArrayBuffer | Uint8Array<ArrayBuffer>
) {
    if (typeof docA === "string" && docA === docB) return true;
    const blob1 = createBlob(docA);
    const blob2 = createBlob(docB);
    if (isIndexDBCmpExist) {
        if (blob1.size != blob2.size) return false;
        return compatGlobal.indexedDB.cmp(await blob1.arrayBuffer(), await blob2.arrayBuffer()) === 0;
    }
    return isBlobContentEqual(blob1, blob2, isArrayBufferContentEqual);
}

export function isObfuscatedEntry(doc: DatabaseEntry): doc is AnyEntry {
    if (doc._id.startsWith(IDPrefixes.Obfuscated)) {
        return true;
    }
    return false;
}

export function isEncryptedChunkEntry(doc: DatabaseEntry): doc is EntryLeaf {
    if (doc._id.startsWith(IDPrefixes.EncryptedChunk)) {
        return true;
    }
    return false;
}

export function isSyncInfoEntry(doc: DatabaseEntry): doc is SyncInfo {
    if (doc._id == SYNCINFO_ID) {
        return true;
    }
    return false;
}

export function memorizeFuncWithLRUCache<T, U>(func: (key: T) => U) {
    const cache = new LRUCache<T, U>(100, 100000, true);
    return (key: T) => {
        const isExists = cache.has(key);
        if (isExists) return cache.get(key);
        const value = func(key);
        cache.set(key, value);
        return value;
    };
}

export function memorizeFuncWithLRUCacheMulti<T extends unknown[], U>(func: (...keys: T) => U) {
    const cache = new LRUCache<string, U>(100, 100000, true);
    return (keys: T) => {
        const theKey = keys
            .map((e) =>
                typeof e == "string" || typeof e == "number" || typeof e == "boolean" ? e.toString() : JSON.stringify(e)
            )
            .join("-");
        const isExists = cache.has(theKey);
        if (isExists) return cache.get(theKey);
        const value = func(...keys);
        cache.set(theKey, value);
        return value;
    };
}

/**
 *
 * @param exclusion return only not exclusion
 * @returns
 *
 * ["something",false,"aaaaa"].filter(onlyNot(false)) => yields ["something","aaaaaa"]. but, as string[].
 */
export function onlyNot<A, B>(exclusion: B) {
    function _onlyNot(item: A | B): item is Exclude<A, B> {
        if (item === exclusion) return false;
        return true;
    }
    return _onlyNot;
}

const lastProcessed = {} as Record<string, number>;
function markInterval(key: string, now?: number) {
    const next = now ?? Date.now();
    if (lastProcessed?.[key] ?? 0 < next) {
        lastProcessed[key] = next;
    }
}
/**
 * Run task with keeping minimum interval
 * @param key waiting key
 * @param interval interval (ms)
 * @param task task to perform.
 * @returns result of task
 * @remarks This function is not designed to be concurrent.
 */
export async function runWithInterval<T>(key: string, interval: number, task: () => Promise<T>): Promise<T> {
    const now = Date.now();
    try {
        if (!(key in lastProcessed)) {
            markInterval(key, now);
            return await task();
        }

        const last = lastProcessed[key];
        const diff = now - last;
        if (diff < interval) {
            markInterval(key, now);
            await delay(diff);
        }
        markInterval(key);
        return await task();
    } finally {
        markInterval(key);
    }
}

/**
 * Run task with keeping minimum interval on start
 * @param key waiting key
 * @param interval interval (ms)
 * @param task task to perform.
 * @returns result of task
 * @remarks This function is not designed to be concurrent.
 */
export async function runWithStartInterval<T>(key: string, interval: number, task: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (!(key in lastProcessed)) {
        markInterval(key, now);
        return await task();
    }

    const last = lastProcessed[key];
    const diff = now - last;
    if (diff < interval) {
        markInterval(key, now);
        await delay(diff);
    }
    markInterval(key);
    return await task();
}

export const globalConcurrencyController = Semaphore(50);

export function determineTypeFromBlob(data: Blob): "newnote" | "plain" {
    return isTextBlob(data) ? "plain" : "newnote";
}

/**
 * Whether remediation mode is active.
 *
 * While a modification-time limit is configured, Commonlib refuses every reconciliation scan
 * between the storage and the local database and keeps storage events unqueued, so that a state
 * being recovered is not overwritten by the current one. A host therefore stays unready while the
 * limit is configured, because readiness depends upon that refused scan. Applying the limit to the
 * documents which arrive is the responsibility of the host.
 * @param settings Settings to inspect
 * @returns `true` when a modification-time limit is configured.
 */
export function isRemediationModeActive(settings: Pick<ObsidianLiveSyncSettings, "maxMTimeForReflectEvents">): boolean {
    return (settings.maxMTimeForReflectEvents ?? 0) > 0;
}

export function determineType(
    path: string,
    data: string | string[] | Uint8Array | ArrayBuffer | Blob
): "newnote" | "plain" {
    if (data instanceof Blob) {
        return determineTypeFromBlob(data);
    }
    if (isPlainText(path)) return "plain";
    if (data instanceof Uint8Array) return "newnote";
    if (data instanceof ArrayBuffer) return "newnote";
    // string | string[]
    return "plain";
}

export function isAnyNote(doc: DatabaseEntry): doc is NewEntry | PlainEntry {
    return "type" in doc && (doc.type == "newnote" || doc.type == "plain");
}
export function isLoadedEntry(doc: DatabaseEntry): doc is LoadedEntry {
    return "type" in doc && (doc.type == "newnote" || doc.type == "plain") && "data" in doc;
}

export { isDeletedEntry } from "./utils.doc.ts";
export function createSavingEntryFromLoadedEntry(doc: LoadedEntry): SavingEntry {
    const data = readAsBlob(doc);
    const type = determineType(doc.path, data);
    return {
        ...doc,
        data: data,
        datatype: type,
        type,
        children: [],
    };
}

export function setAllItems<T>(set: Set<T>, items: T[]) {
    items.forEach((e) => set.add(e));
    return set;
}

const map = {
    "\n": "\\n",
    "\r": "\\r",
    "\\": "\\\\",
} as Record<string, string>;
const revMap = {
    "\\n": "\n",
    "\\r": "\r",
    "\\\\": "\\",
} as Record<string, string>;
/** Two literal characters marking an escaped V1 string. */
export const NEWLINE_ESCAPE_PREFIX = "\\f";

export function escapeNewLineFromString(str: string) {
    if (str.indexOf("\n") === -1 && str.indexOf("\r") === -1) {
        return str;
    }
    const p = str.replace(/(\n|\r|\\)/g, (m) => `${map[m]}`);
    return NEWLINE_ESCAPE_PREFIX + p;
}

export function unescapeNewLineFromString(str: string) {
    if (!str.startsWith(NEWLINE_ESCAPE_PREFIX)) {
        return str;
    }
    const p = str.substring(NEWLINE_ESCAPE_PREFIX.length).replace(/(\\n|\\r|\\\\)/g, (m) => `${revMap[m]}`);
    return p;
}

export function escapeMarkdownValue<T>(value: T): T {
    if (typeof value === "string") {
        return replaceAllPairs(value, ["|", "\\|"], ["`", "\\`"]) as unknown as T;
    } else {
        return value;
    }
}

export function timeDeltaToHumanReadable(delta: number) {
    return formatDuration(delta);
}

export async function wrapException<T>(func: () => Promise<Awaited<T>>): Promise<Awaited<T> | Error> {
    try {
        return await func();
    } catch (ex) {
        if (ex instanceof Error) {
            return ex;
        }
        return new Error(String(ex));
    }
}

// numeric array to range
// IN  : [1,2,3,5,6,10,11]
// OUT : `1-3,5-6,10-11`

export function toRanges(sorted: number[]) {
    // const sorted = numbers.sort((a, b) => a - b);
    if (sorted?.length == 0) return "";
    const ranges = [];
    let start = sorted[0];
    let end = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === end + 1) {
            end = sorted[i];
        } else {
            ranges.push(start === end ? `${start.toString(32)}` : `${start.toString(32)}-${end.toString(32)}`);
            start = sorted[i];
            end = sorted[i];
        }
    }
    ranges.push(start === end ? `${start.toString(32)}` : `${start.toString(32)}-${end.toString(32)}`);

    return ranges.join(",");
}

const previousValues = new Map<string, unknown>();
export function isDirty(key: string, value: unknown) {
    const prev = previousValues.get(key);
    if (prev === value) return false;
    previousValues.set(key, value);
    return true;
}

export function tryParseJSON<T extends object>(str: string, fallbackValue?: T): T | undefined {
    try {
        return JSON.parse(str) as T;
    } catch {
        return fallbackValue;
    }
}

export {
    mergeObject,
    applyPatch,
    generatePatchObj,
    flattenObject,
    isObjectMargeApplicable,
    isSensibleMargeApplicable,
} from "./utils.patch.ts";

export function parseHeaderValues(strHeader: string): Record<string, string> {
    const headers: Record<string, string> = {};
    const lines = strHeader.split("\n");
    for (const line of lines) {
        const [key, value] = line.split(":", 2).map((e) => e.trim());
        if (key && value) {
            headers[key] = value;
        }
    }
    return headers;
}

/***
 * Parse custom regular expression
 * @param regexp
 * @returns [negate: boolean, regexp: string]
 * @example `!!foo` => [true, "foo"]
 * @example `foo` => [false, "foo"]
 */
export function parseCustomRegExp(regexp: CustomRegExpSource): ParsedCustomRegExp {
    if (regexp.startsWith("!!")) {
        return [true, regexp.slice(2)];
    }
    return [false, regexp];
}
export function matchRegExp(regexp: CustomRegExpSource, target: string) {
    const [negate, regexpWithoutNegate] = parseCustomRegExp(regexp);
    if (regexpWithoutNegate.length == 0) return false;
    const re = new RegExp(regexpWithoutNegate);
    return negate ? !re.test(target) : re.test(target);
}
export function isValidRegExp(regexp: CustomRegExpSource) {
    try {
        const [, exp] = parseCustomRegExp(regexp);
        new RegExp(exp);
        return true;
    } catch {
        return false;
    }
}
export function isInvertedRegExp(regexp: CustomRegExpSource) {
    const [negate] = parseCustomRegExp(regexp);
    return negate;
}

function parseCustomRegExpList<D extends string>(list: CustomRegExpSourceList<D>, flags?: string, delimiter?: D) {
    const d = delimiter ?? ",";
    const source = `${list ?? ""}`;
    const items = source
        .split(d)
        .map((item) => item.split("\n").join("").trim())
        .filter((e) => e);
    return items.map((e) => new CustomRegExp(e as unknown as CustomRegExpSource, flags));
}

export function constructCustomRegExpList<D extends string>(
    items: CustomRegExpSource[],
    delimiter: D
): CustomRegExpSourceList<D> {
    return joinDelimitedList(items.map((e) => `${e}`), `${delimiter}`) as CustomRegExpSourceList<D>;
}
export function splitCustomRegExpList<D extends string>(list: CustomRegExpSourceList<D>, delimiter: D) {
    return splitDelimitedList(`${list ?? ""}`, delimiter) as CustomRegExpSource[];
}

export class CustomRegExp {
    regexp: RegExp;
    negate: boolean;
    pattern: string;
    constructor(regexp: CustomRegExpSource, flags?: string) {
        const [negate, exp] = parseCustomRegExp(regexp);
        this.pattern = exp;
        this.regexp = new RegExp(exp, flags);
        this.negate = negate;
    }
    test(str: string) {
        return this.negate ? !this.regexp.test(str) : this.regexp.test(str);
    }
}

type RegExpSettingKey =
    | "syncOnlyRegEx"
    | "syncIgnoreRegEx"
    | "syncInternalFilesIgnorePatterns"
    | "syncInternalFilesTargetPatterns"
    | "syncInternalFileOverwritePatterns";
export function getFileRegExp(settings: ObsidianLiveSyncSettings | RemoteDBSettings, key: RegExpSettingKey) {
    const flagCase = settings.handleFilenameCaseSensitive ? "" : "i";
    if (
        key === "syncInternalFilesIgnorePatterns" ||
        key === "syncInternalFilesTargetPatterns" ||
        key === "syncInternalFileOverwritePatterns"
    ) {
        const regExp = (settings as ObsidianLiveSyncSettings)[key];
        return parseCustomRegExpList(regExp, flagCase, ",");
    }
    const regExp = settings[key];
    return parseCustomRegExpList(regExp, flagCase, "|[]|");
}

/**
 * Copies properties from the source object to the target object only if they exist in the target.
 * @param source The object to copy properties from.
 * @param target The object to copy properties to.
 */
export function copyTo<T extends object, U extends T>(source: U, target: T): void {
    for (const key of Object.keys(target) as (keyof T)[]) {
        target[key] = source[key];
    }
}

// export function getConnectionSummaryP2P(settings: P2PConnectionInfo) { }
// export function getConnectionSummaryBucket(settings: BucketSyncSetting) { }
// export function getConnectionSummaryCouchDB(settings: CouchDBConnection) { }
// export function getConnectionSummaryE2EE(settings: EncryptionSettings) { }

export function pickBucketSyncSettings(setting: ObsidianLiveSyncSettings): BucketSyncSetting {
    return {
        bucket: setting.bucket,
        region: setting.region,
        endpoint: setting.endpoint,
        accessKey: setting.accessKey,
        secretKey: setting.secretKey,
        bucketPrefix: setting.bucketPrefix,
        forcePathStyle: setting.forcePathStyle,
        useCustomRequestHandler: setting.useCustomRequestHandler,
        bucketCustomHeaders: setting.bucketCustomHeaders,
    };
}

export function pickCouchDBSyncSettings(setting: ObsidianLiveSyncSettings): CouchDBConnection {
    return {
        couchDB_URI: setting.couchDB_URI,
        couchDB_USER: setting.couchDB_USER,
        couchDB_PASSWORD: setting.couchDB_PASSWORD,
        couchDB_DBNAME: setting.couchDB_DBNAME,
        useRequestAPI: setting.useRequestAPI,
        // Advanced settings
        couchDB_CustomHeaders: setting.couchDB_CustomHeaders,
        jwtAlgorithm: setting.jwtAlgorithm,
        jwtExpDuration: setting.jwtExpDuration,
        jwtKey: setting.jwtKey,
        jwtKid: setting.jwtKid,
        jwtSub: setting.jwtSub,
        useJWT: setting.useJWT,
    };
}

export function pickEncryptionSettings(setting: ObsidianLiveSyncSettings | EncryptionSettings): EncryptionSettings {
    return {
        E2EEAlgorithm: setting.E2EEAlgorithm,
        encrypt: setting.encrypt,
        passphrase: setting.passphrase,
        usePathObfuscation: setting.usePathObfuscation,
        encryptInternalMetadata: setting.encryptInternalMetadata,
        acceptUnencryptedContent: normaliseAcceptUnencryptedContent(setting.acceptUnencryptedContent),
        idDerivationVersion: setting.idDerivationVersion,
        idDerivationKey: setting.idDerivationKey,
    };
}
export function pickP2PSyncSettings(setting: Partial<ObsidianLiveSyncSettings> & P2PConnectionInfo): P2PConnectionInfo {
    return {
        P2P_Enabled: setting.P2P_Enabled,
        P2P_AppID: setting.P2P_AppID,
        P2P_roomID: setting.P2P_roomID,
        P2P_passphrase: setting.P2P_passphrase,
        P2P_relays: setting.P2P_relays,
        P2P_AutoStart: setting.P2P_AutoStart,
        P2P_AutoBroadcast: setting.P2P_AutoBroadcast,
        P2P_DevicePeerName: setting.P2P_DevicePeerName || "",
        P2P_turnServers: setting.P2P_turnServers,
        P2P_turnUsername: setting.P2P_turnUsername,
        P2P_turnCredential: setting.P2P_turnCredential,
        P2P_maxWirePayloadBytes: normaliseP2PMaxWirePayloadBytes(setting.P2P_maxWirePayloadBytes),
        P2P_connectionPath: normaliseP2PConnectionPath(setting.P2P_connectionPath),
        P2P_managedType: setting.P2P_managedType,
        P2P_managedId: setting.P2P_managedId,
        P2P_managedToken: setting.P2P_managedToken,
    };
}

export function wrapByDefault<T, U>(func: () => T, onError: (err: Error) => U): T | U {
    try {
        return func();
    } catch (ex) {
        const error = ex instanceof Error ? ex : new Error(String(ex));
        return onError(error);
    }
}

const resolution = 2000;
export function compareMTime(
    baseMTime: number,
    targetMTime: number
): typeof BASE_IS_NEW | typeof TARGET_IS_NEW | typeof EVEN {
    const truncatedBaseMTime = ~~(baseMTime / resolution) * resolution;
    const truncatedTargetMTime = ~~(targetMTime / resolution) * resolution;
    // Logger(`Resolution MTime ${truncatedBaseMTime} and ${truncatedTargetMTime} `, LOG_LEVEL_VERBOSE);
    if (truncatedBaseMTime == truncatedTargetMTime) return EVEN;
    if (truncatedBaseMTime > truncatedTargetMTime) return BASE_IS_NEW;
    if (truncatedBaseMTime < truncatedTargetMTime) return TARGET_IS_NEW;
    throw new Error("Unexpected error");
}

export function displayRev(rev: string) {
    const [number, hash] = rev.split("-");
    return `${number}-${hash.substring(0, 6)}`;
}

/**
 * Generate a random P2P Room ID in the format `123-456-789-abc`.
 */
export function generateP2PRoomId(): string {
    const randomValues = new Uint16Array(4);
    crypto.getRandomValues(randomValues);
    const MAX_UINT16 = 65536;
    const a = Math.floor((randomValues[0] / MAX_UINT16) * 1000);
    const b = Math.floor((randomValues[1] / MAX_UINT16) * 1000);
    const c = Math.floor((randomValues[2] / MAX_UINT16) * 1000);
    const dRange = 36 * 36 * 36;
    const d = Math.floor((randomValues[3] / MAX_UINT16) * dRange);
    return `${a.toString().padStart(3, "0")}-${b.toString().padStart(3, "0")}-${c
        .toString()
        .padStart(3, "0")}-${d.toString(36).padStart(3, "0")}`;
}

/**
 * Extract the stable suffix (last segment) from a Room ID.
 */
export function extractP2PRoomSuffix(roomId: string): string {
    const trimmed = roomId.trim();
    if (trimmed === "") return "";
    const parts = trimmed
        .split("-")
        .map((e) => e.trim())
        .filter((e) => e);
    if (parts.length === 0) return "";
    return parts[parts.length - 1] ?? "";
}
