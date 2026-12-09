import { isTombstoneRevision } from "@lib/common/utils.doc.ts";
import { isChunk } from "@lib/common/typeUtils.ts";
import type { EntryDoc } from "@lib/common/types.ts";
import { GCCatchUpRequiredError, GCStateError, GC_CATCH_UP_REQUIRED_MESSAGE } from "@lib/replication/GC/errors.ts";

/** Set the generation ceiling for a Pull and report its rejection to the transfer owner. */
export type SetChunkDeletionGeneration = (
    allowedGeneration: number | undefined,
    onReject?: (error: GCCatchUpRequiredError) => void
) => void;

type ChunkDeletionGateDocument = { _id: string; _deleted?: boolean; gcGeneration?: number };
type TransformableDatabase = PouchDB.Database & {
    transform(filter: { outgoing: (doc: ChunkDeletionGateDocument) => ChunkDeletionGateDocument }): void;
};
type RequestErrorEmitter = { emit(event: "requestError", error: Error): void };
const IGNORE_REJECTION: NonNullable<Parameters<SetChunkDeletionGeneration>[1]> = () => {};

/** Check whether PouchDB exposes its pre-write receive transform. */
function canInstallGate(db: PouchDB.Database): db is TransformableDatabase {
    return "transform" in db && typeof db.transform === "function";
}

/** Find the request-error channel that can abort a transfer before a retry. */
function hasErrorEmitter(source: unknown): source is RequestErrorEmitter {
    return typeof source === "object" && source !== null && "emit" in source && typeof source.emit === "function";
}

/** Only deleted Chunk revisions carrying a GC generation belong to Coordinated GC. */
function isGCChunkTombstone(doc: ChunkDeletionGateDocument): doc is ChunkDeletionGateDocument & { gcGeneration: number } {
    return isTombstoneRevision(doc) && isChunk(doc._id) && typeof doc.gcGeneration === "number";
}

function exceedsAllowedGeneration(doc: ChunkDeletionGateDocument, allowedGeneration: number | undefined): boolean {
    return allowedGeneration !== undefined && isGCChunkTombstone(doc) && doc.gcGeneration > allowedGeneration;
}

/** Attach the gate where PouchDB receives documents before bulkDocs. */
export function installChunkDeletionGate(database: PouchDB.Database): SetChunkDeletionGeneration {
    if (!canInstallGate(database)) {
        throw new GCStateError("PouchDB cannot restrict Chunk deletions during Coordinated GC.");
    }
    let allowedGeneration: number | undefined;
    let rejectTransfer = IGNORE_REJECTION;
    database.transform({
        outgoing(doc: ChunkDeletionGateDocument) {
            if (exceedsAllowedGeneration(doc, allowedGeneration)) {
                const error = new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE);
                // The bulkGet shim can turn a thrown error into a per-document failure.
                rejectTransfer(error);
                throw error;
            }
            return doc;
        },
    });
    return (generation, onReject) => {
        allowedGeneration = generation;
        rejectTransfer = onReject ?? IGNORE_REJECTION;
    };
}

/** Enforce the admitted generation on the exact Pull which owns the database. */
export function enforceChunkDeletionGeneration(
    setGeneration: SetChunkDeletionGeneration,
    transfer: PouchDB.Replication.Sync<EntryDoc> | PouchDB.Replication.Replication<EntryDoc>,
    allowedGeneration: number | undefined
): void {
    const source = "pull" in transfer ? transfer.pull : transfer;
    const reject = hasErrorEmitter(source) ? (error: Error) => source.emit("requestError", error) : IGNORE_REJECTION;
    setGeneration(allowedGeneration, reject);
}
