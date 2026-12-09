import {
    DatabaseResetVetoError,
    LiveSyncError,
    ReplicationReceivePolicyError,
    ReplicationTransferCancelError,
} from "@lib/common/LSError.ts";

/** An operation could not safely proceed under Coordinated GC. */
export class CoordinatedGCError extends LiveSyncError {}

/** Retain the database so its outstanding collection can be resumed on the original remote. */
export class GCActiveRunResetVetoError extends DatabaseResetVetoError {
    constructor(message: string) {
        super(message);
    }
}

/** The receiver must apply a newer generation before continuing replication. */
export class GCCatchUpRequiredError extends ReplicationTransferCancelError {
    override readonly name = "GCCatchUpRequiredError";

    constructor(message: string) {
        super(message);
    }
}

/** The diagnostic for devices that need to apply a newer generation. */
export const GC_CATCH_UP_REQUIRED_MESSAGE =
    "A newer Coordinated GC generation is available on CouchDB. Please apply it to resume synchronisation.";

DatabaseResetVetoError.registerName(GCActiveRunResetVetoError.name);
ReplicationReceivePolicyError.registerName(
    "GCCatchUpRequiredError",
    GCCatchUpRequiredError,
    GC_CATCH_UP_REQUIRED_MESSAGE
);

/** The current settings or operation are incompatible with an enrolled remote. */
export class GCSettingsIncompatibleError extends CoordinatedGCError {
    /** The incompatible setting, when the caller can offer a specific remedy. */
    readonly reason?: "opt-in-required" | "read-chunks-online" | "use-eden";

    constructor(message: string, options?: { reason?: GCSettingsIncompatibleError["reason"]; cause?: unknown; status?: number }) {
        super(message, options);
        this.reason = options?.reason;
    }
}
/** The physical database or CouchDB remote differs from the stored identity. */
export class GCRemoteMismatchError extends CoordinatedGCError {}
/** A concurrent transition prevents collection or transfer admission. */
export class GCLockConflictError extends CoordinatedGCError {}
/** A persisted checkpoint, plan, or preserved reference failed validation. */
export class GCStateError extends CoordinatedGCError {}
