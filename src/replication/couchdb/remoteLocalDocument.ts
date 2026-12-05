import type PouchDB from "pouchdb-core";
import { HKDF_ENCRYPTED_PREFIX } from "octagonal-wheels/encryption/hkdf";
import { E2EEAlgorithms, type DatabaseEntry, type RemoteDBSettings } from "@lib/common/types.ts";
import { decrypt, decryptHKDF, encrypt, encryptHKDF } from "@lib/pouchdb/encryption.ts";
import { hasForceV1CiphertextHeaderFor } from "@lib/pouchdb/encryption.policy.ts";

export interface RemoteDocumentOptions {
    readonly followVaultEncryption?: boolean;
}

type VaultEncryptionSettings = Pick<
    RemoteDBSettings,
    "encrypt" | "E2EEAlgorithm" | "passphrase" | "permitEmptyPassphrase" | "useDynamicIterationCount"
>;
type ReadSeed = () => Promise<Uint8Array<ArrayBuffer>>;

const LOCAL_DOCUMENT_PREFIX = "_local/";
const HKDF_FORMAT = "livesync-local-hkdf";
const LEGACY_FORMAT = "livesync-local-v1";

function assertLocalDocumentId(id: string): void {
    if (!id.startsWith(LOCAL_DOCUMENT_PREFIX) || id.length === LOCAL_DOCUMENT_PREFIX.length) {
        throw new Error("Vault encryption for remote documents requires a local document ID.");
    }
}

function isMissingLocalDocument(error: unknown): boolean {
    if (!error || typeof error !== "object") {
        return false;
    }
    const { status, name, reason, message } = error as PouchDB.Core.Error;
    return status === 404 && name === "not_found" && (reason ?? message) === "missing";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requirePassphrase(setting: VaultEncryptionSettings): string {
    if (typeof setting.passphrase !== "string" || (setting.passphrase === "" && !setting.permitEmptyPassphrase)) {
        throw new Error("A configured passphrase is required to encrypt or decrypt remote local documents.");
    }
    return setting.passphrase;
}

async function decryptRemoteLocalDocument(
    doc: Record<string, unknown>,
    id: string,
    setting: VaultEncryptionSettings,
    readSeed: ReadSeed
): Promise<Record<string, unknown>> {
    const { _id, _rev, encryption, ciphertext, ...exposedFields } = doc;
    if (typeof ciphertext !== "string" || Object.keys(exposedFields).length > 0) {
        throw new Error("Expected an encrypted remote local document.");
    }

    const passphrase = requirePassphrase(setting);
    let plaintext: string;
    if (
        encryption === HKDF_FORMAT &&
        ciphertext.startsWith(HKDF_ENCRYPTED_PREFIX) &&
        setting.E2EEAlgorithm !== E2EEAlgorithms.ForceV1
    ) {
        plaintext = await decryptHKDF(ciphertext, passphrase, await readSeed());
    } else if (encryption === LEGACY_FORMAT && hasForceV1CiphertextHeaderFor(ciphertext)) {
        try {
            plaintext = await decrypt(ciphertext, passphrase, setting.useDynamicIterationCount);
        } catch (error) {
            if (!setting.useDynamicIterationCount) {
                throw error;
            }
            plaintext = await decrypt(ciphertext, passphrase, false);
        }
    } else {
        throw new Error("Unsupported encryption format for a remote local document.");
    }

    const decoded: unknown = JSON.parse(plaintext);
    if (!isRecord(decoded) || decoded.id !== id || !isRecord(decoded.fields)) {
        throw new Error("The encrypted payload does not match the remote local document.");
    }
    return decoded.fields;
}

/** Reads and prepares local documents independently of the PouchDB document transforms. */
export function createVaultRemoteLocalDocuments(
    db: Pick<PouchDB.Database<DatabaseEntry>, "get" | "put" | "remove">,
    setting: VaultEncryptionSettings,
    loadExistingSeed: ReadSeed
) {
    let seed: ReturnType<ReadSeed> | undefined;
    const readSeed = () => (seed ??= loadExistingSeed());

    return {
        read: async <Doc extends DatabaseEntry>(id: string): Promise<(Doc & { _rev: string }) | undefined> => {
            assertLocalDocumentId(id);
            let wire: unknown;
            try {
                wire = await db.get(id);
            } catch (error) {
                if (isMissingLocalDocument(error)) {
                    return undefined;
                }
                throw error;
            }
            if (!isRecord(wire) || wire._id !== id || typeof wire._rev !== "string" || !wire._rev) {
                throw new Error("Invalid remote local document identity or revision.");
            }
            const fields = setting.encrypt ? await decryptRemoteLocalDocument(wire, id, setting, readSeed) : wire;
            return { ...fields, _id: wire._id, _rev: wire._rev } as Doc & { _rev: string };
        },
        prepare: async (doc: DatabaseEntry) => {
            const { _id, _rev, ...fields } = doc;
            assertLocalDocumentId(_id);
            const identity = { _id, ...(_rev === undefined ? {} : { _rev }) };

            let wire: DatabaseEntry;
            if (setting.encrypt) {
                const useHKDF = setting.E2EEAlgorithm === E2EEAlgorithms.V2;
                const input = JSON.stringify({ id: _id, fields });
                const passphrase = requirePassphrase(setting);
                const ciphertext = useHKDF
                    ? await encryptHKDF(input, passphrase, await readSeed())
                    : await encrypt(input, passphrase, setting.useDynamicIterationCount);
                const envelope = { ...identity, encryption: useHKDF ? HKDF_FORMAT : LEGACY_FORMAT, ciphertext };
                wire = envelope;
            } else {
                // Capture the JSON payload at preparation time, including normalising optional fields.
                wire = JSON.parse(JSON.stringify({ ...identity, ...fields })) as DatabaseEntry;
            }

            return {
                bytes: new TextEncoder().encode(JSON.stringify(wire)).byteLength,
                write: () => db.put(wire),
            };
        },
        remove: async (id: string, rev: string): Promise<void> => {
            assertLocalDocumentId(id);
            const result = await db.remove(id, rev);
            if (!result.ok) {
                throw new Error("The remote local document was not removed.");
            }
        },
    };
}
