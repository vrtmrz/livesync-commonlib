import type { LocalDatabaseReadScope } from "@lib/pouchdb/LocalDatabaseReadScope.ts";
import type PouchDB from "pouchdb-core";
import { Logger, LOG_LEVEL_VERBOSE, LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import {
    type SavingEntry,
    type EntryLeaf,
    type DocumentID,
    type EntryDoc,
    type NewEntry,
    type PlainEntry,
    IDPrefixes,
    type EntryBase,
    type EntryDocResponse,
    type FilePath,
    type FilePathWithPrefix,
    type LoadedEntry,
    REMOTE_COUCHDB,
    type ObsidianLiveSyncSettings,
    type MetaEntry,
    RemoteTypes,
    type NoteEntry,
} from "@lib/common/types";
import type { ContentSplitter } from "@lib/ContentSplitter/ContentSplitters";
import type { HashManager } from "@lib/managers/HashManager/HashManager";
import type { LayeredChunkManager as ChunkManager } from "@lib/managers/LayeredChunkManager";
import type { ChunkWriteOptions } from "@lib/managers/LayeredChunkManager/types";
import { serialized } from "octagonal-wheels/concurrency/lock";
import { createTextBlob, getFileRegExp, isTextBlob } from "@lib/common/utils";
import { hasReportedConflicts, isDeletedEntry, tryGetFilePath } from "@lib/common/utils.doc";
import { compatGlobal } from "@lib/common/coreEnvFunctions";
import type { NecessaryServicesInterfaces } from "@lib/interfaces/ServiceModule";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb";
import { stripAllPrefixes } from "@lib/string_and_binary/path";
import { ICHeader, ICXHeader, PSCHeader } from "@lib/common/models/fileaccess.const";
import type { GeneratedChunk } from "@lib/pouchdb/LiveSyncLocalDB";
import { ContentReadError } from "@lib/common/LSError.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { isOutOfBandCancellableIterator } from "@lib/worker/outOfBandCancelIterator.ts";

const MAX_WRITE_SIZE = 2_048_000; // Buffered chunk data in UTF-16 code units.

type Managers = {
    log?: LogFunction;
    hashManager: HashManager;
    chunkManager: ChunkManager;
    splitter: ContentSplitter;
    localDatabase: PouchDB.Database<EntryDoc>;
    readScope?: LocalDatabaseReadScope;
};
type NecessaryManagers<T extends keyof Managers> = Pick<Managers, T | "log" | "readScope">;
/**
 * Use the prepared database owner's shared read lifetime when supplied.
 * Standalone managers keep direct reads and do not gain caller-wait retirement.
 * This helper does not create another scope or own the Pouch lifetime.
 */
function readFromDatabase<T>(readScope: LocalDatabaseReadScope | undefined, operation: () => Promise<T>): Promise<T> {
    return readScope ? readScope.run(operation) : operation();
}

/** Select ancestry and stale-base handling when writing document metadata. */
type PutDBEntryRevisionTarget =
    /** Use the current winning revision, retaining the legacy forced-write behaviour. */
    | { mode: "latest" }
    /** Branch from this exact revision, even when it has already acquired children. */
    | { mode: "force-base"; baseRevision: string }
    /** Advance this exact live leaf through MVCC; a stale base must fail with 409. */
    | { mode: "live-base"; baseRevision: string }
    /** Preserve unknown ancestry as a fresh, parentless branch of the same document. */
    | { mode: "independent-root" };

function createChunkWritePipeline(
    pieces: AsyncIterator<string> | Iterator<string>,
    flushBufferedChunks: () => Promise<boolean>,
    onWriteError: (error: unknown) => void
) {
    let pendingWrite: Promise<boolean> | undefined;
    let writeFailure = false;
    let closing: Promise<void> | undefined;

    function closePieces(): Promise<void> {
        closing ??= (async () => {
            try {
                await pieces.return?.();
            } catch {
                // A read or write failure already prevents publishing this entry.
            }
        })();
        return closing;
    }

    function failWrite(rejected: boolean, error?: unknown): false {
        if (!writeFailure) {
            writeFailure = true;
            if (rejected) {
                onWriteError(error);
            }
        }
        void closePieces();
        return false;
    }

    async function waitForWrite(): Promise<boolean> {
        if (pendingWrite !== undefined) {
            const ok = await pendingWrite;
            pendingWrite = undefined;
            return ok && !writeFailure;
        }
        return !writeFailure;
    }

    async function startWrite(): Promise<boolean> {
        if (pendingWrite !== undefined && !(await waitForWrite())) {
            return false;
        }
        if (writeFailure) {
            return false;
        }
        pendingWrite = flushBufferedChunks().then(
            (ok) => (ok ? true : failWrite(false)),
            (error: unknown) => failWrite(true, error)
        );
        return true;
    }

    return { startWrite, waitForWrite, closePieces, failed: () => writeFailure };
}

export async function createChunks(
    managers: NecessaryManagers<"chunkManager" | "hashManager" | "splitter">,
    dispFilename: string,
    note: SavingEntry
) {
    const { chunkManager, splitter, log = Logger } = managers;
    let bufferedChunk = [] as EntryLeaf[];
    let bufferedSize = 0;

    let writeCount = 0;
    let newCount = 0;
    let cachedCount = 0;
    let resultCachedCount = 0;
    let duplicatedCount = 0;
    let totalWritingCount = 0;
    let createChunkCount = 0;
    const chunks: DocumentID[] = [];

    let writeChars = 0;
    const flushBufferedChunks = async () => {
        if (bufferedChunk.length === 0) {
            log(`No chunks to flush for ${dispFilename}`, LOG_LEVEL_VERBOSE);
            return true;
        }
        const writeBuf = bufferedChunk;
        bufferedSize = 0;
        bufferedChunk = [];
        const result = await chunkManager.write(
            writeBuf,
            {
                skipCache: false,
                timeout: 0,
            } as ChunkWriteOptions,
            note._id
        );
        if (result.result === false) {
            log(`Failed to write buffered chunks for ${dispFilename}`, LOG_LEVEL_NOTICE);
            return false;
        }
        totalWritingCount++;
        writeCount += result.processed.written;
        resultCachedCount += result.processed.cached;
        duplicatedCount += result.processed.duplicated;
        writeChars += writeBuf.map((e) => e.data.length).reduce((a, b) => a + b, 0);
        // chunks.push(...writeBuf.map((e) => e._id));
        log(`Flushed ${writeBuf.length} (${writeChars}) chunks for ${dispFilename}`, LOG_LEVEL_VERBOSE);
        return true;
    };
    const pieces = await splitter.splitContent(note);
    const pipeline = isOutOfBandCancellableIterator(pieces)
        ? createChunkWritePipeline(pieces, flushBufferedChunks, (error) => {
              log(`Error processing pieces for ${dispFilename}`);
              log(error, LOG_LEVEL_VERBOSE);
          })
        : undefined;

    const flushIfNeeded = async () => {
        if (bufferedSize > MAX_WRITE_SIZE) {
            const ok = pipeline ? await pipeline.startWrite() : await flushBufferedChunks();
            if (!ok) {
                log(`Failed to flush buffered chunks for ${dispFilename}`, LOG_LEVEL_NOTICE);
                return false;
            }
        }
        return true;
    };
    const addBuffer = async (id: DocumentID, data: string) => {
        const chunk = {
            _id: id,
            data: data,
            type: "leaf",
        } as const;
        bufferedChunk.push(chunk);
        chunks.push(chunk._id);
        bufferedSize += chunk.data.length;
        return await flushIfNeeded();
    };
    let totalChunkCount = 0;
    let complete = false;
    try {
        for await (const piece of pieces) {
            if (pipeline?.failed()) {
                break;
            }
            totalChunkCount++;
            if (piece.length === 0) {
                continue;
            }
            createChunkCount++;
            const chunk = await prepareChunk(managers, piece);
            if (pipeline?.failed()) {
                break;
            }
            // Preparation counters observe cache state before an overlapped write populates the cache;
            // database write and duplicate counters settle per flush.
            cachedCount += chunk.isNew ? 0 : 1;
            newCount += chunk.isNew ? 1 : 0;
            if (!(await addBuffer(chunk.id, chunk.piece))) {
                return false;
            }
        }
        if (pipeline && (!(await pipeline.startWrite()) || !(await pipeline.waitForWrite()))) {
            return false;
        }
        complete = true;
    } catch (ex) {
        log(`Error processing pieces for ${dispFilename}`);
        log(ex, LOG_LEVEL_VERBOSE);
        return false;
    } finally {
        if (pipeline) {
            if (!complete) {
                bufferedChunk = [];
                bufferedSize = 0;
                await pipeline.closePieces();
            }
            // The enclosing chunk transaction may stabilise as soon as this call settles.
            await pipeline.waitForWrite();
        }
    }
    if (!pipeline && !(await flushBufferedChunks())) {
        return false;
    }

    const dataSize = note.data.size;
    const stats = `(✨: ${newCount}, 🗃️: ${cachedCount} (${resultCachedCount}) / 🗄️: ${writeCount}, ♻:${duplicatedCount})`;
    log(
        `Chunks processed for ${dispFilename} (${dataSize}): 📚:${totalChunkCount} (${createChunkCount}) , 📥:${totalWritingCount} ${stats}`,
        LOG_LEVEL_VERBOSE
    );

    if (dataSize > 0 && totalWritingCount === 0) {
        log(
            `No data to save in ${dispFilename}!! This document may be corrupted in the local database! Please back it up immediately, and report an issue!`,
            LOG_LEVEL_NOTICE
        );
    }
    return chunks;
}

export async function putDBEntry(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager" | "hashManager" | "splitter">,
    note: SavingEntry,
    onlyChunks?: boolean,
    conflictBaseRev?: string
) {
    const revisionTarget: PutDBEntryRevisionTarget = conflictBaseRev
        ? { mode: "force-base", baseRevision: conflictBaseRev }
        : { mode: "latest" };
    return await putDBEntryInternal(host, managers, note, onlyChunks, revisionTarget);
}

/**
 * Store an entry below an exact revision only while that revision remains a live leaf.
 *
 * PouchDB's ordinary MVCC write is the authority for this check. A 409 response means that the
 * base has already been advanced, so the caller receives `false` and can retry from fresh state.
 */
export async function putDBEntryWithLiveBaseRevision(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager" | "hashManager" | "splitter">,
    note: SavingEntry,
    baseRevision: string,
    onlyChunks?: boolean
) {
    try {
        return await putDBEntryInternal(host, managers, note, onlyChunks, {
            mode: "live-base",
            baseRevision,
        });
    } catch (ex) {
        if (ex && typeof ex === "object" && "status" in ex && ex.status === 409) {
            return false;
        }
        throw ex;
    }
}

/**
 * Preserve content with unknown ancestry as a fresh parentless revision of the same document.
 * Store the body as Chunks as usual, then insert a Metadata root with a random revision ID using
 * `new_edits: false`. This retains existing branches without reusing an identical historical root.
 * Return the Metadata write result, or `false` when the entry cannot be stored.
 */
export async function putDBEntryAsIndependentRoot(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager" | "hashManager" | "splitter">,
    note: SavingEntry
) {
    return await putDBEntryInternal(host, managers, note, false, { mode: "independent-root" });
}

async function putDBEntryInternal(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager" | "hashManager" | "splitter">,
    note: SavingEntry,
    onlyChunks: boolean | undefined,
    revisionTarget: PutDBEntryRevisionTarget
) {
    const { localDatabase, readScope, chunkManager, splitter, log = Logger } = managers;

    //safety valve
    const filename = host.services.path.id2path(note._id, note);
    const dispFilename = stripAllPrefixes(filename);

    //prepare eden
    if (!note.eden) note.eden = {};

    if (!isTargetFile(host, filename)) {
        log(`File skipped:${dispFilename}`, LOG_LEVEL_VERBOSE);
        return false;
    }

    // Set datatype again for modified datatype.
    const data = note.data instanceof Blob ? note.data : createTextBlob(note.data);
    note.data = data;
    note.type = isTextBlob(data) ? "plain" : "newnote";
    note.datatype = note.type;

    await splitter.initialised;

    // TODO: Pack chunks in a single file for performance.
    const result = await chunkManager.transaction(async () => {
        const chunks = await createChunks(managers, dispFilename, note);
        if (chunks === false) {
            return false;
        }
        if (onlyChunks) {
            return {
                id: note._id,
                ok: true,
                rev: "dummy",
            };
        }

        const newDoc: PlainEntry | NewEntry = {
            children: chunks,
            _id: note._id,
            path: note.path,
            ctime: note.ctime,
            mtime: note.mtime,
            size: data.size,
            type: note.datatype,
            eden: {},
        };

        return (
            (await serialized("file:" + filename, async () => {
                if (revisionTarget.mode === "force-base" || revisionTarget.mode === "live-base") {
                    // An explicit base identifies the branch the caller edited. Do not
                    // replace it with the winner; the write below controls stale-base policy.
                    newDoc._rev = revisionTarget.baseRevision;
                } else if (revisionTarget.mode === "latest") {
                    // Legacy callers use whichever revision currently wins. A missing
                    // document starts a new tree through PouchDB's normal write path.
                    try {
                        const old = await readFromDatabase(readScope, () => localDatabase.get(newDoc._id));
                        newDoc._rev = old._rev;
                    } catch (ex) {
                        if (isErrorOfMissingDoc(ex)) {
                            // NO OP/
                        } else {
                            throw ex;
                        }
                    }
                }
                if (revisionTarget.mode === "independent-root") {
                    // new_edits:false imports an exact revision tree. A fresh random ID
                    // keeps this root distinct even when its metadata and chunk references
                    // match a historical root. PouchDB's usual deterministic MD5 would
                    // reuse that revision, which cannot preserve a new independent branch.
                    // This API accepts the supplied ID; it does not require an MD5 digest.
                    const randomBytes = compatGlobal.crypto.getRandomValues(new Uint8Array(16));
                    const rootId = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
                    newDoc._rev = `1-${rootId}`;
                    const imported = { ...newDoc, _revisions: { start: 1, ids: [rootId] } };
                    await localDatabase.bulkDocs([imported], { new_edits: false });
                    const stored = await readFromDatabase(readScope, () =>
                        localDatabase.get(newDoc._id, { rev: newDoc._rev })
                    );
                    return stored._rev === newDoc._rev ? { id: newDoc._id, ok: true, rev: newDoc._rev } : false;
                }
                // Only live-base relies on ordinary MVCC to reject an advanced base.
                // force:true deliberately preserves an edit as a child of its supplied
                // base, even after replication has added another child to that revision.
                const r =
                    revisionTarget.mode === "live-base"
                        ? await localDatabase.put<PlainEntry | NewEntry>(newDoc)
                        : await localDatabase.put<PlainEntry | NewEntry>(newDoc, { force: true });
                if (r.ok) {
                    return r;
                } else {
                    return false;
                }
            })) ?? false
        );
    });
    if (result === false) {
        log(`Failed to write document ${dispFilename}`, LOG_LEVEL_NOTICE);
        return false;
    }
    log(`Document saved: ${dispFilename} (${result.id.substring(0, 8)}-${result.rev})`, LOG_LEVEL_VERBOSE);
    return result;
}
export function isTargetFile(
    host: NecessaryServicesInterfaces<"setting", never>,
    filenameSrc: string,
    internalFileEvent = false
) {
    const settings = host.services.setting.currentSettings();
    const isInternalFile = filenameSrc.startsWith(ICHeader);
    const file = isInternalFile ? filenameSrc.substring(ICHeader.length) : filenameSrc;
    if (file.startsWith(ICXHeader)) return true;
    if (file.startsWith(PSCHeader)) return true;
    if (file.startsWith(IDPrefixes.Chunk) || file.startsWith(IDPrefixes.Obfuscated)) {
        return false;
    }
    if (!internalFileEvent && !settings.syncInternalFiles) {
        if (file.startsWith(".")) {
            return false;
        }
    }
    if (!internalFileEvent && !isInternalFile && settings.syncOnlyRegEx) {
        const syncOnly = getFileRegExp(settings, "syncOnlyRegEx");
        if (syncOnly.length > 0 && !syncOnly.some((e) => e.test(file))) return false;
    }
    if (settings.syncIgnoreRegEx) {
        const syncIgnore = getFileRegExp(settings, "syncIgnoreRegEx");
        if (syncIgnore.some((e) => e.test(file))) return false;
    }
    return true;
}
export async function prepareChunk(
    { chunkManager, hashManager }: NecessaryManagers<"chunkManager" | "hashManager">,
    piece: string
): Promise<GeneratedChunk> {
    if (hashManager.usesIndependentIdKey()) {
        const id = `${IDPrefixes.Chunk}${await hashManager.computeHash(piece)}` as DocumentID;
        const cached = chunkManager.getCachedChunk(id);
        return { isNew: !cached || cached.data !== piece, id, piece };
    }

    const cachedChunkId = chunkManager.getChunkIDFromCache(piece);
    if (cachedChunkId !== false) {
        return { isNew: false, id: cachedChunkId, piece: piece };
    }

    // Generate a new chunk ID based on the piece and the hashed passphrase.
    const chunkId = (await hashManager.computeHash(piece)) as DocumentID;
    return { isNew: true, id: `${IDPrefixes.Chunk}${chunkId}` as DocumentID, piece: piece };
}

export async function getDBEntryMetaByPath(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    opt?: PouchDB.Core.GetOptions,
    includeDeleted = false
): Promise<false | LoadedEntry> {
    const result = await readDBEntryMeta(host, managers, path, opt, includeDeleted);
    return result && result.metadata;
}

export async function getConflictEntryMetaByPath(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix,
    opt: PouchDB.Core.GetOptions
) {
    const result = await readDBEntryMeta(host, managers, path, opt, true);
    if (!result) {
        return false;
    }
    const recordedPath = tryGetFilePath(result.document);
    return { metadata: result.metadata, path: (recordedPath || undefined) as FilePathWithPrefix | undefined };
}

/**
 * Read Metadata from the requested revision or the current winner.
 * @param includeDeleted - Allow a deleted result. If the normal read hides a hard-deleted winner,
 * verify the indexed revision before returning it, retrying only when the winner changes.
 * @returns The loaded Metadata and original document, or false when no eligible stable result can be established.
 * @throws A content read error for database failures other than a missing document.
 */
async function readDBEntryMeta(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    { localDatabase, readScope, log = Logger }: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    opt?: PouchDB.Core.GetOptions,
    includeDeleted = false
): Promise<false | { metadata: LoadedEntry & PouchDB.Core.GetMeta; document: EntryDocResponse }> {
    if (!isTargetFile(host, path)) {
        return false;
    }
    const id = await host.services.path.path2id(path);
    try {
        let obj: EntryDocResponse | null = null;
        try {
            if (opt) {
                obj = await readFromDatabase(readScope, () => localDatabase.get(id, opt));
            } else {
                obj = await readFromDatabase(readScope, () => localDatabase.get(id));
            }
        } catch (ex) {
            if (!includeDeleted || opt?.rev !== undefined || !isErrorOfMissingDoc(ex)) throw ex;
            // A normal get hides a deleted winner. The keyed index still exposes
            // its current revision, which can be read explicitly. Do not use the
            // incoming deletion revision: a live winner may have replaced it.
            const maximumAttempts = 3;
            for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
                log(`Checking the deleted Metadata winner (attempt ${attempt}/${maximumAttempts}).`, LOG_LEVEL_VERBOSE);
                const result = await readFromDatabase(readScope, () => localDatabase.allDocs({ keys: [id] }));
                const row = result.rows[0];
                if (!row || !("value" in row) || !row.value.rev) return false;
                const candidate = await readFromDatabase(readScope, () =>
                    localDatabase.get(id, { ...opt, rev: row.value.rev })
                );
                // Fetching an indexed revision can race with a restoration.
                // Confirm the winner again before returning it as current.
                const current = (await readFromDatabase(readScope, () => localDatabase.allDocs({ keys: [id] })))
                    .rows[0];
                if (!current || !("value" in current) || !current.value.rev) return false;
                if (current.value.rev === candidate._rev) {
                    obj = candidate;
                    break;
                }
            }
            // Continuous changes cannot establish a current revision safely.
            if (!obj) return false;
        }
        const deleted: boolean | undefined = obj._deleted || (obj as unknown as { deleted?: boolean }).deleted;
        if (!includeDeleted && deleted) return false;
        if (obj.type && obj.type == "leaf") {
            //do nothing for leaf;
            return false;
        }

        // retrieve metadata only
        if (!obj.type || (obj.type && obj.type == "notes") || obj.type == "newnote" || obj.type == "plain") {
            const note = obj as EntryBase;
            let children: string[] = [];
            let type: "plain" | "newnote" = "plain";
            if (obj.type == "newnote" || obj.type == "plain") {
                children = obj.children;
                type = obj.type;
            }
            const doc: LoadedEntry & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta = {
                data: "",
                _id: (note as EntryDoc)._id,
                path: path,
                ctime: note.ctime,
                mtime: note.mtime,
                size: note.size,
                // _deleted: obj._deleted,
                _rev: obj._rev,
                _conflicts: obj._conflicts,
                children: children,
                datatype: type,
                deleted: deleted,
                _revisions: obj?._revisions ?? undefined,
                _revs_info: obj?._revs_info ?? undefined,
                type: type,
                eden: "eden" in obj ? obj.eden : {},
            };
            return { metadata: doc, document: obj };
        }
    } catch (ex) {
        if (isErrorOfMissingDoc(ex)) {
            return false;
        }
        throw new ContentReadError({ documentId: id, revision: opt?.rev, resources: ["local-database"], cause: ex });
    }
    return false;
}

