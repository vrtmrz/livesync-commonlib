import type { Constructor } from "@lib/common/utils.type";
import { hasNumericStatus } from "@lib/common/utils.doc.ts";

type LiveSyncErrorOptions = { cause?: unknown; status?: number };

const DEFAULT_DATABASE_RESET_VETO_MESSAGE = "The local database reset was refused.";
const DEFAULT_RECEIVE_POLICY_MESSAGE = "Replication was rejected by the receive policy.";

function getStatusFromError(error: unknown): number | undefined {
    if (hasNumericStatus(error)) {
        return error.status;
    }
    if (error && typeof error === "object" && "cause" in error) {
        return getStatusFromError(error.cause);
    }
    return 500; // Default status code for internal server error if no status found in the cause chain
}

function getMessageFromError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "object" && error !== null) {
        return JSON.stringify(error);
    }
    return String(error);
}
function getErrorCause(error: unknown): unknown {
    if (error && typeof error === "object" && "cause" in error) {
        return error.cause;
    }
    return undefined;
}

/**
 * Error class for Self-hosted LiveSync errors.
 * This class extends the base LiveSyncError class and provides additional context for errors related to LiveSync operations.
 * It includes a name property and a cause property to capture the original error.
 * The status property returns the HTTP status code if available, defaulting to 500 for internal server errors.
 * The class also includes static methods to check whether an error is caused by a specific error class.
 */
export class LiveSyncError extends Error {
    override name = this.constructor.name;
    override cause?: unknown;
    overrideStatus?: number;
    /**
     * Returns the HTTP status code associated with the error, if available.
     * If the error has a status property, it returns that; otherwise, it defaults to 500 (Internal Server Error).
     * @returns {number} The HTTP status code.
     */
    get status(): number {
        if (this.overrideStatus !== undefined) {
            return this.overrideStatus;
        }
        if (this.cause) {
            const status = getStatusFromError(this.cause);
            if (status !== undefined) {
                return status;
            }
        }
        return 500; // Default status code for internal server error
    }
    /**
     * Constructs a new LiveSyncError instance.
     * @param message The error message to be displayed.
     */
    constructor(message: string, options?: LiveSyncErrorOptions) {
        super(message);
        if (options?.cause) {
            const actualCause = getErrorCause(options);
            this.cause =
                actualCause instanceof Error
                    ? actualCause
                    : new Error(`Unknown cause: ${getMessageFromError(actualCause)}`);
        }
        if (options?.status !== undefined) {
            this.overrideStatus = options.status;
        }
    }

    /**
     * Retain the original adapter value for subclasses that need its structured fields.
     * @param cause - The exact value returned by the adapter.
     */
    protected setRawCause(cause: unknown): void {
        this.cause = cause;
    }

    /**
     * Determines whether an error is caused by a specific error class.
     * @param error The error to examine.
     * @param errorClass The error class to compare against.
     * @returns True if the error is caused by the specified error class; otherwise, false.
     * @example
     * LiveSyncError.isCausedBy(someSyncParamsFetchError, SyncParamsNotFoundError); // Returns true if the error is caused by SyncParamsNotFoundError; this is usually represented as SyncParamsFetchError at the uppermost layer.
     */
    static isCausedBy<T extends LiveSyncError>(
        error: unknown, errorClass: Constructor<T>, serialisedNames: readonly string[] = []
    ): boolean {
        // A cause chain can contain a cycle when errors refer back to one another.
        const seen = new Set<object>();
        let current = error;
        while (typeof current === "object" && current !== null && !seen.has(current)) {
            if (current instanceof errorClass) {
                return true;
            }
            if ("name" in current && typeof current.name === "string" && serialisedNames.includes(current.name)) {
                return true;
            }
            seen.add(current);
            current = getErrorCause(current);
        }
        return false;
    }
    /**
     * Creates a new instance of the error class from an existing error.
     * @param error The error to wrap.
     * @returns A new instance of the error class with the original error's message and stack trace.
     */
    static fromError<T extends typeof LiveSyncError>(this: T, error: unknown): InstanceType<T> {
        if (error instanceof this) {
            return error as InstanceType<T>;
        }
        const instance = new this(`${this.name}: ${getMessageFromError(error)}`, {
            cause: error,
            status: getStatusFromError(error),
        }) as InstanceType<T>;
        if (error instanceof Error) {
            instance.stack = error.stack;
        } else {
            instance.stack = new Error().stack;
        }
        return instance;
    }
}

/** A LiveSync error which prevents the current operation from continuing. */
export class LiveSyncFatalError extends LiveSyncError {}

/** The database selected for an operation changed before it took its write turn. */
export class DatabaseTargetChangedError extends LiveSyncError {}

/** A pre-reset policy vetoed destruction before teardown started. */
export class DatabaseResetVetoError extends LiveSyncError {
    private static readonly names = new Set(["DatabaseResetVetoError"]);

