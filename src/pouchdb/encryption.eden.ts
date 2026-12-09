/**
 * Eden is being phased out. Avoid proactive refactoring or enhancements;
 * limit changes to necessary fixes and compatibility maintenance.
 */
import type { AnyEntry, DatabaseEntry, DocumentID } from "@lib/common/types";

export const EDEN_ENCRYPTED_KEY = "h:++encrypted" as DocumentID;
export const EDEN_ENCRYPTED_KEY_HKDF = "h:++encrypted-hkdf" as DocumentID;

function isEdenRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype: object | null = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/** Return the Eden record, undefined for a missing field, or false for a malformed field. */
export function getEdenRecord(doc: DatabaseEntry): Record<string, unknown> | undefined | false {
    if (!("eden" in doc) || doc.eden === undefined) {
        return undefined;
    }
    return isEdenRecord(doc.eden) ? doc.eden : false;
}

/** Reject malformed Eden and bodies that mix encrypted envelopes with plaintext children. */
export function hasInvalidEdenDocument(doc: DatabaseEntry): boolean {
    const eden = getEdenRecord(doc);
    if (!eden) {
        return eden === false;
    }
    const keys = Object.keys(eden);
    const isEncryptedKey = (key: string) => key === EDEN_ENCRYPTED_KEY || key === EDEN_ENCRYPTED_KEY_HKDF;
    return keys.some(isEncryptedKey) && keys.some((key) => !isEncryptedKey(key));
}

export function shouldEncryptEden(doc: DatabaseEntry): doc is AnyEntry {
    const eden = getEdenRecord(doc);
    return !!eden && !(EDEN_ENCRYPTED_KEY in eden);
}
/** Leave an empty Eden record unencrypted. */
export function shouldEncryptEdenHKDF(doc: DatabaseEntry): doc is AnyEntry {
    const eden = getEdenRecord(doc);
    return !!eden && !(EDEN_ENCRYPTED_KEY_HKDF in eden) && Object.keys(eden).length > 0;
}

export function shouldDecryptEden(doc: DatabaseEntry): doc is AnyEntry {
    const eden = getEdenRecord(doc);
    return !!eden && EDEN_ENCRYPTED_KEY in eden;
}

export function shouldDecryptEdenHKDF(doc: DatabaseEntry): doc is AnyEntry {
    const eden = getEdenRecord(doc);
    return !!eden && EDEN_ENCRYPTED_KEY_HKDF in eden;
}