export function isLegacyNote(meta: LoadedEntry | MetaEntry) {
    return !meta.type || (meta.type && meta.type == "notes");
}
function complementEntryMeta(note: NoteEntry) {
    const deleted = note.deleted ?? note._deleted ?? undefined;
    const doc: LoadedEntry & PouchDB.Core.IdMeta = {
        data: note.data,
        path: note.path,
        _id: note._id,
        ctime: note.ctime,
        mtime: note.mtime,
        size: note.size,
        // _deleted: obj._deleted,
        _rev: note._rev,
        _conflicts: note._conflicts,
        children: [],
        datatype: "newnote",
        deleted: deleted,
        type: "newnote",
        eden: "eden" in note ? note.eden : {},
    };
    return doc;
}

// only for legacy support. Will be removed in the future. No longer this type will be stored in the database, but we need to support it for a while until all documents are migrated.
function respondOldFashionedEntry(note: NoteEntry, dump: boolean, log: LogFunction) {
    const doc = complementEntryMeta(note);
    if (dump) {
        log(`--Old fashioned document--`);
        log(doc);
    }
    return doc;
}

export function canUseOnDemandChunking(settings: ObsidianLiveSyncSettings) {
    if (settings.remoteType !== REMOTE_COUCHDB) {
        return false;
    }
    if (settings.useOnlyLocalChunk) {
        return false;
    }
    return true;
}

