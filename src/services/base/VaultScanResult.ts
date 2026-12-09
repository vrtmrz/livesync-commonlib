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
     * True lets this scan record every offline local deletion, however many. A host sets it for one scan, after a
     * person has reviewed the paths which a stopped scan reported and confirmed that the deletions are intended.
     */
    ignoreOfflineDeletionLimit?: boolean;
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

export type VaultScanResult = (typeof VaultScanResults)[keyof typeof VaultScanResults];

/**
 * Test whether the Vault scan fully completed.
 * @param result - The aggregate outcome returned by the scanner.
 * @returns True only for `COMPLETED`, when all required scan work succeeded.
 */
export function isVaultScanCompleted(result: VaultScanResult): result is typeof VaultScanResults.COMPLETED {
    return result === VaultScanResults.COMPLETED;
}
