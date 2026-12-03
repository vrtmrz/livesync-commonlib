import { CHeader } from "./models/fileaccess.const.ts";

export function isChunk(str: string): boolean {
    return str.startsWith(CHeader);
}

export function isMetadataChunkId(value: unknown): value is string {
    return typeof value === "string" && value.length > CHeader.length && isChunk(value);
}
