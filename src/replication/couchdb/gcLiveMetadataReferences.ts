import type PouchDB from "pouchdb-core";
import {
    EntryTypes,
    VERSIONING_DOCID,
    type DocumentID,
    type EntryDoc,
} from "@lib/common/types.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import { parseRevisionIdentifier } from "@lib/pouchdb/revisionIdentity.ts";
import { DEVICE_AGREEMENT_CONTROL_ID } from "./deviceAgreementAuthority.ts";
import { isGcChunkId, type GcDeletion } from "./gcGeneration.ts";
import { readCurrentGcChunks } from "./gcChunkRepair.ts";

type GcMetadataDatabase = Pick<PouchDB.Database<EntryDoc>, "allDocs" | "bulkDocs" | "bulkGet">;
type Revision = { id: string; rev: string };
type MetadataRange = { startkey: string; endkey: string };

const PAGE_SIZE = 100;
const MAX_DOCUMENT_ID = "\u{10ffff}";
const NON_CHUNK_RECORD_TYPES = new Set<unknown>([
    EntryTypes.CHUNK,
    EntryTypes.CHUNK_PACK,
    EntryTypes.VERSION_INFO,
    EntryTypes.SYNC_INFO,
    EntryTypes.SYNC_PARAMETERS,
    EntryTypes.MILESTONE_INFO,
    EntryTypes.NODE_INFO,
]);
const TOMBSTONE_FIELDS = new Set([
    "_id",
    "_rev",
    "_deleted",
    "_revisions",
    "_revs_info",
    "_conflicts",
    "_deleted_conflicts",
]);
const LIVE_METADATA_RANGES: readonly MetadataRange[] = [
    { startkey: "", endkey: "_" },
    { startkey: `_${MAX_DOCUMENT_ID}`, endkey: "h:" },
    { startkey: `h:${MAX_DOCUMENT_ID}`, endkey: MAX_DOCUMENT_ID },
];

function mayContainMetadata(id: string): boolean {
    return (
        !id.startsWith("_design/") &&
        !id.startsWith("_local/") &&
        !isChunk(id) &&
        id !== DEVICE_AGREEMENT_CONTROL_ID &&
        id !== VERSIONING_DOCID
    );
}

function revisionKey({ id, rev }: Revision): string {
    return JSON.stringify([id, rev]);
}

function readReferences(doc: EntryDoc): { chunkIds: string[]; complete: boolean } {
    const fields = doc as unknown as Record<string, unknown>;
    if ("children" in fields) {
        const chunkIds = Array.isArray(fields.children) ? fields.children.filter(isGcChunkId) : [];
        return { chunkIds, complete: Array.isArray(fields.children) && fields.children.length === chunkIds.length };
    }
    const tombstone = doc._deleted === true && Object.keys(doc).every((key) => TOMBSTONE_FIELDS.has(key));
    const inlineLegacy =
        (fields.type === undefined || fields.type === EntryTypes.NOTE_LEGACY) &&
        (typeof fields.data === "string" ||
            (Array.isArray(fields.data) && fields.data.every((part) => typeof part === "string")));
    return {
        chunkIds: [],
        complete: tombstone || inlineLegacy || NON_CHUNK_RECORD_TYPES.has(fields.type),
    };
}

function addReferences(doc: EntryDoc, candidates: ReadonlySet<string>, found: Set<string>): boolean {
    const references = readReferences(doc);
    for (const id of references.chunkIds) {
        if (candidates.has(id)) {
            found.add(id);
        }
    }
    return references.complete;
}

async function readConflictLeaves(
    remote: GcMetadataDatabase,
    revisions: readonly Revision[],
    candidates: ReadonlySet<string>,
    found: Set<string>,
    checkActive: () => void
): Promise<boolean> {
    for (let offset = 0; offset < revisions.length; offset += PAGE_SIZE) {
        const batch = revisions.slice(offset, offset + PAGE_SIZE);
        checkActive();
        const { results } = await remote.bulkGet({ docs: batch });
        checkActive();
        const pending = new Set(batch.map(revisionKey));
        for (const result of results) {
            if (!Array.isArray(result.docs)) {
                return false;
            }
            for (const row of result.docs) {
                if (!("ok" in row)) {
                    return false;
                }
                const doc = row.ok;
                const revision = { id: doc._id, rev: doc._rev ?? "" };
                if (
                    result.id !== doc._id ||
                    !parseRevisionIdentifier(revision.rev) ||
                    !pending.delete(revisionKey(revision)) ||
                    !addReferences(doc, candidates, found)
                ) {
                    return false;
                }
            }
        }
        if (pending.size > 0) {
            return false;
        }
    }
    return true;
}