function canFetchRemotely(settings: ObsidianLiveSyncSettings) {
    if (!canUseOnDemandChunking(settings)) {
        return false;
    }
    if (settings.remoteType === RemoteTypes.REMOTE_MINIO) {
        return false;
    }
    return true;
}
/**
 * Decide how to retrieve chunks based on settings and the caller's read policy.
 * `waitForReady` allows an already-observable finite delivery lifecycle to finish.
 * `localOnly` overrides both settings and waiting for provenance comparisons.
 */
export function computeChunkRetrievalMethod(
    waitForReady: boolean,
    settings: ObsidianLiveSyncSettings,
    localOnly = false
) {
    if (localOnly) {
        return { waitForDelivery: false, preventRemoteRequest: true };
    }
    const isOnDemandFetchEnabled = canFetchRemotely(settings);
    if (!waitForReady) {
        // Normally this requests an immediate local result. CouchDB on-demand
        // delivery is the exception because synchronous dispatch creates a
        // producer claim which has a meaningful completion boundary.
        if (isOnDemandFetchEnabled) {
            return {
                waitForDelivery: true,
                preventRemoteRequest: false,
            };
        }
        return {
            waitForDelivery: false,
            preventRemoteRequest: true,
        };
    }
    // Wait only for an already-observable finite replication, or for the
    // per-identifier claim created by CouchDB on-demand fetching.
    return {
        waitForDelivery: true,
        preventRemoteRequest: !isOnDemandFetchEnabled,
    };
}

