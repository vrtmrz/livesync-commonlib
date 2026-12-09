import {
    type DatabaseEntry,
    type E2EEAlgorithm,
    E2EEAlgorithms,
    EntryTypes,
    DOCID_SYNC_PARAMETERS,
    MILESTONE_DOCID,
    NODEINFO_DOCID,
    SYNCINFO_ID,
    VERSIONING_DOCID,
    IDPrefixes,
} from "@lib/common/types";
import { isEncryptedChunkEntry, isSyncInfoEntry, isObfuscatedEntry } from "@lib/common/utils";
import { UnsupportedEncryptedDocumentFormatError } from "@lib/replication/UnsupportedEncryptedDocumentFormatError.ts";
import {
    UnencryptedContentRejectedError,
    type UnencryptedContentKind,
} from "@lib/replication/UnencryptedContentRejectedError.ts";
import {
    ENCRYPT_V1_PREFIX_PROBABLY,
    ENCRYPT_V2_PREFIX,
    ENCRYPT_V3_PREFIX,
} from "octagonal-wheels/encryption/encryption";
import {
    EDEN_ENCRYPTED_KEY,
    EDEN_ENCRYPTED_KEY_HKDF,
    getEdenRecord,
    hasInvalidEdenDocument,
    shouldDecryptEden,
} from "./encryption.eden.ts";

const METADATA_ONLY_ENTRY_TYPES = new Set<string>([
    EntryTypes.NOTE_BINARY,
    EntryTypes.NOTE_PLAIN,
    EntryTypes.INTERNAL_FILE,
]);
const ENCRYPTED_EDEN_KEYS: ReadonlySet<string> = new Set([EDEN_ENCRYPTED_KEY, EDEN_ENCRYPTED_KEY_HKDF]);
const CONTROL_DOCUMENT_TYPES = new Map<string, string>([
    [DOCID_SYNC_PARAMETERS, EntryTypes.SYNC_PARAMETERS],
    [MILESTONE_DOCID, EntryTypes.MILESTONE_INFO],
    [NODEINFO_DOCID, EntryTypes.NODE_INFO],
    [SYNCINFO_ID, EntryTypes.SYNC_INFO],
    [VERSIONING_DOCID, EntryTypes.VERSION_INFO],
]);

/**
 * Test for the explicit marker of an encrypted document body.
 * @param doc - The stored document to inspect.
 * @returns Whether the encryption marker is true.
 */
export function isMarkedEncrypted(doc: DatabaseEntry): boolean {
    return "e_" in doc && doc.e_ === true;
}

function hasReadableBody(value: unknown): boolean {
    // Legacy text readers pass JSON values to Blob, which also converts non-string values.
    // Checking only the declared string/string[] shape would allow plaintext to bypass the guard.
    return value !== undefined;
}

function isEncryptedEdenKey(key: string, algorithm: E2EEAlgorithm): boolean {
    return key === EDEN_ENCRYPTED_KEY || (key === EDEN_ENCRYPTED_KEY_HKDF && algorithm !== E2EEAlgorithms.ForceV1);
}

function hasPlaintextEden(doc: DatabaseEntry, algorithm: E2EEAlgorithm): boolean {
    const eden = getEdenRecord(doc);
    if (!eden) {
        return false;
    }
    const keys = Object.keys(eden);
    return keys.some((key) => !isEncryptedEdenKey(key, algorithm));
}

function hasUnsupportedEncryptedEden(doc: DatabaseEntry, algorithm: E2EEAlgorithm): boolean {
    const eden = getEdenRecord(doc);
    if (!eden) {
        return false;
    }
    return Object.keys(eden).some(
        (key) => ENCRYPTED_EDEN_KEYS.has(key) && !isEncryptedEdenKey(key, algorithm)
    );
}

function getUnencryptedContentKinds(doc: DatabaseEntry, algorithm: E2EEAlgorithm): UnencryptedContentKind[] {
    const documentId = typeof doc._id === "string" ? doc._id : "";
    const type = "type" in doc ? doc.type : undefined;
    if (doc._deleted === true || documentId.startsWith("_local/")) return [];

    // Chunk IDs are consumed by the chunk fetch path even if a remote forges a
    // Metadata or control type. A control ID is exempt only with its real type.
    const isChunkId = documentId.startsWith(IDPrefixes.Chunk);
    const expectedControlType = CONTROL_DOCUMENT_TYPES.get(documentId);
    const isControlDocument = expectedControlType !== undefined && expectedControlType === type;
    if (!isChunkId && isControlDocument) return [];

    const isChunkBody = isChunkId || type === EntryTypes.CHUNK || type === EntryTypes.CHUNK_PACK;
    if (!isChunkBody && typeof type === "string" && METADATA_ONLY_ENTRY_TYPES.has(type) && "deleted" in doc && doc.deleted === true) return [];

    const kinds: UnencryptedContentKind[] = [];
    if (hasPlaintextEden(doc, algorithm)) kinds.push("eden");
    if ("data" in doc && hasReadableBody(doc.data)) kinds.push(isChunkBody ? "chunk" : "inline-note");
    return kinds;
}

