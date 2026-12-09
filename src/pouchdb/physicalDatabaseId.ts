import { LiveSyncError } from "@lib/common/LSError.ts";

function hasDatabaseIdMethod(database: PouchDB.Database): database is PouchDB.Database & { id(): Promise<string> } {
    return "id" in database && typeof database.id === "function";
}

/**
 * Read the identity from the public PouchDB adapter API, `db.id()`.
 * @remarks This wrapper supplies the declaration missing in `@types/pouchdb-core`.
 */
export function physicalDatabaseId(database: PouchDB.Database): Promise<string> {
    if (!hasDatabaseIdMethod(database)) {
        throw new LiveSyncError("This database adapter does not expose a physical database ID.");
    }
    return database.id();
}