    /**
     * Record a veto against the selected database.
     * @param message - The policy refusal to report.
     * @param options - An optional original cause and status.
     */
    constructor(message = DEFAULT_DATABASE_RESET_VETO_MESSAGE, options?: LiveSyncErrorOptions) {
        super(message, options);
    }

    /** Register a policy-specific name that may cross a serialising service boundary. */
    static registerName(name: string): void {
        this.names.add(name);
    }

    /** Recognise a reset veto through service boundaries that wrap or serialise errors. */
    static is(error: unknown): boolean {
        return LiveSyncError.isCausedBy(error, DatabaseResetVetoError, [...this.names]);
    }
}

type ReceivePolicyErrorConstructor = new (message: string) => ReplicationReceivePolicyError;
type ReceivePolicyErrorRegistration = { errorClass: ReceivePolicyErrorConstructor; fallbackMessage: string };

/** A receiver rejected the transfer by policy, even when the database adapter retries. */
export class ReplicationReceivePolicyError extends LiveSyncError {
    override name = "ReplicationReceivePolicyError";
    /** Whether the receiver must cancel an adapter that automatically retries. */
    readonly cancelTransfer: boolean = false;
    private static readonly policyErrors = new Map<string, ReceivePolicyErrorRegistration>([
        [
            "ReplicationReceivePolicyError",
            {
                errorClass: ReplicationReceivePolicyError,
                fallbackMessage: DEFAULT_RECEIVE_POLICY_MESSAGE,
            },
        ],
    ]);

    /**
     * Create a receive policy error and retain its original cause.
     * @param message - The policy refusal to report.
     * @param options - An optional original cause and status.
     */
    constructor(message = DEFAULT_RECEIVE_POLICY_MESSAGE, options?: LiveSyncErrorOptions) {
        super(message, { status: options?.status });
        this.setRawCause(options?.cause);
    }

    /**
     * Register the error class for a name which can survive adapter translation.
     * @param name - The serialised policy name.
     * @param errorClass - The class to restore when that name is found.
     * @param fallbackMessage - The diagnostic to use if the adapter stripped the message.
     */
    static registerName(
        name: string,
        errorClass: ReceivePolicyErrorConstructor,
        fallbackMessage = DEFAULT_RECEIVE_POLICY_MESSAGE
    ): void {
        this.policyErrors.set(name, { errorClass, fallbackMessage });
    }

    /**
     * Recover policy details from a native error, an adapter error, or its cause chain.
     * @param error - The error to inspect.
     * @returns The first recognised policy rejection, if present.
     */
    static findIn(error: unknown): ReplicationReceivePolicyError | undefined {
        return this.findInCause(error, new Set<object>());
    }

    private static findInCause(error: unknown, seen: Set<object>): ReplicationReceivePolicyError | undefined {
        if (typeof error !== "object" || error === null || seen.has(error)) {
            return undefined;
        }
        if (error instanceof ReplicationReceivePolicyError) {
            return error;
        }
        const restored = this.restorePolicy(error);
        if (restored) {
            return restored;
        }
        // Adapters and callers can create a cycle in the cause chain.
        seen.add(error);
        return this.findInCause(getErrorCause(error), seen);
    }

    private static restorePolicy(error: object): ReplicationReceivePolicyError | undefined {
        if (!("name" in error) || typeof error.name !== "string") {
            return undefined;
        }
        const registration = this.policyErrors.get(error.name);
        if (!registration) {
            return undefined;
        }
        const message = "message" in error && typeof error.message === "string" ? error.message : undefined;
        const policy = new registration.errorClass(message ?? registration.fallbackMessage);
        policy.name = error.name;
        policy.setRawCause(error);
        return policy;
    }
}

/** A receive policy rejection which cancels the transfer before the adapter retries. */
export class ReplicationTransferCancelError extends ReplicationReceivePolicyError {
    override name = "ReplicationTransferCancelError";
    override readonly cancelTransfer = true;
}

ReplicationReceivePolicyError.registerName("ReplicationTransferCancelError", ReplicationTransferCancelError);

/** A request failed at a known remote boundary, retaining its native unknown cause. */
export class RemoteRequestError extends Error {
    override name = "RemoteRequestError";
    constructor(message?: string, options?: { cause?: unknown }) {
        super(message, options);
    }
}

/** Terminal content failure, carrying only directly observed resource facts. */
export class ContentReadError extends Error {
    override readonly name = "ContentReadError";
    constructor(readonly failure: import("@lib/interfaces/DatabaseFileAccess").ContentReadFailure) {
        super(`Could not read content for ${failure.documentId}${failure.revision ? ` (${failure.revision})` : ""}`, {
            cause: failure.cause,
        });
    }
}

/**
 * Identify a content read failure that involved the local database.
 * @remarks This classifies the observed resource. Only a separate connection check establishes whether it is still readable.
 */
export function isLocalDatabaseReadError(error: unknown): error is ContentReadError {
    return error instanceof ContentReadError && error.failure.resources.includes("local-database");
}