async function respondEntryFromMeta(
    { localDatabase, readScope, chunkManager, log = Logger }: NecessaryManagers<"localDatabase" | "chunkManager">,
    settings: ObsidianLiveSyncSettings,
    filename: FilePathWithPrefix | FilePath,
    meta: NewEntry | PlainEntry,
    dump: boolean,
    waitForReady: boolean,
    localOnly = false
) {
    const deleted = meta.deleted ?? meta._deleted ?? undefined;
    if (dump) {
        let conflicts: EntryDocResponse;
        try {
            conflicts = await readFromDatabase(readScope, () =>
                localDatabase.get(meta._id, {
                    rev: meta._rev,
                    conflicts: true,
                    revs_info: true,
                })
            );
        } catch (error) {
            throw new ContentReadError({
                documentId: meta._id,
                revision: meta._rev,
                resources: ["local-database"],
                cause: error,
            });
        }
        log("-- Conflicts --");
        log(conflicts._conflicts ?? "No conflicts");
        log("-- Revs info -- ");
        log(conflicts._revs_info);
    }
    // search children
    try {
        if (dump) {
            log(`--Bare document--`);
            log(meta);
        }

        // Reading `Eden` for legacy support.
        // It will be removed in the future.
        let edenChunks: Record<string, EntryLeaf> = {};
        if (meta.eden && Object.keys(meta.eden).length > 0) {
            const chunks = Object.entries(meta.eden).map(([id, data]) => ({
                _id: id as DocumentID,
                data: data.data,
                type: "leaf",
            })) as EntryLeaf[];
            edenChunks = Object.fromEntries(chunks.map((e) => [e._id, e]));
        }

        const { waitForDelivery, preventRemoteRequest } = computeChunkRetrievalMethod(
            waitForReady,
            settings,
            localOnly
        );

        const childrenKeys = [...meta.children] as DocumentID[];
        const chunks = await chunkManager.read(
            childrenKeys,
            {
                skipCache: false,
                waitForDelivery,
                preventRemoteRequest: preventRemoteRequest,
            },
            edenChunks
        );

        const unavailableCount = chunks.filter((entry) => entry === false).length;
        if (unavailableCount > 0) {
            throw new ContentReadError({
                documentId: meta._id,
                revision: meta._rev,
                resources: [],
                cause: new Error("Required Chunks are unavailable"),
            });
        }

        const doc: LoadedEntry & PouchDB.Core.IdMeta = {
            data: (chunks as EntryLeaf[]).map((e) => e.data),
            path: meta.path,
            _id: meta._id,
            ctime: meta.ctime,
            mtime: meta.mtime,
            size: meta.size,
            _rev: meta._rev,
            children: meta.children,
            datatype: meta.type,
            _conflicts: meta._conflicts,
            eden: meta.eden,
            deleted: deleted,
            type: meta.type,
        };
        if (dump) {
            log(`--Loaded Document--`);
            log(doc);
        }
        return doc;
    } catch (error) {
        if (error instanceof ContentReadError) {
            if (error.failure.documentId === meta._id && error.failure.revision === meta._rev) {
                throw error;
            }
            throw new ContentReadError({
                documentId: meta._id,
                revision: meta._rev,
                resources: error.failure.resources,
                cause: error,
            });
        }
        throw new ContentReadError({ documentId: meta._id, revision: meta._rev, resources: [], cause: error });
    }
}

