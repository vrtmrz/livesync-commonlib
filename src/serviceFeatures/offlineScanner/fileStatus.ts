import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { LOG_LEVEL_VERBOSE, type FilePathWithPrefix, type ObsidianLiveSyncSettings } from "@lib/common/types";
import type { KeyValueDatabase } from "@lib/interfaces/KeyValueDatabase";
import { compatGlobal } from "@lib/common/coreEnvFunctions";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { KeyValueDBService } from "@lib/services/base/KeyValueDBService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { convertCase } from "./paths";

type FileStatusState = { map: Map<string, number>; timeout: number | null; loaded: boolean; scanLock: symbol };
const fileStatuses = new WeakMap<object, FileStatusState>();
const FILE_STATUS_MAP_KEY = "fileStatusMap";
const FILE_STATUS_MAP_LOCK = "offlineScanner-fileStatusMap";

/** The key-value store which holds the last-seen records. */
export type FileStatusStore = Pick<KeyValueDBService, "kvDB">;

/** Last-seen observations and persistence bound to one backing store. */
export interface FileStatusContext {
    readonly state: FileStatusState;
    readonly kvDB: KeyValueDatabase;
    readonly keyValueDB: FileStatusStore;
}

/**
 * Capture the backing store and its shared last-seen state.
 * @remarks Callers sharing the store also share its scan lock and scheduled save.
 */
export function captureFileStatus(keyValueDB: FileStatusStore): FileStatusContext {
    const kvDB = keyValueDB.kvDB;
    const owner = kvDB ?? keyValueDB;
    let state = fileStatuses.get(owner);
    if (!state) {
        state = { map: new Map(), timeout: null, loaded: false, scanLock: Symbol("offlineScanner-scan") };
        fileStatuses.set(owner, state);
    }
    return { state, kvDB, keyValueDB };
}

function isCurrentFileStatus({ keyValueDB, kvDB }: FileStatusContext): boolean {
    try {
        return keyValueDB.kvDB === kvDB;
    } catch {
        // The backing store may no longer exist after an explicit close or reset.
        return false;
    }
}

function cancelPendingSave(state: FileStatusState): void {
    if (state.timeout !== null) {
        compatGlobal.clearTimeout(state.timeout);
        state.timeout = null;
    }
}

async function readFileStatus({ kvDB, state }: FileStatusContext): Promise<void> {
    const entries = kvDB?.get ? await kvDB.get<Record<string, number>>(FILE_STATUS_MAP_KEY) : undefined;
    state.map = new Map(Object.entries(entries ?? {}));
    state.loaded = true;
}

async function writeFileStatus({ kvDB, state }: FileStatusContext): Promise<void> {
    if (kvDB?.set) {
        await kvDB.set(FILE_STATUS_MAP_KEY, Object.fromEntries(state.map));
    }
}

/**
 * Drain a scheduled write before reloading the last-seen map from the captured store.
 * @throws If a required read or the preceding write fails.
 */
export async function loadFileStatus(status: FileStatusContext): Promise<void> {
    if (status.state.timeout !== null) {
        await flushFileStatus(status);
    }
    await withLock(FILE_STATUS_MAP_LOCK, () => readFileStatus(status));
}

async function persistFileStatus(status: FileStatusContext): Promise<void> {
    await withLock(FILE_STATUS_MAP_LOCK, async () => {
        if (isCurrentFileStatus(status)) {
            await writeFileStatus(status);
        }
    });
}

/**
 * Cancel the scheduled callback and await an ordered write to the captured store when current.
 * @throws If persistence fails. Physical file effects remain committed.
 */
export async function flushFileStatus(status: FileStatusContext): Promise<void> {
    cancelPendingSave(status.state);
    await persistFileStatus(status);
}

function requireCurrentFileStatus(status: FileStatusContext): void {
    if (!isCurrentFileStatus(status)) {
        throw new Error("The last-seen store changed while clearing a path.");
    }
}

