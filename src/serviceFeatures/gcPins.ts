import { isDeletedEntry, isDocumentId, isFileMetadata, type MetadataRevisionFields } from "@lib/common/utils.doc.ts";
import { GCStateError } from "@lib/replication/GC/errors.ts";
import { readGCMetadataRows, type GCRetainedRefContribution, type GCRetainedRefRequest } from "@lib/replication/GC/retainedRefs.ts";
import { gcPinStore } from "@lib/replication/couchdb/GC/pinStore.ts";
import type { GCDeviceIdentity } from "@lib/replication/GC/localGenerationState.ts";
import { createGCRetainedRefContributors } from "@lib/replication/GC/retainedRefs.ts";

/**
 * Read member Pins independently. An unavailable or missing Pin marks coverage
 * partial, while a valid empty Pin confirms that the member has no references.
 */
async function readMemberPins<T>(
    members: readonly GCDeviceIdentity[],
    read: (member: GCDeviceIdentity) => Promise<T[] | undefined>
) {
    const results = await Promise.allSettled(members.map(read));
    const refs: T[] = [];
    let missing = false;
    for (const result of results) {
        if (result.status !== "fulfilled" || result.value === undefined) {
            missing = true;
            continue;
        }
        for (const ref of result.value) {
            refs.push(ref);
        }
    }
    const coverage: GCRetainedRefContribution["coverage"] = missing ? "partial" : "complete";
    return { refs, coverage };
}

/** Publish live Metadata revisions for this member and return revisions no longer in its summary. */
export async function publishGCSummaryPin(
    local: PouchDB.Database,
    store: ReturnType<typeof gcPinStore>,
    member: GCDeviceIdentity
) {
    return await store.publishSummary(member, async () => {
        const rows = await readGCMetadataRows(local);
        const refs = [];
        for (const { id, doc } of rows) {
            if (!doc) {
                throw new GCStateError("A Coordinated GC Summary Pin scan returned a missing document body.");
            }
            if (!isDocumentId(id)) {
                throw new GCStateError("A Coordinated GC Summary Pin scan returned an invalid document ID.");
            }
            if (isFileMetadata(doc) && !isDeletedEntry(doc)) {
                refs.push({ id, rev: doc._rev });
            }
            for (const rev of doc._conflicts ?? []) {
                const leaf = await local.get<MetadataRevisionFields>(id, { rev });
                if (isFileMetadata(leaf) && !isDeletedEntry(leaf)) {
                    refs.push({ id, rev });
                }
            }
        }
        return refs;
    });
}

async function collectSummaryPinRefs(request: GCRetainedRefRequest): Promise<GCRetainedRefContribution> {
    const store = gcPinStore(request.remote, request.remoteId, request.encrypted, request.pinCodec);
    const { coverage, refs } = await readMemberPins(request.members, (member) => store.read("summary", member));
    return { source: "summary-pins", requirement: "required", coverage, metadataRefs: refs };
}

async function collectHistoryPinRefs(request: GCRetainedRefRequest): Promise<GCRetainedRefContribution> {
    const store = gcPinStore(request.remote, request.remoteId, request.encrypted, request.pinCodec);
    const now = Date.now();
    const { coverage, refs } = await readMemberPins(request.members, (member) => store.read("history", member));
    return {
        source: "history-pins",
        requirement: "best-effort",
        coverage,
        metadataRefs: refs.filter(({ expiresAt }) => expiresAt > now),
    };
}

/** Register Summary and History Pin readers as retention contributors. */
export function useGCPins(contributors: ReturnType<typeof createGCRetainedRefContributors>): void {
    contributors.collectGCRetainedRefs.addHandler(collectSummaryPinRefs);
    contributors.collectGCRetainedRefs.addHandler(collectHistoryPinRefs);
}
