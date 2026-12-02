import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { LOG_LEVEL_VERBOSE, type FilePathWithPrefix } from "@lib/common/types";
import type { KeyValueDatabase } from "@lib/interfaces/KeyValueDatabase";
import { compatGlobal } from "@lib/common/coreEnvFunctions";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { convertCase } from "./paths";

// In-memory map to track file modification times for offline scanning.
type FileStatusState = { map: Map<string, number>; timeout: number | null; loaded: boolean; scanLock: symbol };
const fileStatuses = new WeakMap<object, FileStatusState>();
const FILE_STATUS_MAP_KEY = "fileStatusMap";
const FILE_STATUS_MAP_LOCK = "offlineScanner-fileStatusMap";
/**
 * Borrow the in-memory observations and scan lock for one backing store.
 * @param host - Owner of the active key-value database.
 * @returns Shared process-local state; no database operation is performed.
 */
export function fileStatus(host: NecessaryServices<"keyValueDB", never>): FileStatusState {
    // Wrappers sharing the same backing store must share observations and the scan lock.
    const owner = host.services.keyValueDB.kvDB ?? host.services.keyValueDB;
    let state = fileStatuses.get(owner);
    if (!state) {
        state = { map: new Map(), timeout: null, loaded: false, scanLock: Symbol("offlineScanner-scan") };
        fileStatuses.set(owner, state);
    }
    return state;
}
/**
 * Drain an earlier scheduled write before reloading durable observations.
 * @param host - Owner of the active key-value database.
 * @returns After the map has been loaded under the persistence lock.
 * @throws If a required backing-store read or preceding write fails.
 */
export async function loadFileStatus(host: NecessaryServices<"keyValueDB", never>) {
    // A preceding explicit scan may have returned with a scheduled write. Drain
    // that observation before replacing the map from durable state.
    const state = fileStatus(host);
    const kvDB = host.services.keyValueDB.kvDB;
    if (state.timeout !== null) await flushFileStatus(host);
    await withLock(FILE_STATUS_MAP_LOCK, async () => {
        const items = kvDB?.get ? await kvDB.get<Record<string, number>>(FILE_STATUS_MAP_KEY) : undefined;
        state.map = new Map(Object.entries(items ?? {}));
        state.loaded = true;
    });
}
/**
 * Write captured observations under the persistence lock if their original store is still selected.
 * @throws Write errors from the current store. A closed or replaced store skips the write.
 */
async function _saveFileStatus(
    host: NecessaryServices<"keyValueDB", never>,
    state: FileStatusState,
    kvDB: KeyValueDatabase
) {
    await withLock(FILE_STATUS_MAP_LOCK, async () => {
        let selectedStore: KeyValueDatabase;
        try {
            selectedStore = host.services.keyValueDB.kvDB;
        } catch {
            // The backing store may no longer exist after an explicit close or reset.
            return;
        }
        if (selectedStore === kvDB && kvDB?.set) {
            await kvDB.set(FILE_STATUS_MAP_KEY, Object.fromEntries(state.map));
        }
    });
}
/**
 * Cancel the scheduled callback and await an ordered last-seen write.
 * @param host - Owner of the map and backing store.
 * @returns After writing to the current store, or after skipping a captured store which has since retired.
 * @throws If persistence fails; physical file effects are not rolled back.
 */
export async function flushFileStatus(host: NecessaryServices<"keyValueDB", never>) {
    const state = fileStatus(host);
    if (state.timeout !== null) compatGlobal.clearTimeout(state.timeout);
    state.timeout = null;
    await _saveFileStatus(host, state, host.services.keyValueDB.kvDB);
}

/**
 * Remove a stale presence record before Metadata identity repair publishes its target.
 * @param host - Borrowed settings and key-value storage capabilities.
 * @param path - Logical path whose comparison key must be forgotten.
 * @returns After loading any missing map state and persisting the removal.
 * @remarks Retaining this record could turn the repaired database-only target
 * into an apparent later local deletion. No Vault file or Metadata is modified.
 * @throws If loading or persisting the last-seen map fails.
 */
export async function clearOfflineScannerLastSeen(
    host: NecessaryServices<"setting" | "keyValueDB", never>,
    path: FilePathWithPrefix
): Promise<void> {
    const key = convertCase(host.services.setting.currentSettings(), path);
    const state = fileStatus(host);
    if (state.timeout !== null) compatGlobal.clearTimeout(state.timeout);
    state.timeout = null;
    await withLock(FILE_STATUS_MAP_LOCK, async () => {
        const kvDB = host.services.keyValueDB.kvDB;
        if (!state.loaded) {
            const persisted = kvDB?.get ? await kvDB.get<Record<string, number>>(FILE_STATUS_MAP_KEY) : undefined;
            state.map = new Map(Object.entries(persisted ?? {}));
            state.loaded = true;
        }
        state.map.delete(key);
        if (kvDB?.set) await kvDB.set(FILE_STATUS_MAP_KEY, Object.fromEntries(state.map));
    });
}

/**
 * Schedule one coalesced map write without awaiting persistence.
 * @param host - Owner of the observations to save.
 * @param log - Host-provided scan logger for asynchronous write failures.
 * @param immediate - Replace pending work with a zero-delay callback when true.
 * @remarks Ordinary updates keep the first pending deadline; this is not a
 * debounce. The callback writes only to the store captured when scheduled and logs write failures at
 * verbose level. Use flushFileStatus when completion depends on the ordered write.
 */
export function saveFileStatus(host: NecessaryServices<"keyValueDB", never>, log: LogFunction, immediate = false) {
    const state = fileStatus(host);
    const kvDB = host.services.keyValueDB.kvDB;
    if (immediate && state.timeout !== null) {
        compatGlobal.clearTimeout(state.timeout);
        state.timeout = null;
    }
    if (state.timeout === null) {
        state.timeout = compatGlobal.setTimeout(
            () => {
                state.timeout = null;
                void _saveFileStatus(host, state, kvDB).catch((error) => log(error, LOG_LEVEL_VERBOSE));
            },
            immediate ? 0 : 1000
        );
    }
}
/**
 * Remember a raw observed mtime and request a coalesced save.
 * @param host - Owner of the last-seen state.
 * @param log - Host-provided scan logger for asynchronous write failures.
 * @param key - Already-normalised comparison key.
 * @param mtime - Observed storage timestamp, which does not prove unchanged bytes.
 */
export function updateFileMTimeInMap(
    host: NecessaryServices<"keyValueDB", never>,
    log: LogFunction,
    key: string,
    mtime: number
) {
    fileStatus(host).map.set(key, mtime);
    saveFileStatus(host, log);
}
/**
 * Read the current in-memory last-seen observation without storage access.
 * @param host - Owner of the loaded map.
 * @param key - Already-normalised comparison key.
 * @returns The remembered timestamp, or undefined when no observation exists.
 */
export function getFileMTimeFromMap(host: NecessaryServices<"keyValueDB", never>, key: string): number | undefined {
    return fileStatus(host).map.get(key);
}
