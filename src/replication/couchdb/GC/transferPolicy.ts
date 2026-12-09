import type { EntryDoc } from "@lib/common/types.ts";
import { isTombstoneRevision } from "@lib/common/utils.doc.ts";
import type { LiveSyncLocalDB } from "@lib/pouchdb/LiveSyncLocalDB.ts";
import {
    GCCatchUpRequiredError,
    GC_CATCH_UP_REQUIRED_MESSAGE,
    GCLockConflictError,
} from "@lib/replication/GC/errors.ts";
import { readLocalGCPosition } from "@lib/replication/GC/localGenerationState.ts";
import type {
    CouchDBConnectionPolicy,
    CouchDBReceivedBatchObserver,
    CouchDBTransfer,
    CouchDBTransferPreparation,
    CouchDBTransferSession,
    CouchDBTransferStopDecision,
} from "@lib/replication/couchdb/transferParticipant.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { clearStaleGCReservation, readGCTransferPosition } from "./catchUp.ts";
import {
    enforceChunkDeletionGeneration,
    installChunkDeletionGate,
    type SetChunkDeletionGeneration,
} from "./chunkDeletionGate.ts";
import { isSuccessfulGCTransfer, observeGCConfirmedPush, prepareGCConfirmedPush } from "./confirmedPush.ts";
import { isGCControlDocument } from "./controlDocument.ts";
import { publishCouchDBGCPins } from "./pins.ts";
import { couchDBPushOptions, type CouchDBGCSettings, type GCCompatibleCouchDBConnection } from "./remoteAcceptance.ts";

type ConfirmedPush = NonNullable<Awaited<ReturnType<typeof prepareGCConfirmedPush>>>;
export type CollectionActivity = (database: PouchDB.Database) => boolean;

const NOOP_ASYNC = async (): Promise<void> => {};
const NOOP_CHUNK_DELETION_GENERATION: SetChunkDeletionGeneration = () => {};
const NOOP_CONFIRMED_PUSH: ConfirmedPush = { checkpoint: NOOP_ASYNC, complete: NOOP_ASYNC };

/** Collection and transfers cannot operate on the same local database at once. */
export function assertCollectionInactive(database: PouchDB.Database, isCollectionActive: CollectionActivity): void {
    if (isCollectionActive(database)) {
        throw new GCLockConflictError("This local database is running a Coordinated GC collection.");
    }
}

function decideTransferStopFromControlDocument(
    doc: EntryDoc,
    allowedGeneration: number
): CouchDBTransferStopDecision | undefined {
    if (!isGCControlDocument(doc) || isTombstoneRevision(doc) || !("state" in doc)) {
        return undefined;
    }
    if (doc.state === "preparing" || doc.state === "deleting") {
        return { kind: "stop" };
    }
    if (
        doc.state === "open" &&
        "completedGeneration" in doc &&
        typeof doc.completedGeneration === "number" &&
        doc.completedGeneration > allowedGeneration
    ) {
        return {
            kind: "reject",
            error: new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE),
        };
    }
}

export function createGCControlBatchObserver(allowedGeneration: number): CouchDBReceivedBatchObserver {
    return {
        async observeReceivedBatch(docs: readonly EntryDoc[]): Promise<CouchDBTransferStopDecision | undefined> {
            for (const doc of docs) {
                const decision = decideTransferStopFromControlDocument(doc, allowedGeneration);
                if (decision) {
                    return decision;
                }
            }
        },
    };
}

/** Clear a stale reservation only after capturing the admitted database under its write lock. */
async function readGCTransferAdmission(
    owner: LiveSyncLocalDB,
    remote: PouchDB.Database,
    remoteId: string,
    settings: CouchDBGCSettings,
    log: LogFunction,
    isCollectionActive: CollectionActivity
) {
    const local = owner.localDatabase;
    const state = await readGCTransferPosition(local, remote, remoteId, settings);
    if (!state?.position.activeRun) {
        return state;
    }
    return await owner.withExclusiveDatabaseWrite(async (database) => {
        if (database !== local || isCollectionActive(local)) {
            throw new GCLockConflictError("This local database is running a Coordinated GC collection.");
        }
        const current = await readGCTransferPosition(local, remote, remoteId, settings);
        if (!current) {
            return undefined;
        }
        return await clearStaleGCReservation(local, current, log);
    });
}