export async function getDBEntryFromMeta(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager">,
    meta: LoadedEntry | MetaEntry,
    dump = false,
    waitForReady = true,
    localOnly = false
) {
    const log = managers.log ?? Logger;
    const filename = host.services.path.id2path(meta._id, meta);
    if (!isTargetFile(host, filename)) {
        return false;
    }
    const settings = host.services.setting.currentSettings();

    if (isLegacyNote(meta)) {
        // simple note
        const note = meta as NoteEntry;
        return respondOldFashionedEntry(note, dump, log);
    }
    if (meta.type == "newnote" || meta.type == "plain") {
        // newnote or plain
        return await respondEntryFromMeta(managers, settings, filename, meta, dump, waitForReady, localOnly);
    }
    return false;
}
export async function getDBEntryByPath(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase" | "chunkManager">,
    path: FilePathWithPrefix | FilePath,
    opt?: PouchDB.Core.GetOptions,
    dump = false,
    waitForReady = true,
    includeDeleted = false,
    localOnly = false
) {
    const meta = await getDBEntryMetaByPath(host, managers, path, opt, includeDeleted);
    if (meta) {
        return await getDBEntryFromMeta(host, managers, meta, dump, waitForReady, localOnly);
    } else {
        return false;
    }
}
export async function deleteDBEntryByPath(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    opt?: PouchDB.Core.GetOptions
): Promise<boolean> {
    return await deleteEntry(host, managers, path, { options: opt });
}

