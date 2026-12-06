import type { DocumentID, FilePathWithPrefix, MetaEntry, UXFileInfoStub } from "@lib/common/types";
import type { VaultScanOptions } from "@lib/services/base/VaultScanResult.ts";

/**
 * Outcome of processing one storage/database pair during an offline scan.
 *
 * A skipped pair is intentionally left unchanged by scanner policy. It is not
 * a scan failure, but it must not receive success side effects which would
 * claim that database content was reflected to storage.
 */
export const FilePairProcessResults = {
    COMPLETED: "completed",
    SKIPPED: "skipped",
    FAILED: "failed",
} as const;

export type FilePairProcessResult = (typeof FilePairProcessResults)[keyof typeof FilePairProcessResults];

export const MetadataDocumentNamespaces = {
    NORMAL: "normal",
    INTERNAL: "internal",
    CUSTOMISATION: "customisation",
    PLUGIN_STORAGE: "plugin-storage",
} as const;

export type MetadataDocumentNamespace = (typeof MetadataDocumentNamespaces)[keyof typeof MetadataDocumentNamespaces];

export const MetadataDocumentIdentityStatuses = {
    CONSISTENT: "consistent",
    EXCLUDED: "excluded",
    UNRESOLVED: "unresolved",
} as const;

export const OfflineScanUnresolvedReasons = {
    DOCUMENT_ID_MISMATCH: "document-id-mismatch",
    NAMESPACE_MISMATCH: "namespace-mismatch",
} as const;

export interface OfflineScanUnresolvedDiagnostic {
    reason: (typeof OfflineScanUnresolvedReasons)[keyof typeof OfflineScanUnresolvedReasons];
    actualDocumentId: DocumentID;
    declaredPath: FilePathWithPrefix;
    expectedDocumentId?: DocumentID;
    actualNamespace: MetadataDocumentNamespace;
    declaredPathNamespace: MetadataDocumentNamespace;
}

export type MetadataDocumentIdentityInspection =
    | {
          status: typeof MetadataDocumentIdentityStatuses.CONSISTENT;
          actualDocumentId: DocumentID;
          declaredPath: FilePathWithPrefix;
          expectedDocumentId: DocumentID;
      }
    | {
          status: typeof MetadataDocumentIdentityStatuses.EXCLUDED;
          actualDocumentId: DocumentID;
          declaredPath: FilePathWithPrefix;
          namespace: Exclude<MetadataDocumentNamespace, "normal">;
      }
    | {
          status: typeof MetadataDocumentIdentityStatuses.UNRESOLVED;
          diagnostic: OfflineScanUnresolvedDiagnostic;
      };

export interface MetadataDocumentIdentityIssue {
    inspection: Extract<
        MetadataDocumentIdentityInspection,
        { status: typeof MetadataDocumentIdentityStatuses.UNRESOLVED }
    >;
    sourceRevision: string | null;
    logicallyDeleted: boolean;
    conflictRevisions: string[];
    repairAvailable: boolean;
    targetAlreadyPresent: boolean;
    ordinaryPathAvailable: boolean;
}

export const MetadataDocumentRepairResults = {
    COMPLETED: "completed",
    STALE: "stale",
    BLOCKED: "blocked",
    FAILED: "failed",
} as const;

export interface MetadataDocumentRepairRequest {
    actualDocumentId: DocumentID;
    expectedDocumentId: DocumentID;
    sourceRevision: string;
}

export type MetadataDocumentRepairResult = {
    status: (typeof MetadataDocumentRepairResults)[keyof typeof MetadataDocumentRepairResults];
    actualDocumentId: DocumentID;
    expectedDocumentId: DocumentID;
    sourceRevision: string;
    targetCreated: boolean;
    message?: string;
};
export const FullScanModes = {
    // SAFE: "safe",
    DB_APPLY: "db-apply",
    NEWER_WINS: "newer-wins",
    // STORAGE_ONLY: "local-only",
} as const;

