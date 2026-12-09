import { isNonNegativeSafeInteger } from "@lib/common/utils.number.ts";
import { withExclusivePhysicalDatabaseWrite } from "@lib/pouchdb/physicalDatabaseLock.ts";
import { isGCConfirmedSequence, readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { readCouchDBGCRemoteId } from "./remoteAcceptance.ts";
import { COUCHDB_GC_CONTROL_ID, readCouchDBGCControl } from "./controlDocument.ts";

type Sequence = string | number;
type PushResult = {
    ok: boolean;
    status: string;
    doc_write_failures: number;
    errors: unknown[];
    last_seq: Sequence;
};
type Transfer = PushResult | { push?: PushResult; pull?: PushResult };

type PushEmitter = {
    on(event: string, listener: (value?: unknown) => void): void;
    removeListener(event: string, listener: (value?: unknown) => void): void;
};

/** Snapshot which must still match before making a Push checkpoint durable. */
interface GCConfirmedPushAdmission {
    local: PouchDB.Database;
    remote: PouchDB.Database;
    remoteId: string;
    databaseId: string;
    controlRev: string | undefined;
}

const PUSH_VERIFICATION_BATCH_SIZE = 200;

/** Use the native Push emitter when a live Sync exposes it. */
function hasPushEmitter(sync: object): sync is { push: PushEmitter } {
    if (!("push" in sync) || typeof sync.push !== "object" || sync.push === null) {
        return false;
    }
    const { push } = sync;
    if (!("on" in push) || typeof push.on !== "function") return false;
    if (!("removeListener" in push) || typeof push.removeListener !== "function") return false;
    return true;
}

/** A transfer response is complete only when each write was acknowledged. */
function isCompletedResult(result: PushResult): boolean {
    if (result.ok !== true || result.status !== "complete") return false;
    if (result.doc_write_failures !== 0 || result.errors.length !== 0) return false;
    return true;
}

/**
 * Require every route in this transfer to finish before advancing its checkpoint.
 * @param transfer - PouchDB's completion response.
 * @param mode - Whether the operation transfers in one or both directions.
 * @returns Whether every required route succeeded.
 */
export function isSuccessfulGCTransfer(transfer: Transfer | undefined, mode: "sync" | "pushOnly" | "pullOnly"): boolean {
    if (!transfer || typeof transfer !== "object") {
        return false;
    }
    if (mode !== "sync") {
        if (!("ok" in transfer)) return false;
        return isCompletedResult(transfer);
    }
    if (!("push" in transfer) || !transfer.push || !transfer.pull) return false;
    if (!isCompletedResult(transfer.push)) return false;
    return isCompletedResult(transfer.pull);
}

/** Only compare native numeric cursors when both values can be represented exactly. */
function numericSequence(seq: Sequence): number | undefined {
    if (!/^\d+$/.test(String(seq))) {
        return undefined;
    }
    const value = Number(seq);
    if (!isNonNegativeSafeInteger(value)) {
        return undefined;
    }
    return value;
}

type PushChange = PouchDB.Core.ChangesResponseChange<object>;
type PushVerificationCursor = { since: Sequence; verified: Sequence };
type PushBoundary = { previous: Sequence; seq: Sequence; end: number | undefined };

/** Select changes up to the Push boundary and build the revision lookup for that page. */
function prepareVerificationPage(changes: readonly PushChange[], seq: Sequence, end: number | undefined) {
    const revisions: PouchDB.Core.RevisionDiffOptions = Object.create(null);
    const selected: PushChange[] = [];
    for (const change of changes) {
        if (end !== undefined) {
            const n = numericSequence(change.seq);
            if (n === undefined) {
                return undefined;
            }
            if (n > end) {
                // A later edit can supersede a denied row in the feed. The all_docs scan from
                // the confirmed sequence still sees every leaf of that document at its new sequence.
                return { revisions, selected, reached: true };
            }
        }
        if (change.id !== COUCHDB_GC_CONTROL_ID && !change.id.startsWith("_local/")) {
            revisions[change.id] = change.changes.map(({ rev }) => rev);
        }
        selected.push(change);
        if (String(change.seq) === String(seq)) {
            return { revisions, selected, reached: true };
        }
    }
    return { revisions, selected, reached: false };
}

/** Stop advancing at the first document with a missing revision, in feed order. */
function verifyPagePrefix(page: readonly PushChange[], diff: PouchDB.Core.RevisionDiffResponse, previous: Sequence) {
    let verified = previous;
    for (const change of page) {
        if (Object.prototype.hasOwnProperty.call(diff, change.id) && diff[change.id].missing.length) {
            return { verified, missing: true };
        }
        verified = change.seq;
    }
    return { verified, missing: false };
}

/** The feed can coalesce an earlier change into a revision newer than the boundary. */
function feedReachedBoundary(lastSequence: Sequence, seq: Sequence, end: number | undefined): boolean {
    const last = numericSequence(lastSequence);
    return String(lastSequence) === String(seq) || (end !== undefined && last !== undefined && last >= end);
}

/** Confirm the prefix, stop without advancing, or resume from the next page. */
async function verifyPushPage(
    remote: PouchDB.Database,
    changes: PouchDB.Core.ChangesResponse<object>,
    cursor: PushVerificationCursor,
    { previous, seq, end }: PushBoundary
): Promise<{ confirmed: Sequence } | PushVerificationCursor> {
    const page = prepareVerificationPage(changes.results, seq, end);
    if (!page) {
        // The feed cannot be compared with the numeric Push boundary.
        return { confirmed: previous };
    }
    const diff = Object.keys(page.revisions).length ? await remote.revsDiff(page.revisions) : {};
    const prefix = verifyPagePrefix(page.selected, diff, cursor.verified);
    if (prefix.missing) {
        // A missing revision limits confirmation to the verified prefix.
        return { confirmed: end === undefined && !page.reached ? previous : prefix.verified };
    }
    if (page.reached) {
        // Every required revision through the Push boundary was verified.
        return { confirmed: seq };
    }
    if (changes.results.length < PUSH_VERIFICATION_BATCH_SIZE) {
        // The final page must still prove that the feed reached the Push boundary.
        return { confirmed: feedReachedBoundary(changes.last_seq, seq, end) ? seq : previous };
    }
    if (String(changes.last_seq) === String(cursor.since)) {
        // A full page with an unchanged cursor cannot make progress.
        return { confirmed: previous };
    }
    return { since: changes.last_seq, verified: prefix.verified };
}

/** Verify the contiguous Push prefix against CouchDB before forgetting any retained local leaves. */
async function verifiedPrefix(local: PouchDB.Database, remote: PouchDB.Database, previous: Sequence, seq: Sequence) {
    const boundary = { previous, seq, end: numericSequence(seq) };
    let cursor: PushVerificationCursor | { confirmed: Sequence } = { since: previous, verified: previous };
    while (!("confirmed" in cursor)) {
        const changes = await local.changes({ since: cursor.since, style: "all_docs", limit: PUSH_VERIFICATION_BATCH_SIZE });
        cursor = await verifyPushPage(remote, changes, cursor, boundary);
    }
    return cursor.confirmed;
}

/** Advance a checkpoint if both databases and the collection control still match this transfer. */
export async function confirmGCSequence(
    { local, remote, remoteId, databaseId, controlRev }: GCConfirmedPushAdmission,
    seq: Sequence
): Promise<void> {
    await withExclusivePhysicalDatabaseWrite(local, async () => {
        const current = await readLocalGCPosition(local);
        if (current?.remoteId !== remoteId || current.databaseId !== databaseId) {
            // The admitted checkpoint belongs to a different database or remote.
            return;
        }
        const last = current.lastConfirmedPushSeq ?? 0;
        const from = numericSequence(last);
        const to = numericSequence(seq);
        if (String(last) === String(seq) || (from !== undefined && to !== undefined && to <= from)) {
            // This completion cannot advance the stored sequence.
            return;
        }
        if ((await readCouchDBGCControl(remote))?._rev !== controlRev) {
            // The transfer no longer belongs to the admitted control revision.
            return;
        }
        const verified = await verifiedPrefix(local, remote, last, seq);
        if (String(verified) === String(last)) {
            // No additional revisions were confirmed.
            return;
        }
        if ((await readCouchDBGCRemoteId(remote)) !== remoteId) {
            // The remote identity changed while verifying the Push.
            return;
        }
        if ((await readCouchDBGCControl(remote))?._rev !== controlRev) {
            // The control changed while verifying the Push.
            return;
        }
        await local.put({ ...current, lastConfirmedPushSeq: verified });
    });
}

/**
 * Confirm Push against the control revision observed at admission. A different revision can
 * indicate a collection took place after admission, so this Push cannot prove a safe position.
 */
export async function prepareGCConfirmedPush(
    local: PouchDB.Database,
    remote: PouchDB.Database,
    remoteId: string | undefined,
    controlRev: string | undefined,
    mode: "sync" | "pushOnly" | "pullOnly",
    onError: (error: unknown) => void
) {
    if (!remoteId || mode === "pullOnly") {
        // Only an identified Push can advance the checkpoint.
        return undefined;
    }
    try {
        const position = await readLocalGCPosition(local);
        if (position?.remoteId !== remoteId || position.databaseId !== (await physicalDatabaseId(local))) {
            // Confirmation requires a checkpoint bound to this physical database and remote.
            return undefined;
        }
        const admission = { local, remote, remoteId, databaseId: position.databaseId, controlRev };
        async function checkpoint(seq: unknown) {
            if (!isGCConfirmedSequence(seq)) {
                // A missing or invalid sequence cannot prove a confirmed prefix.
                return;
            }
            try {
                await confirmGCSequence(admission, seq);
            } catch (error) {
                onError(error);
            }
        }
        async function complete(transfer: PromiseLike<Transfer>) {
            try {
                const result = await transfer;
                if (!isSuccessfulGCTransfer(result, mode)) {
                    // An incomplete transfer cannot advance a durable checkpoint.
                    return;
                }
                await checkpoint("ok" in result ? result.last_seq : result.push?.last_seq);
            } catch (error) {
                onError(error);
            }
        }
        return { checkpoint, complete };
    } catch (error) {
        onError(error);
        // A failed admission leaves ordinary replication without a confirmation observer.
        return undefined;
    }
}

/**
 * Only LiveSync mode uses a continuous Push (`live: true`), which does not return a
 * completion result for each idle period. Observe its Push child to remember durable
 * checkpoints and confirm them on an error-free pause. A denied document
 * or request error disqualifies the route. The confirmation still checks the revisions with
 * revsDiff before advancing the local sequence.
 */
export function observeGCConfirmedPush(sync: object, confirm: (seq: unknown) => Promise<void>) {
    if (!hasPushEmitter(sync)) {
        // Without a Push child there is no continuous checkpoint to observe.
        return undefined;
    }
    const { push } = sync;
    let seq: unknown;
    let failed = false;
    let pending = Promise.resolve();
    const checkpoint = (event?: unknown) => {
        if (event && typeof event === "object" && "checkpoint" in event) {
            seq = event.checkpoint;
        }
    };
    const fail = () => {
        failed = true;
    };
    const pause = (error?: unknown) => {
        if (error) {
            fail();
        }
        if (failed || seq === undefined) {
            // A failed route or an idle period without a checkpoint proves no progress.
            return;
        }
        const captured = seq;
        seq = undefined;
        pending = pending.then(() => confirm(captured));
    };
    push.on("checkpoint", checkpoint);
    push.on("denied", fail);
    push.on("requestError", fail);
    push.on("paused", pause);
    return async () => {
        push.removeListener("checkpoint", checkpoint);
        push.removeListener("denied", fail);
        push.removeListener("requestError", fail);
        push.removeListener("paused", pause);
        await pending;
    };
}