/** A replicated update can reach the database after the file handler has checked the recorded revision. */
export async function deleteDBEntryByPathIfCurrent(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    recordedRevision: string
): Promise<boolean> {
    return await deleteEntry(host, managers, path, { recordedRevision });
}

/**
 * Decide whether to discard a specific branch. The legacy API treats an absent
 * `rev` or an empty string as ordinary deletion, but counts an explicit `undefined` as supplied.
 */
function isRevisionDeletion(options?: PouchDB.Core.GetOptions): boolean {
    return !!options && "rev" in options && options.rev !== "";
}

async function deleteEntry(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    target: { options?: PouchDB.Core.GetOptions } | { recordedRevision: string }
): Promise<boolean> {
    const { localDatabase, readScope } = managers;
    const log = managers.log ?? Logger;
    if (!isTargetFile(host, path)) {
        return false;
    }
    const id = await host.services.path.path2id(path);
    try {
        return (
            (await serialized("file:" + path, async () => {
                const settings = host.services.setting.currentSettings();
                const guarded = "recordedRevision" in target;
                const options = guarded ? { conflicts: true } : target.options;
                const obj = await readFromDatabase(readScope, () =>
                    options ? localDatabase.get(id, options) : localDatabase.get(id)
                );
                if (
                    guarded &&
                    (obj._rev !== target.recordedRevision || hasReportedConflicts(obj) || isDeletedEntry(obj))
                ) {
                    return false;
                }
                const revDeletion = isRevisionDeletion(options);
                // A concurrent update after the read must fail the guarded write so the handler can re-evaluate it.
                const force = !guarded && !revDeletion;

                if (obj.type && obj.type == "leaf") {
                    //do nothing for leaf;
                    return false;
                }
                //Check it out and fix docs to regular case
                if (!obj.type || (obj.type && obj.type == "notes")) {
                    obj._deleted = true;
                    const r = await localDatabase.put(obj, { force });
                    log(`Entry removed: ${path} (${obj._id.substring(0, 8)}-${r.rev}) `);
                    return true;

                    // simple note
                }
                if (obj.type == "newnote" || obj.type == "plain") {
                    if (revDeletion) {
                        obj._deleted = true;
                    } else {
                        obj.deleted = true;
                        obj.mtime = Date.now();
                        if (settings.deleteMetadataOfDeletedFiles) {
                            obj._deleted = true;
                        }
                    }
                    const r = await localDatabase.put(obj, { force });

                    log(
                        `Entry removed: [${revDeletion ? "REV" : "DEL"}] ${path} (${obj._id.substring(0, 8)}-${r.rev})`
                    );
                    return true;
                } else {
                    return false;
                }
            })) ?? false
        );
    } catch (ex) {
        if (isErrorOfMissingDoc(ex)) {
            return false;
        }
        throw ex;
    }
}

export async function storeDeletionByPathAtRevision(
    host: NecessaryServicesInterfaces<"path" | "setting", never>,
    managers: NecessaryManagers<"localDatabase">,
    path: FilePathWithPrefix | FilePath,
    baseRevision: string
): Promise<PouchDB.Core.Response | false> {
    const { localDatabase, readScope } = managers;
    const log = managers.log ?? Logger;
    if (!isTargetFile(host, path)) {
        return false;
    }
    const id = await host.services.path.path2id(path);
    try {
        return (
            (await serialized("file:" + path, async () => {
                const obj = (await readFromDatabase(readScope, () =>
                    localDatabase.get<EntryDocResponse>(id, {
                        rev: baseRevision,
                    })
                )) as EntryDocResponse & EntryBase;
                if (obj.type === "leaf") {
                    return false;
                }
                delete obj._deleted;
                obj.deleted = true;
                obj.mtime = Date.now();
                const result = await localDatabase.put(obj, { force: true });
                log(`Entry soft-deleted from revision: ${path} (${obj._id.substring(0, 8)}-${result.rev})`);
                return result;
            })) ?? false
        );
    } catch (ex) {
        if (isErrorOfMissingDoc(ex)) {
            return false;
        }
        throw ex;
    }
}