async function readLiveMetadataReferences(
    remote: GcMetadataDatabase,
    candidates: ReadonlySet<string>,
    checkActive: () => void
): Promise<ReadonlySet<string> | undefined> {
    const found = new Set<string>();
    if (candidates.size === 0) {
        return found;
    }
    try {
        for (const range of LIVE_METADATA_RANGES) {
            let cursor: string | undefined;
            for (;;) {
                const conflicts: Revision[] = [];
                checkActive();
                const page = await remote.allDocs({
                    startkey: cursor ?? range.startkey,
                    endkey: range.endkey,
                    ...(cursor === undefined ? {} : { skip: 1 }),
                    limit: PAGE_SIZE,
                    include_docs: true,
                    conflicts: true,
                });
                checkActive();
                if (page.rows.length > PAGE_SIZE) {
                    return undefined;
                }
                if (page.rows.length === 0) {
                    break;
                }
                let lastId = cursor;
                for (const row of page.rows) {
                    if (
                        "error" in row ||
                        typeof row.id !== "string" ||
                        row.key !== row.id ||
                        (lastId !== undefined && row.id <= lastId)
                    ) {
                        return undefined;
                    }
                    lastId = row.id;
                    if (!mayContainMetadata(row.id)) {
                        continue;
                    }
                    const doc = row.doc as EntryDoc | undefined;
                    const winnerRev = doc?._rev;
                    if (
                        !doc ||
                        doc._id !== row.id ||
                        !parseRevisionIdentifier(winnerRev) ||
                        row.value?.rev !== winnerRev ||
                        !addReferences(doc, candidates, found)
                    ) {
                        return undefined;
                    }
                    const rawConflicts: unknown = doc._conflicts;
                    if (rawConflicts !== undefined) {
                        if (
                            !Array.isArray(rawConflicts) ||
                            !rawConflicts.every((rev: unknown) => typeof rev === "string" && !!parseRevisionIdentifier(rev))
                        ) {
                            return undefined;
                        }
                        const uniqueConflicts = new Set(rawConflicts as string[]);
                        if (
                            uniqueConflicts.size !== rawConflicts.length ||
                            uniqueConflicts.has(winnerRev)
                        ) {
                            return undefined;
                        }
                        for (const rev of uniqueConflicts) {
                            conflicts.push({ id: row.id, rev });
                        }
                    }
                }
                if (!(await readConflictLeaves(remote, conflicts, candidates, found, checkActive))) {
                    return undefined;
                }
                if (page.rows.length < PAGE_SIZE) {
                    break;
                }
                if (lastId === undefined || lastId === cursor) {
                    return undefined;
                }
                cursor = lastId;
            }
        }
        return found;
    } catch {
        checkActive();
        return undefined;
    }
}

async function verifyLiveAndFindMissing(
    remote: GcMetadataDatabase,
    deletions: readonly GcDeletion[],
    references: ReadonlySet<string>,
    verifyChunk: (id: DocumentID, data: string) => Promise<boolean>,
    checkActive: () => void
): Promise<ReadonlySet<string> | undefined> {
    const deletionRevisions = new Map(deletions.map(({ id, rev }) => [id, rev]));
    const orderedReferences = [...references];
    const missing = new Set<string>();
    for (let offset = 0; offset < orderedReferences.length; offset += PAGE_SIZE) {
        const batch: GcDeletion[] = [];
        for (const id of orderedReferences.slice(offset, offset + PAGE_SIZE)) {
            const rev = deletionRevisions.get(id);
            if (rev === undefined) {
                return undefined;
            }
            batch.push({ id, rev });
        }
        const current = await readCurrentGcChunks(remote, batch, { verifyChunk, checkActive });
        for (const { id } of batch) {
            const state = current.get(id as DocumentID);
            if (state === undefined) {
                return undefined;
            }
            if (state.kind === "deleted") {
                missing.add(id);
            }
        }
    }
    return missing;
}

/** Verify candidate references from current remote live Metadata leaves before releasing a retired result. */
export async function settleRetiredGcMetadataReferences(
    remote: GcMetadataDatabase,
    deletions: readonly GcDeletion[],
    verifyChunk: (id: DocumentID, data: string) => Promise<boolean>,
    restore: (deletion: GcDeletion) => Promise<void>,
    checkActive: () => void
): Promise<boolean> {
    const candidates = new Set(deletions.map(({ id }) => id));
    if (deletions.length === 0) {
        return true;
    }
    if (candidates.size !== deletions.length) {
        return false;
    }
    const references = await readLiveMetadataReferences(remote, candidates, checkActive);
    if (!references) {
        return false;
    }
    let missing: ReadonlySet<string> | undefined;
    try {
        missing = await verifyLiveAndFindMissing(remote, deletions, references, verifyChunk, checkActive);
    } catch {
        checkActive();
        return false;
    }
    if (!missing) {
        return false;
    }
    const deletionById = new Map(deletions.map((deletion) => [deletion.id, deletion]));
    for (const id of missing) {
        const deletion = deletionById.get(id);
        if (!deletion) {
            return false;
        }
        checkActive();
        try {
            await restore(deletion);
        } catch {
            checkActive();
            return false;
        }
    }
    return true;
}
