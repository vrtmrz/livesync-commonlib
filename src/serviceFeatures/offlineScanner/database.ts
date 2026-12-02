import { isLocalDatabaseReadError } from "@lib/common/LSError";
import { LOG_LEVEL_VERBOSE } from "@lib/common/types";
import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { IDatabaseService } from "@lib/services/base/IService";
import type { LogFunction } from "@lib/services/lib/logUtils";
import { VaultScanResults, type VaultScanResult } from "@lib/services/base/VaultScanResult";
import { withLock } from "octagonal-wheels/concurrency/lock.scoped";
import { fileStatus } from "./fileStatus";
import { FilePairProcessResults, type FilePairProcessResult } from "./types";

type DatabaseOwner = IDatabaseService["localDatabase"];

export class ScanInterrupted extends Error {
    constructor(readonly reason: "unavailable" | "replaced") {
        super(
            reason === "replaced" ? "The scan database connection was replaced." : "The scan database is unavailable."
        );
    }
}

export interface ScanDatabasePlan {
    /** Start an operation only while the connection which supplied the plan remains usable. */
    run<T>(operation: () => T | Promise<T>): Promise<T>;
    /** Admit a file and recognise successful work after an earlier report. */
    runFile(operation: (pairPlan: ScanDatabasePlan) => Promise<FilePairProcessResult>): Promise<FilePairProcessResult>;
    /** Recognise a verified Metadata read even when the pair needs no reconciliation. */
    recordVerifiedMetadata?(): void;
    /** Check the owner of an admitted operation's bookkeeping without waiting for recovery. */
    isCurrent(): boolean;
    /** Share an individual local read failure with the database owner. */
    reportReadFailure(error: unknown): void;
}

async function withReadyDatabase<T>(
    database: IDatabaseService,
    generation: number,
    operation: (owner: DatabaseOwner) => T | Promise<T>,
    expectedOwner?: DatabaseOwner
): Promise<T> {
    while (database.databaseUseGeneration === generation) {
        const ready = database.readyForUse;
        if (!(await ready) || database.databaseUseGeneration !== generation) {
            break;
        }
        // A new hold may have started after the previous wait resolved.
        if (ready !== database.readyForUse) {
            continue;
        }
        const owner = database.localDatabase;
        if (expectedOwner && owner !== expectedOwner) {
            throw new ScanInterrupted("replaced");
        }
        return await operation(owner);
    }
    throw new ScanInterrupted("unavailable");
}

function createScanDatabasePlan(
    database: IDatabaseService,
    generation: number,
    owner: DatabaseOwner,
    log: LogFunction
) {
    let reportedReadFailure: { settled: boolean } | undefined;
    const plan: ScanDatabasePlan = {
        run: (operation) => withReadyDatabase(database, generation, operation, owner),
        runFile: (operation) =>
            plan.run(async () => {
                const earlierReport = reportedReadFailure;
                if (!earlierReport) {
                    return await operation(plan);
                }
                const rearmReadFailureReport = () => {
                    // Only work newly admitted after the report may permit another probe.
                    if (earlierReport.settled && reportedReadFailure === earlierReport && plan.isCurrent()) {
                        reportedReadFailure = undefined;
                    }
                };
                const result = await operation({ ...plan, recordVerifiedMetadata: rearmReadFailureReport });
                if (result === FilePairProcessResults.COMPLETED) {
                    rearmReadFailureReport();
                }
                return result;
            }),
        isCurrent: () => database.databaseUseGeneration === generation && database.localDatabaseDirect === owner,
        reportReadFailure(error) {
            if (
                reportedReadFailure ||
                !plan.isCurrent() ||
                !isLocalDatabaseReadError(error) ||
                !database.onLocalDatabaseError
            ) {
                return;
            }
            const report = { settled: false };
            reportedReadFailure = report;
            // The host owns confirmation and enters the shared hold synchronously.
            // The failed file returns so the scanner can drain admitted operations.
            void database
                .onLocalDatabaseError(owner, error)
                .then(() => {
                    report.settled = true;
                })
                .catch((reportError) => log(reportError, LOG_LEVEL_VERBOSE));
        },
    };
    return plan;
}

/** Keep the request tied to its initial selection and rebuild a replaced connection's plan once. */
export async function runOfflineScan(
    host: NecessaryServices<"database" | "keyValueDB", never>,
    log: LogFunction,
    scan: (plan: ScanDatabasePlan) => Promise<VaultScanResult>
): Promise<VaultScanResult> {
    const database = host.services.database;
    const generation = database.databaseUseGeneration;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await withReadyDatabase(database, generation, async (owner) => {
                const plan = createScanDatabasePlan(database, generation, owner, log);
                try {
                    return await withLock(fileStatus(host).scanLock, () => plan.run(() => scan(plan)));
                } catch (error) {
                    if (error instanceof ScanInterrupted) {
                        throw error;
                    }
                    // Collection I/O can reject when the owner retires its connection.
                    // Recheck once outside the scan lock before reporting a collection error.
                    return await plan.run(() => {
                        throw error;
                    });
                }
            });
        } catch (error) {
            if (!(error instanceof ScanInterrupted)) {
                throw error;
            }
            log(error.message, LOG_LEVEL_VERBOSE);
            if (error.reason !== "replaced") {
                break;
            }
        }
    }
    return VaultScanResults.FAILED;
}
