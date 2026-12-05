import { arrayToChunkedArray } from "octagonal-wheels/collection";
import { GC_COLLECTION_BATCH_SIZE } from "../../GC/collectionLimits.ts";
import type { GcCollectionPlan } from "../../GC/collection.types.ts";
import type { GcDeletion } from "../../GC/generation.types.ts";
import { selectSources } from "./collector.chunks.ts";
import { settleGCDeletionPage } from "./collector.deletions.ts";
import {
    createGCDeletionEntry,
    readGCDeletionProgress,
    stageGcDeletionIntent,
    writeGCDeletionProgress,
    type GcDeletionIntent,
    type GcDeletionIntentEntry,
} from "./collectorRun.ts";
import type { GcCollectorIO } from "./collector.types.ts";

/** Reserve recovery bodies in bounded parts before authorising the run's exact revision writes. */
export async function prepareGCDeletionPages(io: GcCollectorIO, plan: GcCollectionPlan, preparingRevision: string) {
    const eligible = await io.recheckCandidates(plan);
    const candidates = plan.candidates.filter(({ id }) => eligible.has(id));
    const entries: GcDeletionIntentEntry[] = [];
    for (const page of arrayToChunkedArray(candidates, GC_COLLECTION_BATCH_SIZE)) {
        const sources = await selectSources(io, plan, page);
        entries.push(...sources.map(createGCDeletionEntry));
    }
    return stageGcDeletionIntent(io, plan, preparingRevision, entries);
}

/** Settle a page before attempting the next, using the same ordered journal on resume. */
export async function executeGCDeletionPages(
    io: GcCollectorIO,
    plan: GcCollectionPlan,
    intent: GcDeletionIntent,
    revision: string,
    resuming: boolean
): Promise<readonly GcDeletion[]> {
    let progress = await readGCDeletionProgress(io, plan, intent);
    let eligible: Promise<ReadonlySet<string>> | undefined;
    const recheck = resuming ? () => (eligible ??= io.recheckCandidates(plan)) : undefined;

    // Authority was fenced before reading progress. Later pages could only
    // have been issued after this page was durably recorded.
    let outstanding = resuming;
    while (progress.through < intent.entries.length) {
        const page = intent.entries.slice(progress.through, progress.through + GC_COLLECTION_BATCH_SIZE);
        const deletions = await settleGCDeletionPage(io, plan, page, { revision, outstanding, recheck });
        const deletedById = new Map(deletions.map((deletion) => [deletion.id, deletion]));
        const ordered = page.flatMap(({ id }) => {
            const deletion = deletedById.get(id);
            return deletion ? [deletion] : [];
        });
        progress = await writeGCDeletionProgress(io, plan, intent, progress, progress.through + page.length, ordered);
        outstanding = false;
    }
    if (progress.revision === undefined) {
        progress = await writeGCDeletionProgress(io, plan, intent, progress, 0, []);
    }
    return progress.deletions;
}
