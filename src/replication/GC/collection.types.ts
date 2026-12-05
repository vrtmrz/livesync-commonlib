import type { GcDeletion } from "./generation.types.ts";
import type { DeviceAgreementMember } from "./membership.types.ts";

export type CollectorOwner = Pick<DeviceAgreementMember, "deviceId" | "databaseId">;

export type GcRunRequest = {
    readonly remoteId: string;
    readonly owner: Readonly<CollectorOwner>;
    readonly runId: string;
};

export type GcCollectionRequest = GcRunRequest & {
    readonly started: number;
    readonly candidates: readonly Readonly<GcDeletion>[];
};

export type GcCollectionPlan = GcCollectionRequest & {
    readonly precedingGeneration: number;
    readonly controlRevision: string;
    readonly members: readonly DeviceAgreementMember[];
};

export type GcSourceChunk = Readonly<GcDeletion> & { readonly data: string };

export type GcCollectionOutcome =
    | {
          kind: "completed";
          generation: number;
          deletions: readonly GcDeletion[];
          skipped: readonly GcDeletion[];
      }
    | {
          kind: "blocked";
          reason: "empty" | "locked" | "membership" | "heads" | "previous-run" | "run-mismatch";
          deviceIds?: readonly string[];
      }
    | { kind: "interrupted"; runId: string; error: unknown };

export type GcCancellationOutcome =
    | { kind: "cancelled"; runId: string }
    | Exclude<GcCollectionOutcome, { kind: "completed" }>;
