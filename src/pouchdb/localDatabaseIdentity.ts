import { NODEINFO_DOCID, type DocumentID, type EntryDoc } from "@lib/common/types.ts";
import { isNotFoundError } from "@lib/common/utils.doc.ts";

export interface DecodedIdentity {
    readonly name: string;
    readonly pouchId: string;
}

export type SavedIdentityState =
    | { readonly state: "present"; readonly encoded: string; readonly identity: DecodedIdentity }
    | { readonly state: "absent" }
    | { readonly state: "malformed" };

type PouchLike = {
    readonly name: string;
    id?(): Promise<string>;
    get(id: string): Promise<unknown>;
};

/** Encode the physical Pouch name and identifier for local settings storage. */
export function encodeIdentity(name: string, pouchId: string): string {
    return `${encodeURIComponent(name)}|${encodeURIComponent(pouchId)}`;
}

/** Compare a valid stored identity with the one read from the selected Pouch. */
export function compareLocalDatabaseIdentity(
    saved: string,
    observed: DecodedIdentity
): "Full Matched" | "DB Name Matched" | "No Match" {
    if (saved === encodeIdentity(observed.name, observed.pouchId)) return "Full Matched";
    if (saved.startsWith(`${encodeURIComponent(observed.name)}|`)) return "DB Name Matched";
    return "No Match";
}

/** Result of comparing a saved identity with the database currently available for reading. */
export type LocalDatabaseIdentityComparison =
    | ReturnType<typeof compareLocalDatabaseIdentity>
    | "Unavailable"
    | "Unavailable: closed";

/** Decode one stored string without performing any database IO. */
export function decodeIdentity(value: string): DecodedIdentity | undefined {
    const separator = value.indexOf("|");
    if (separator < 0 || value.indexOf("|", separator + 1) >= 0) return undefined;
    let name: string;
    let pouchId: string;
    try {
        name = decodeURIComponent(value.slice(0, separator));
        pouchId = decodeURIComponent(value.slice(separator + 1));
    } catch {
        return undefined;
    }
    if (name.length === 0 || pouchId.length === 0) return undefined;
    return { name, pouchId };
}

/**
 * Classify the saved record without performing any database IO.
 * Undefined is absent. Null, other non-strings, and
 * undecodable strings are malformed and must never be adopted.
 */
export function classifySavedIdentity(value: unknown): SavedIdentityState {
    if (value === undefined) return { state: "absent" };
    if (typeof value !== "string") return { state: "malformed" };
    const identity = decodeIdentity(value);
    if (!identity) return { state: "malformed" };
    return { state: "present", encoded: value, identity };
}

/**
 * Read the actual Pouch name and Pouch identifier without creating documents.
 * Unavailable or invalid values return undefined. Callers can propagate read errors.
 */
export async function readPouchIdentity(
    pouch: PouchLike,
    { propagateReadError = false }: { propagateReadError?: boolean } = {}
): Promise<DecodedIdentity | undefined> {
    try {
        const name = pouch.name;
        if (typeof name !== "string" || name.length === 0) return undefined;
        if (typeof pouch.id !== "function") return undefined;
        const pouchId = await pouch.id();
        if (typeof pouchId !== "string" || pouchId.length === 0) return undefined;
        return { name, pouchId };
    } catch (error) {
        if (propagateReadError) throw error;
        return undefined;
    }
}

/**
 * Read the existing LiveSync node identifier without creating documents.
 * Returns undefined when the read itself fails; a missing document yields a null node ID.
 */
export async function readNodeId(pouch: PouchLike): Promise<{ nodeId: string | null } | undefined> {
    try {
        const nodeInfo = (await pouch.get(NODEINFO_DOCID as string)) as { nodeid?: unknown } | undefined;
        if (nodeInfo !== undefined && nodeInfo !== null && typeof nodeInfo === "object") {
            const candidate = nodeInfo.nodeid;
            return { nodeId: typeof candidate === "string" && candidate.length > 0 ? candidate : null };
        }
        return { nodeId: null };
    } catch (error) {
        if (!isMissingDocumentError(error)) return undefined;
        return { nodeId: null };
    }
}

function isMissingDocumentError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    return isNotFoundError(error) || ("name" in error && error.name === "not_found");
}

export type { DocumentID, EntryDoc };