export const ExtraOnRemote = {
    /**
     * Delete database entries if they are missing on storage.
     */
    DELETE_LOCAL_MISSING: "delete-local-missing",
    /**
     * Apply changes from database to storage.
     */
    // APPEND_DB_ONLY: "append-db-only",
} as const;
export const ExtraOnLocal = {
    /**
     * Delete local files if they were deleted on database.
     */
    DELETE_DB_DELETED: "delete-db-deleted",
    /**
     * Delete local files if they are missing on database or were deleted on database.
     */
    DELETE_DB_MISSING: "delete-db-missing",
    /**
     * Merge local files to database
     */
    APPEND_STORAGE_ONLY: "append-storage-only",
} as const;

export interface FullScanOptions extends VaultScanOptions {
    mode: FullScanMode;
    extraOnLocal?: (typeof ExtraOnLocal)[keyof typeof ExtraOnLocal];
    extraOnRemote?: (typeof ExtraOnRemote)[keyof typeof ExtraOnRemote];
    omitEvents?: boolean;
    showingNotice?: boolean;
    ignoreSuspending?: boolean;
    /**
     * Allow a completed scan containing individual file-pair failures to
     * satisfy ordinary application readiness. Scan preconditions remain
     * strict, and failed pairs remain retryable.
     */
    continueOnFileFailure?: boolean;
    /**
     * Ask how to handle offline local deletions when a newer-wins scan finds more than its limit, or finds
     * candidates about which a person chose to decide later.
     * Hosts which cannot ask may omit this; the candidates are then left for a later scan, unless a person's answer
     * is in force for the scan, which it then applies as any scan does.
     * The answer may take any time: once this settles, the scan collects storage and the database a second time.
     * A person's answer is in force for every scan call which had been requested when it was given: an attempt
     * which is repeated after a connection replacement, and a scan call which was waiting meanwhile, apply the
     * answer instead of asking again. A scan call which is requested later asks afresh, unless no attempt has
     * applied and recorded the answer yet. An answer which nobody gave is not kept, so the next attempt asks again.
     * @param paths - Logical paths which the scan would record as deletions.
     * @param limit - The largest number of offline deletions which a scan records without asking. There are no
     * more paths than this when the scan asks only because some of them were left for later.
     * @returns The decision of a person, for each candidate which the second collection still finds missing at the
     * revision which the question saw. A candidate which changed or appeared meanwhile is left for a later scan.
     * Resolve to `undefined` when nobody was asked, for example because the host answers its questions by itself.
     * The candidates are then left for a later scan too, but the scan remembers only a returned `later`: an
     * `undefined` answer, a rejection, and an unrecognised value leave later scans to decide by number alone.
     */
    confirmOfflineDeletions?: (
        paths: FilePathWithPrefix[],
        limit: number
    ) => Promise<OfflineDeletionDecision | undefined>;
}

/**
 * Decisions of a person about files which are missing from storage although an earlier scan saw them.
 */
export const OfflineDeletionDecisions = {
    /** Record the deletions in the database, which propagates them to other devices. */
    DELETE: "delete",
    /** Forget the last-seen records, so that this scan and later ones write the database content back to storage. */
    RESTORE: "restore",
    /**
     * Leave the files and their last-seen records unchanged, and remember the candidates, so that later scans ask
     * again while any of them is still missing, however few they are.
     */
    LATER: "later",
} as const;

export type OfflineDeletionDecision = (typeof OfflineDeletionDecisions)[keyof typeof OfflineDeletionDecisions];

export type FullScanMode = (typeof FullScanModes)[keyof typeof FullScanModes];
export type FilePair =
    | { file: UXFileInfoStub; doc: MetaEntry }
    | { file: undefined; doc: MetaEntry }
    | { file: UXFileInfoStub; doc: undefined };
export type FilePairState = "storage-only" | "db-only" | "db-only-deleted" | "both" | "both-db-deleted";

export type FilePairAction = "update-db" | "update-storage" | "sync-newer" | "delete-local" | "delete-db" | "skip";
