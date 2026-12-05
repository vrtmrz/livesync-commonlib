import { DiagnosticReadError, type DiagnosticDocumentLeaves } from "./types.ts";

/** Limit each body-free changes response while inspecting a whole revision tree. */
export const DIAGNOSTIC_LEAF_PAGE_SIZE = 256;

export function isDiagnosticSequence(value: unknown): value is string | number {
    return (typeof value === "string" && value.length > 0) || (typeof value === "number" && Number.isFinite(value));
}

/** Read the same body-free changes feed format from both database adapters. */
export async function* enumerateDiagnosticLeaves(
    readPage: (since: string | number) => PromiseLike<unknown>
): AsyncIterable<DiagnosticDocumentLeaves> {
    let since: string | number = 0;
    while (true) {
        const page = (await readPage(since)) as {
            last_seq?: unknown;
            results?: { id?: unknown; deleted?: unknown; changes?: { rev?: unknown }[] }[];
        } | null;
        if (!Array.isArray(page?.results) || !isDiagnosticSequence(page.last_seq)) {
            throw new DiagnosticReadError("source-unavailable");
        }
        if (page.results.length === 0) {
            return;
        }
        if (page.last_seq === since) {
            throw new DiagnosticReadError("source-unavailable");
        }
        for (const row of page.results) {
            if (
                typeof row?.id !== "string" ||
                (row.deleted !== undefined && typeof row.deleted !== "boolean") ||
                !Array.isArray(row.changes) ||
                row.changes.length === 0
            ) {
                throw new DiagnosticReadError("source-unavailable");
            }
            const revisions = row.changes.map((change) => {
                if (typeof change?.rev !== "string") {
                    throw new DiagnosticReadError("source-unavailable");
                }
                return change.rev;
            });
            yield { id: row.id, deleted: row.deleted === true, revisions };
        }
        since = page.last_seq;
    }
}