/** Own the generation guard and Push observer for a single transfer. */
class CouchDBGCTransferSession implements CouchDBTransferSession {
    private stopObserving = NOOP_ASYNC;
    private readonly receivedBatchObserver: CouchDBReceivedBatchObserver;

    constructor(
        private readonly context: CouchDBTransferPreparation,
        private readonly local: PouchDB.Database<EntryDoc>,
        private readonly remote: PouchDB.Database,
        private readonly remoteId: string | undefined,
        private readonly setChunkDeletionGeneration: SetChunkDeletionGeneration,
        private readonly allowedGeneration: number | undefined,
        private readonly confirmedPush: ConfirmedPush
    ) {
        this.receivedBatchObserver = createGCControlBatchObserver(allowedGeneration ?? 0);
    }

    private publishPins(): Promise<void> {
        return publishCouchDBGCPins(
            this.local, this.remote, this.remoteId, this.context.settings,
            this.context.getSecuritySeed, this.context.log
        );
    }

    started(transfer: CouchDBTransfer): void {
        enforceChunkDeletionGeneration(this.setChunkDeletionGeneration, transfer, this.allowedGeneration);
        if (this.context.continuous && this.confirmedPush !== NOOP_CONFIRMED_PUSH) {
            this.stopObserving = observeGCConfirmedPush(transfer, async (seq) => {
                await this.confirmedPush.checkpoint(seq);
                await this.publishPins();
            }) ?? NOOP_ASYNC;
        }
    }

    observeReceivedBatch(docs: readonly EntryDoc[]): Promise<CouchDBTransferStopDecision | undefined> {
        return this.receivedBatchObserver.observeReceivedBatch(docs);
    }

    async completed(transfer: CouchDBTransfer): Promise<void> {
        if (typeof transfer.then === "function") {
            const result = await transfer;
            await this.confirmedPush.complete(Promise.resolve(result));
            if (this.remoteId && isSuccessfulGCTransfer(result, this.context.mode)) {
                await this.publishPins();
            }
        }
    }

    async close(): Promise<void> {
        this.setChunkDeletionGeneration(undefined);
        await this.stopObserving();
    }
}

/** Prepare replication against the checked identity of one owned CouchDB connection. */
export class CouchDBGCConnectionPolicy implements CouchDBConnectionPolicy {
    readonly pushOptions = couchDBPushOptions();

    constructor(
        private readonly checked: GCCompatibleCouchDBConnection<object>,
        private readonly log: LogFunction,
        private readonly isCollectionActive: CollectionActivity
    ) {}

    async prepareForReplication(): Promise<void> {
        const bindPosition = this.checked.bindGCPosition ?? NOOP_ASYNC;
        await bindPosition();
    }

    async prepareTransfer(context: CouchDBTransferPreparation): Promise<CouchDBTransferSession> {
        const { db: remote, gcRemoteId: remoteId } = this.checked;
        const local = context.localOwner.localDatabase;
        assertCollectionInactive(local, this.isCollectionActive);
        let controlRev: string | undefined;
        if (remoteId) {
            const state = await readGCTransferAdmission(
                context.localOwner, remote, remoteId, context.settings, this.log, this.isCollectionActive
            );
            if (state?.requiresCatchUp) {
                throw new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE);
            }
            controlRev = state?.control._rev;
        }
        // A Pull may still be running when another device first enrols the remote.
        const setChunkDeletionGeneration =
            context.mode === "pushOnly" ? NOOP_CHUNK_DELETION_GENERATION : installChunkDeletionGate(remote);
        const confirmedPush =
            (await prepareGCConfirmedPush(local, remote, remoteId, controlRev, context.mode, context.log)) ?? NOOP_CONFIRMED_PUSH;
        const allowedGeneration =
            context.mode === "pushOnly" ? undefined : ((await readLocalGCPosition(local))?.lastAppliedGC ?? 0);
        assertCollectionInactive(local, this.isCollectionActive);
        return new CouchDBGCTransferSession(
            context, local, remote, remoteId, setChunkDeletionGeneration, allowedGeneration, confirmedPush
        );
    }
}
