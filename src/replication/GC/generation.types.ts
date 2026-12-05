/** A Chunk revision selected for conditional deletion. */
export type GcDeletion = { id: string; rev: string };

export type GcResultReference = {
    pageCount: number;
    deletionCount: number;
    digest: string;
};

export type GcCompletedGeneration = {
    completedGeneration: number;
    result?: GcResultReference;
};

export type GcOpenGenerationControl = GcCompletedGeneration & { state: "open" };

export type GcGenerationControl =
    | GcOpenGenerationControl
    | (GcCompletedGeneration & {
          state: "preparing" | "deleting" | "reconciling" | "manual-recovery";
          runId: string;
          owner: string;
          started: number;
      });