function isBase64Payload(value: string): boolean {
    return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export function hasForceV1CiphertextHeaderFor(data: unknown): boolean {
    if (typeof data !== "string") return false;

    // The current V1 writer emits a flat '%'-prefixed payload. V3 uses a
    // twelve-byte IV; the older format uses a sixteen-byte IV and salt.
    if (data.startsWith(ENCRYPT_V3_PREFIX)) {
        return /^[0-9a-f]{24}$/i.test(data.slice(2, 26)) && isBase64Payload(data.slice(26));
    }
    if (data.startsWith(ENCRYPT_V2_PREFIX)) {
        return /^[0-9a-f]{64}$/i.test(data.slice(1, 65)) && isBase64Payload(data.slice(65));
    }

    // An older V1 writer emitted [ciphertext, IV, salt] as a JSON array.
    // Validate the complete shape so an ordinary JSON array is not mistaken
    // for ciphertext merely because it starts with '['.
    if (!data.startsWith(ENCRYPT_V1_PREFIX_PROBABLY) || !data.endsWith("]")) return false;
    try {
        const parsed: unknown = JSON.parse(data);
        if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((part) => typeof part === "string")) {
            return false;
        }
        const [ciphertext, iv, salt] = parsed as [string, string, string];
        return isBase64Payload(ciphertext) && /^[0-9a-f]{32}$/i.test(iv) && /^[0-9a-f]{32}$/i.test(salt);
    } catch {
        return false;
    }
}

function hasUnmarkedForceV1ChunkCiphertext(
    doc: DatabaseEntry,
    algorithm: E2EEAlgorithm,
    hasForceV1CiphertextHeader: boolean
): boolean {
    if (algorithm !== E2EEAlgorithms.ForceV1 || !hasForceV1CiphertextHeader) {
        return false;
    }
    if ("e_" in doc && doc.e_) {
        return false;
    }
    return isEncryptedChunkEntry(doc);
}

export function assertUnencryptedContentPolicy(
    doc: DatabaseEntry,
    algorithm: E2EEAlgorithm,
    acceptUnencryptedContent: boolean,
    hasForceV1CiphertextHeader = false
): void {
    if (!acceptUnencryptedContent && hasInvalidEdenDocument(doc)) {
        throw new UnencryptedContentRejectedError(doc._id, "eden");
    }
    const contentKinds = getUnencryptedContentKinds(doc, algorithm);
    if (contentKinds.length === 0) return;

    if (hasUnsupportedEncryptedEden(doc, algorithm)) {
        throw new UnsupportedEncryptedDocumentFormatError({
            message: "Encrypted Eden uses a representation which this E2EE reader cannot decrypt.",
        });
    }
    const dataIsHandledByExistingDecryptor =
        isEncryptedChunkEntry(doc) || isSyncInfoEntry(doc);
    const forceV1DecryptsMarkedData =
        algorithm === E2EEAlgorithms.ForceV1 &&
        (dataIsHandledByExistingDecryptor || isObfuscatedEntry(doc) || shouldDecryptEden(doc));
    for (const contentKind of contentKinds) {
        if (contentKind !== "eden" && isMarkedEncrypted(doc)) {
            if (forceV1DecryptsMarkedData || dataIsHandledByExistingDecryptor) continue;
            // The encryption marker puts this data outside the plaintext
            // policy. Acceptance requires a reader that can decode this shape.
            throw new UnsupportedEncryptedDocumentFormatError();
        }
        if (contentKind === "chunk" && hasUnmarkedForceV1ChunkCiphertext(doc, algorithm, hasForceV1CiphertextHeader)) {
            continue;
        }
        if (!acceptUnencryptedContent) throw new UnencryptedContentRejectedError(doc._id, contentKind);
    }
}

type EncryptedEntry = DatabaseEntry & { data: string };

/** Identify a body handled by the V1 decryptor; authentication remains with the decryptor. */
export function isEncryptedEntry(
    doc: DatabaseEntry,
    hasForceV1CiphertextHeader: boolean
): doc is EncryptedEntry {
    const hasMarkedCiphertext = isMarkedEncrypted(doc);
    const shouldDecryptData =
        isEncryptedChunkEntry(doc) || isSyncInfoEntry(doc)
            ? hasMarkedCiphertext || hasForceV1CiphertextHeader
            : (isObfuscatedEntry(doc) || shouldDecryptEden(doc)) && hasMarkedCiphertext;
    if (!shouldDecryptData) return false;
    // A malformed encrypted body must fail, never fall through as accepted plaintext.
    if (!("data" in doc) || typeof doc.data !== "string") {
        throw new TypeError("Encrypted file content must be a string.");
    }
    return true;
}
