interface RevisionIdentifier {
    generation: number;
    hash: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function matchesRevisionIdentity(
    value: unknown,
    { id, rev }: { id: string; rev: string }
): value is Record<string, unknown> & { _id: string; _rev: string } {
    return isRecord(value) && value._id === id && value._rev === rev;
}

export function parseRevisionIdentifier(value: unknown): RevisionIdentifier | undefined {
    if (typeof value !== "string") return undefined;
    const separator = value.indexOf("-");
    if (separator <= 0) return undefined;
    const generationText = value.slice(0, separator);
    const hash = value.slice(separator + 1);
    if (!/^[1-9]\d*$/.test(generationText) || hash.length === 0 || hash.trim() !== hash) return undefined;
    const generation = Number(generationText);
    if (!Number.isSafeInteger(generation)) return undefined;
    return { generation, hash };
}

export function readRevisionAncestry(value: unknown, revision: RevisionIdentifier): readonly string[] | undefined {
    if (
        isRecord(value) &&
        value.start === revision.generation &&
        Array.isArray(value.ids) &&
        value.ids.length > 0 &&
        value.ids.length <= revision.generation &&
        value.ids[0] === revision.hash &&
        value.ids.every((id) => typeof id === "string" && id.length > 0)
    ) {
        return value.ids;
    }
}
