import { MILESTONE_DOCID, type EntryMilestoneInfo } from "@lib/common/types.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";

async function readMilestoneCreated(remote: PouchDB.Database): Promise<number | undefined> {
    try {
        const { created } = await remote.get<EntryMilestoneInfo>(MILESTONE_DOCID);
        if (typeof created === "number" && Number.isSafeInteger(created) && created > 0) {
            return created;
        }
        return undefined;
    } catch (error) {
        if (isErrorOfMissingDoc(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Distinguish a database from a replacement served under the same CouchDB URL. */
export async function readCouchDBRemoteIdentity(remote: PouchDB.Database): Promise<string | undefined> {
    const created = await readMilestoneCreated(remote);
    return created === undefined ? undefined : JSON.stringify([await physicalDatabaseId(remote), created]);
}
