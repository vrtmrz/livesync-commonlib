import type { FilePathWithPrefix } from "@lib/common/types";
import type { ReflectionOperationContext, ReflectionTarget } from "@lib/interfaces/FileHandler.ts";

/**
 * Outcome of scanning the Vault against the local database.
 *
 * Boolean values preserve the existing success and failure contract. The
 * additional value lets an ordinary start-up remain ready while reporting
 * that one or more individual files still require attention.
 */
export const VaultScanResults = {
    FAILED: false,
    COMPLETED: true,
    COMPLETED_WITH_FILE_FAILURES: "completed-with-file-failures",
} as const;

/** Optional policy for an ordinary scan; omitted options retain strict content checks. */
export interface VaultScanOptions {
    /** False permits unchanged tracked files to be skipped using storage and revision metadata. */
    strictContentCheck?: boolean;
    /** Existing target scope borrowed by a retained scan retry, including its write checkpoint. */
    reflectionOperation?: ReflectionOperationContext;
    /** Await the owning host's response to an unsuccessful database-to-Vault content read. */
    onReflectionFailed?: (target: ReflectionTarget, error: unknown) => void | Promise<void>;
    /**
     * True lets this scan record every offline local deletion, however many, whichever files they are. A host sets
     * it for one scan when its operator has allowed that, for example with a command-line flag of that run, after
     * reviewing the paths which a stopped scan reported.
     */
    ignoreOfflineDeletionLimit?: boolean;
    /**
     * Paths whose offline local deletion a person has confirmed. Above its limit, this scan records the offline
     * local deletions only when every one of them is among these paths. When another file is missing as well, it
     * stops and reports all of them. A host sets it for the scan which follows the confirmation of the paths which
     * a stopped scan reported.
     */
    confirmedOfflineDeletions?: ReadonlySet<FilePathWithPrefix>;
    /**
     * Receive what a scan found when it stops because it would record more offline local deletions than its limit.
     * The scan has processed no pair, and fails once this returns. It does not wait for a returned promise,
     * and it logs a failure of the host instead of propagating it.
     */
    onOfflineDeletionLimitExceeded?: (report: OfflineDeletionLimitReport) => void;
}

/** What a scan found when it stopped because of the offline deletion limit. */
export interface OfflineDeletionLimitReport {
    /** Logical paths of the entries which the scan would have recorded as deleted, in collection order. */
    readonly paths: readonly FilePathWithPrefix[];
    /** The largest number of offline local deletions which this scan records without confirmation. */
    readonly limit: number;
}

/** Decisions the host must make before the ordinary start-up scan. */
export type StartupScanPolicy = {
    /** Proceed with the scan while the application reports suspension. */
    ignoreSuspending: boolean;
    /** Allow ordinary readiness when individual files fail while keeping them retryable. */
    continueOnFileFailure: boolean;
} & Required<Pick<VaultScanOptions, "strictContentCheck">> &
    Pick<VaultScanOptions, "onReflectionFailed" | "ignoreOfflineDeletionLimit">;

export type VaultScanResult = (typeof VaultScanResults)[keyof typeof VaultScanResults];

/**
 * Test whether the Vault scan fully completed.
 * @param result - The aggregate outcome returned by the scanner.
 * @returns True only for `COMPLETED`, when all required scan work succeeded.
 */
export function isVaultScanCompleted(result: VaultScanResult): result is typeof VaultScanResults.COMPLETED {
    return result === VaultScanResults.COMPLETED;
}
