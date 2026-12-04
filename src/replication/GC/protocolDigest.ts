import { Sha256 } from "@aws-crypto/sha256-js";
import { uint8ArrayToHexString } from "../../string_and_binary/convert.ts";

/** Hash the ordered JSON header and entries using the existing protocol encoding. */
export function digestEntries(header: unknown, entries: Iterable<unknown>): string {
    const hash = new Sha256();
    hash.update(JSON.stringify(header));
    for (const entry of entries) {
        hash.update(JSON.stringify(entry));
    }
    return uint8ArrayToHexString(hash.digestSync());
}
