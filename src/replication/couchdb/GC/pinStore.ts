import { isNonNegativeSafeInteger } from "@lib/common/utils.number.ts";
import { PASS_THROUGH_TEXT_CODEC, type TextCodec } from "@lib/common/TextCodec.ts";
import { GCSettingsIncompatibleError } from "@lib/replication/GC/errors.ts";
import { serialized } from "octagonal-wheels/concurrency/lock";
import type { RemoteDBSettings } from "@lib/common/types.ts";
import { decryptHKDF, encryptHKDF } from "@lib/pouchdb/encryption.ts";
import { isErrorOfMissingDoc } from "@lib/pouchdb/utils_couchdb.ts";
import {
    gcMetadataRefKey,
    isGCMetadataRef,
    type GCMetadataRef,
} from "@lib/replication/GC/retainedRefs.ts";
import type { GCDeviceIdentity } from "@lib/replication/GC/localGenerationState.ts";

type GCPinKind = "summary" | "history";
/** A retained Metadata revision with its expiry in Unix milliseconds. */
type GCHistoryRef = GCMetadataRef & { expiresAt: number };

interface PinDocument extends PouchDB.Core.IdMeta, Partial<PouchDB.Core.RevisionIdMeta> {
    remoteId: string;
    refs?: readonly GCMetadataRef[];
    ciphertext?: string;
}

/** A Summary Pin stores only the retained Metadata revision. */
function isValidSummaryRef(ref: unknown): ref is GCMetadataRef {
    return isGCMetadataRef(ref);
}

/** An expiry stored in a Pin must be a positive Unix timestamp in milliseconds. */
function hasValidExpiry(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value > 0;
}

function isValidHistoryRef(ref: unknown): ref is GCHistoryRef {
    return isGCMetadataRef(ref) && "expiresAt" in ref && hasValidExpiry(ref.expiresAt);
}

function isExpiredHistoryRef(ref: GCHistoryRef, now: number): boolean {
    return !(ref.expiresAt > now);
}

/** Keep the latest unexpired Pin for each Metadata revision. */
function selectRetainedHistory(refs: readonly GCHistoryRef[], now: number): GCHistoryRef[] {
    const retained = new Map<string, GCHistoryRef>();
    for (const ref of refs) {
        const key = gcMetadataRefKey(ref);
        if (!isExpiredHistoryRef(ref, now) && ref.expiresAt > (retained.get(key)?.expiresAt ?? 0)) {
            retained.set(key, ref);
        }
    }
    return [...retained.values()];
}

/** Limit the Summary document to the fields needed to reopen a revision. */
function serialiseSummaryRefs(refs: readonly GCMetadataRef[]): GCMetadataRef[] {
    return refs.map(({ id, rev }) => ({ id, rev }));
}

/** Preserve the revision and expiry while excluding unrelated local metadata. */
function serialiseHistoryRefs(refs: readonly GCHistoryRef[]): GCHistoryRef[] {
    return refs.map(({ id, rev, expiresAt }) => ({ id, rev, expiresAt }));
}

/** Protect private Pin documents using the same Security Seed as this connection. */
export function createGCPinCodec(passphrase: string, getSalt: () => Promise<Uint8Array<ArrayBuffer>>): TextCodec {
    // The CouchDB encryption transform exempts _local documents. Metadata IDs can contain file paths.
    return {
        encode: async (text) => await encryptHKDF(text, passphrase, await getSalt()),
        decode: async (text) => await decryptHKDF(text, passphrase, await getSalt()),
    };
}

/** Use either the connection's encryption or the plain-text codec. */
export function createGCPinCodecForSettings(
    settings: Pick<RemoteDBSettings, "encrypt" | "passphrase">,
    getSalt: () => Promise<Uint8Array<ArrayBuffer>>
): TextCodec {
    return settings.encrypt ? createGCPinCodec(settings.passphrase, getSalt) : PASS_THROUGH_TEXT_CODEC;
}

/** Use a visible, unambiguous key for all instances addressing the same member. */
function pinLockKey(remoteId: string, { deviceId, databaseId }: GCDeviceIdentity): string {
    const components = [remoteId, deviceId, databaseId].map((component) => {
        const encoded = encodeURIComponent(JSON.stringify(component));
        return `${encoded.length}:${encoded}`;
    });
    return `gc-pins:${components.join("")}`;
}

/** Locate a private Pin without changing the persisted document format. */
function pinId(kind: GCPinKind, member: GCDeviceIdentity): string {
    const identity = encodeURIComponent(JSON.stringify([member.deviceId, member.databaseId]));
    return `_local/livesync-gc-pin-v1-${kind}-${identity}`;
}

class GCPinStore {
    constructor(
        private readonly remote: PouchDB.Database,
        private readonly remoteId: string,
        private readonly encrypted: boolean,
        private readonly codec: TextCodec
    ) {
        if (encrypted && codec === PASS_THROUGH_TEXT_CODEC) {
            throw new GCSettingsIncompatibleError("An encryption codec is required for Coordinated GC Pins.");
        }
    }

