import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { LOG_LEVEL_VERBOSE, type FilePathWithPrefix, type ObsidianLiveSyncSettings } from "@lib/common/types";
import type { KeyValueDatabase } from "@lib/interfaces/KeyValueDatabase";
import { compatGlobal } from "@lib/common/coreEnvFunctions";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { KeyValueDBService } from "@lib/services/base/KeyValueDBService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { convertCase } from "./paths";

type FileStatusState = {
    map: Map<string, number>;
    timeout: number | null;
    loaded: boolean;
    scanLock: symbol;
    /**
     * One note for each running operation which works from what it observed earlier: a scan attempt, or a standalone
     * pair. Each holds the keys which ordinary file handling has forgotten since that operation began.
     */
    forgottenNotes: Set<Set<string>>;
    /**
     * Keys whose removal by ordinary file handling has not been written yet. The store can still hold their records,
     * which are older than the removal, so a read of the stored map leaves them out until a write of the map succeeds.
     */
    unwrittenRemovals: Set<string>;
};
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
        state = {
            map: new Map(),
            timeout: null,
            loaded: false,
            scanLock: Symbol("offlineScanner-scan"),
            forgottenNotes: new Set(),
            unwrittenRemovals: new Set(),
        };
        fileStatuses.set(owner, state);
    }
    return { state, kvDB, keyValueDB };
}

/**
 * Note the paths which ordinary file handling forgets while an operation works from what it observed earlier.
 * @param status - Last-seen state shared by the operation and ordinary file handling.
 * @returns A function which ends the note once the operation has finished.
 * @remarks A scan attempt processes its pairs from a storage listing which it took earlier, and a standalone pair
 * holds the file and the entry which its caller observed. A file which is deleted or moved away afterwards is still
 * in that observation, so the operation would record its time again and the record would outlive the file. While
 * any note holds a path, {@link rememberFileMTime} ignores it. Operations can overlap, so each keeps its own note,
 * and one which ends leaves the others in place.
 */
export function noteForgottenDuringScan(status: FileStatusContext): () => void {
    const forgotten = new Set<string>();
    status.state.forgottenNotes.add(forgotten);
    return () => {
        status.state.forgottenNotes.delete(forgotten);
    };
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
    for (const key of state.unwrittenRemovals) {
        state.map.delete(key);
    }
    state.loaded = true;
}

async function writeFileStatus({ kvDB, state }: FileStatusContext): Promise<void> {
    if (kvDB?.set) {
        const removals = [...state.unwrittenRemovals];
        await kvDB.set(FILE_STATUS_MAP_KEY, Object.fromEntries(state.map));
        // The store no longer holds a record which these removals made stale: it holds none, or a newer observation.
        for (const key of removals) {
            state.unwrittenRemovals.delete(key);
        }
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
 * @param log - Receives a failure of the save which is scheduled when the removal cannot be written at once.
 * @returns Whether a record of the current store was removed.
 * @remarks A forgotten record can only make a later scan restore a file instead of deleting it. The stored map is
 * loaded first when necessary, so a partial map never replaces the stored records, and nothing is written when the
 * store changes meanwhile. Every path is noted as an unwritten removal: until a write of the map succeeds, every read
 * of the stored map leaves its record out, so a stored record does not come back. That also covers a record which
 * another operation has removed from memory but not written yet. When a record is removed from memory here, the
 * remaining records are written before the persistence lock is released, so a scan which starts meanwhile loads the
 * map without it. When the stored map cannot be read, or the remaining records cannot be written, the paths stay
 * forgotten in memory and noted, and a failed write also schedules a save at once. A removal which no write carries
 * before the application ends is lost.
 * @throws If the stored map cannot be read, or the remaining records cannot be written.
 */
export async function forgetOfflineScannerLastSeen(
    keyValueDB: FileStatusStore,
    settings: ObsidianLiveSyncSettings,
    paths: readonly FilePathWithPrefix[],
    log: LogFunction = () => {}
): Promise<boolean> {
    const status = captureFileStatus(keyValueDB);
    if (!status.kvDB) {
        return false;
    }
    const keys = paths.map((path) => convertCase(settings, path));
    return await withLock(FILE_STATUS_MAP_LOCK, async () => {
        if (!isCurrentFileStatus(status)) {
            return false;
        }
        // An operation which observed storage before this removal must not record the paths again from that
        // observation.
        for (const note of status.state.forgottenNotes) {
            for (const key of keys) {
                note.add(key);
            }
        }
        if (!status.state.loaded) {
            // Observations made in this session before loading are newer than the stored records.
            const observed = status.state.map;
            try {
                await readFileStatus(status);
            } catch (error) {
                for (const key of keys) {
                    observed.delete(key);
                    status.state.unwrittenRemovals.add(key);
                }
                throw error;
            }
            if (!isCurrentFileStatus(status)) {
                return false;
            }
            for (const [key, mtime] of observed) {
                status.state.map.set(key, mtime);
            }
        }
        // A stored record of these paths is older than this removal, also when memory holds none because another
        // operation removed it and has not written yet.
        for (const key of keys) {
            status.state.unwrittenRemovals.add(key);
        }
        const removed = keys.filter((key) => status.state.map.delete(key));
        if (removed.length > 0) {
            try {
                await writeFileStatus(status);
            } catch (error) {
                // The store still holds the records, which reads leave out, and a scheduled save writes the removal
                // soon.
                saveFileStatus(status, log);
                throw error;
            }
        }
        return removed.length > 0;
    });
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

/**
 * Record a raw observed mtime using an already normalised comparison key.
 * @remarks An observation of a path which ordinary file handling has emptied since a running scan attempt or
 * standalone pair began is ignored, because what that operation observed can predate the removal.
 */
export function rememberFileMTime(status: FileStatusContext, key: string, mtime: number): void {
    for (const note of status.state.forgottenNotes) {
        if (note.has(key)) {
            return;
        }
    }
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
