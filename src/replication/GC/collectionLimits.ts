/** Chunk rows per collection request. The lock and generation cover the complete confirmed plan. */
export const GC_COLLECTION_BATCH_SIZE = 100;

/** Maximum confirmed plan size for one generation's bounded plan and repair records. */
export const GC_MAX_COLLECTION_CANDIDATES = 2_048;

/** Bound each private run document before applying its writes. */
export const GC_RUN_DOCUMENT_BYTES = 1_000_000;