    private async get(kind: GCPinKind, member: GCDeviceIdentity): Promise<PinDocument | undefined> {
        try {
            return await this.remote.get<PinDocument>(pinId(kind, member));
        } catch (error) {
            if (isErrorOfMissingDoc(error)) {
                return undefined;
            }
            throw error;
        }
    }

    private async put(
        kind: GCPinKind,
        member: GCDeviceIdentity,
        serialisable: readonly GCMetadataRef[],
        rev?: string
    ): Promise<void> {
        const payload = this.encrypted
            ? { ciphertext: await this.codec.encode(JSON.stringify(serialisable)) }
            : { refs: serialisable };
        await this.remote.put<PinDocument>({ _id: pinId(kind, member), _rev: rev, remoteId: this.remoteId, ...payload });
    }

    private async decode(kind: "summary", doc: PinDocument | undefined): Promise<GCMetadataRef[] | undefined>;
    private async decode(kind: "history", doc: PinDocument | undefined): Promise<GCHistoryRef[] | undefined>;
    private async decode(kind: GCPinKind, doc: PinDocument | undefined): Promise<GCMetadataRef[] | undefined>;
    private async decode(kind: GCPinKind, doc: PinDocument | undefined) {
        if (doc?.remoteId !== this.remoteId) {
            return undefined;
        }
        let refs: unknown = doc.refs;
        if (this.encrypted) {
            if (typeof doc.ciphertext !== "string") {
                return undefined;
            }
            refs = JSON.parse(await this.codec.decode(doc.ciphertext));
        }
        if (!Array.isArray(refs)) {
            return undefined;
        }
        if (kind === "history") {
            return refs.every(isValidHistoryRef) ? refs : undefined;
        }
        return refs.every(isValidSummaryRef) ? refs : undefined;
    }

    private async updateHistory(member: GCDeviceIdentity, additions: readonly GCHistoryRef[], now: number) {
        await serialized(pinLockKey(this.remoteId, member), async () => {
            const doc = await this.get("history", member);
            const refs = await this.decode("history", doc);
            const retained = selectRetainedHistory([...(refs ?? []), ...additions], now);
            const removedExpiredRefs = refs !== undefined && refs.length !== retained.length;
            if (additions.length > 0 || removedExpiredRefs) {
                await this.put("history", member, serialiseHistoryRefs(retained), doc?._rev);
            }
        });
    }

    /**
     * Read and validate one of the member's retained reference sets.
     * @param kind - The kind of Pin to read.
     * @param member - The member whose references are stored.
     * @returns The validated references, or undefined for an absent or unrecognised Pin.
     */
    async read(kind: "summary", member: GCDeviceIdentity): Promise<GCMetadataRef[] | undefined>;
    async read(kind: "history", member: GCDeviceIdentity): Promise<GCHistoryRef[] | undefined>;
    async read(kind: GCPinKind, member: GCDeviceIdentity) {
        return await this.decode(kind, await this.get(kind, member));
    }

    /**
     * Replace the current Summary, retaining the difference for optional History Pin publication.
     * @param member - The member publishing the Summary.
     * @param scan - Reads live Metadata while the member's Pin update is serialised.
     * @returns References present in the previous Summary only.
     */
    async publishSummary(member: GCDeviceIdentity, scan: () => Promise<readonly GCMetadataRef[]>) {
        return await serialized(pinLockKey(this.remoteId, member), async () => {
            const doc = await this.get("summary", member);
            const previous = await this.decode("summary", doc);
            const refs = await scan();
            await this.put("summary", member, serialiseSummaryRefs(refs), doc?._rev);
            const current = new Set(refs.map(gcMetadataRefKey));
            return previous?.filter((ref) => !current.has(gcMetadataRefKey(ref))) ?? [];
        });
    }

    /**
     * Add History references and prune expired ones in the same update.
     * @param member - The member publishing History.
     * @param refs - The new History references.
     * @param now - The expiry cut-off in Unix milliseconds.
     * @returns A promise fulfilled once the update is durable.
     */
    recordHistory(member: GCDeviceIdentity, refs: readonly GCHistoryRef[], now = Date.now()) {
        return this.updateHistory(member, refs, now);
    }

    /**
     * Remove expired History references.
     * @param member - The member whose History is updated.
     * @param now - The expiry cut-off in Unix milliseconds.
     * @returns A promise fulfilled once any needed update is durable.
     */
    pruneHistory(member: GCDeviceIdentity, now = Date.now()) {
        return this.updateHistory(member, [], now);
    }
}

/**
 * Create a Pin store whose updates are serialised across connections to the same remote incarnation.
 * @param remote - The remote database holding the private Pin documents.
 * @param remoteId - The verified remote incarnation identifier.
 * @param encrypted - Whether stored references must be encrypted.
 * @param codec - The codec for protected references.
 * @returns The store for reading and publishing Pins.
 */
export function gcPinStore(remote: PouchDB.Database, remoteId: string, encrypted: boolean, codec = PASS_THROUGH_TEXT_CODEC) {
    return new GCPinStore(remote, remoteId, encrypted, codec);
}
