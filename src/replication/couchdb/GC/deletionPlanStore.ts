import type { GCMetadataRef } from "@lib/replication/GC/retainedRefs.ts";
import type { LogFunction } from "@lib/services/lib/logUtils.ts";
import { LOG_LEVEL_VERBOSE } from "@lib/common/logger.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { isGCGeneration } from "@lib/replication/GC/localGenerationState.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";

const LOCAL_GC_PLAN_PREFIX = "_local/livesync-gc-plan:";

type PlanStorage = Pick<PouchDB.Database, "get" | "put" | "remove">;
/** One durable page of deletion candidates and its completion marker. */
export type PlanPage = { candidates: GCMetadataRef[]; done?: boolean };
/** The persisted page count used to resume or remove a collection plan. */
export type PlanHeader = { pages: number; sequence: PouchDB.Core.DatabaseInfo["update_seq"] };

/**
 * Key each private page to its owning collection.
 * @param runId - The collection that owns the plan.
 * @param page - The page number or the header marker.
 * @returns A private CouchDB document identifier.
 */
export function planId(runId: string, page: number | "head"): string {
    return `${LOCAL_GC_PLAN_PREFIX}${runId}:${page}`;
}

function isValidUpdateSeq(value: unknown): value is PouchDB.Core.DatabaseInfo["update_seq"] {
    return typeof value === "number" || typeof value === "string";
}

/** Read the completion marker for the durable local plan. */
export async function readPlanHeader(local: Pick<PlanStorage, "get">, runId: string): Promise<PlanHeader | undefined> {
    try {
        const header = await local.get<PlanHeader>(planId(runId, "head"));
        if (!isGCGeneration(header.pages) || !isValidUpdateSeq(header.sequence)) {
            throw new GCStateError("The Coordinated GC deletion plan header is invalid.");
        }
        return header;
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Store a candidate page or the final header in the owner's local database. */
export async function writePlanDocument(local: Pick<PlanStorage, "put">, id: string, body: PlanPage | PlanHeader) {
    await local.put({ _id: id, ...body });
}

/** Keep cleanup diagnostics from changing an already committed outcome. */
function logCleanupFailure(log: LogFunction, error: unknown): void {
    try {
        log(error, LOG_LEVEL_VERBOSE);
    } catch {
        // A failed diagnostic cannot change the collection outcome.
    }
}

/** Remove a released run's plan, including any sequential pages written before the header. */
export async function clearLocalGCPlan(
    local: Pick<PlanStorage, "get" | "remove">,
    runId: string,
    pages?: number,
    log: LogFunction = () => {}
) {
    if (pages === undefined) {
        try {
            pages = (await readPlanHeader(local, runId))?.pages;
        } catch (error) {
            logCleanupFailure(log, error);
        }
    }
    async function remove(page: number | "head"): Promise<boolean> {
        try {
            await local.remove(await local.get(planId(runId, page)));
            return true;
        } catch (error) {
            if (!isErrorOfMissingDoc(error)) {
                logCleanupFailure(log, error);
            }
            return false;
        }
    }
    for (let index = 0; pages === undefined || index < pages; index++) {
        const found = await remove(index);
        if (!found && pages === undefined) {
            break;
        }
    }
    await remove("head");
}