/**
 * Remove a stale presence record before Metadata identity repair publishes its target.
 * @param host - Borrowed settings and key-value storage capabilities.
 * @param path - Logical path whose comparison key must be forgotten.
 * @returns After loading any missing map state and persisting the removal.
 * @remarks Retaining this record could turn the repaired database-only target into an apparent later local deletion.
 * @throws If the store changes or if loading or persisting the last-seen map fails.
 */
export async function clearOfflineScannerLastSeen(
    host: NecessaryServices<"setting" | "keyValueDB", never>,
    path: FilePathWithPrefix
): Promise<void> {
    const key = convertCase(host.services.setting.currentSettings(), path);
    const status = captureFileStatus(host.services.keyValueDB);
    cancelPendingSave(status.state);
    await withLock(FILE_STATUS_MAP_LOCK, async () => {
        requireCurrentFileStatus(status);
        if (!status.state.loaded) {
            await readFileStatus(status);
            requireCurrentFileStatus(status);
        }
        forgetFileMTime(status, key);
        await writeFileStatus(status);
    });
}

/**
 * Forget the records of paths which ordinary file handling deleted or moved away while running.
 * @param keyValueDB - Borrowed key-value store which holds the records.
 * @param settings - Active path-normalisation and filename-case settings.
 * @param paths - Logical paths which no longer hold the observed files.
 * @param log - Host-provided logger for asynchronous write failures.
 * @returns Whether a record of the current store was removed.
 * @remarks A forgotten record can only make a later scan restore a file instead of deleting it. The stored map is
 * loaded first when necessary, so a partial map never replaces the stored records, and nothing is written when the
 * store changes meanwhile. The write is coalesced with other last-seen updates.
 * @throws If the stored map cannot be read.
 */
export async function forgetOfflineScannerLastSeen(
    keyValueDB: FileStatusStore,
    settings: ObsidianLiveSyncSettings,
    paths: readonly FilePathWithPrefix[],
    log: LogFunction
): Promise<boolean> {
    const status = captureFileStatus(keyValueDB);
    if (!status.kvDB) {
        return false;
    }
    const keys = paths.map((path) => convertCase(settings, path));
    const removed = await withLock(FILE_STATUS_MAP_LOCK, async () => {
        if (!isCurrentFileStatus(status)) {
            return false;
        }
        if (!status.state.loaded) {
            // Observations made in this session before loading are newer than the stored records.
            const observed = status.state.map;
            await readFileStatus(status);
            if (!isCurrentFileStatus(status)) {
                return false;
            }
            for (const [key, mtime] of observed) {
                status.state.map.set(key, mtime);
            }
        }
        let changed = false;
        for (const key of keys) {
            changed = status.state.map.delete(key) || changed;
        }
        return changed;
    });
    if (removed) {
        saveFileStatus(status, log);
    }
    return removed;
}

/**
 * Schedule a coalesced write of the captured observations.
 * @param status - Captured store and observations.
 * @param log - Host-provided logger for asynchronous write failures.
 * @param immediate - Replace pending work with a zero-delay callback when true.
 * @remarks Ordinary updates keep the first deadline. The callback checks the captured store under the persistence lock.
 */
export function saveFileStatus(status: FileStatusContext, log: LogFunction, immediate = false): void {
    const { state } = status;
    if (immediate) {
        cancelPendingSave(state);
    }
    if (state.timeout === null) {
        state.timeout = compatGlobal.setTimeout(
            () => {
                state.timeout = null;
                void persistFileStatus(status).catch((error) => log(error, LOG_LEVEL_VERBOSE));
            },
            immediate ? 0 : 1000
        );
    }
}

/** Record a raw observed mtime using an already normalised comparison key. */
export function rememberFileMTime(status: FileStatusContext, key: string, mtime: number): void {
    status.state.map.set(key, mtime);
}

/** Remove the last-seen observation for an already normalised comparison key. */
export function forgetFileMTime(status: FileStatusContext, key: string): void {
    status.state.map.delete(key);
}

/** Return the remembered timestamp without reading the backing store. */
export function getFileMTimeFromMap(status: FileStatusContext, key: string): number | undefined {
    return status.state.map.get(key);
}

/** Test whether the captured map records an observation for this key. */
export function hasFileMTime(status: FileStatusContext, key: string): boolean {
    return status.state.map.has(key);
}
