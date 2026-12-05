import type { DeviceAgreementAuthority } from "./membership.types.ts";

/** Read and conditionally publish versioned summary documents on the bound remote. */
export interface DeviceSyncSummaryStore {
    read(id: string): Promise<{ payload: unknown; rev: string } | undefined>;
    prepare(id: string, payload: unknown, rev?: string): Promise<{ bytes: number; write(): Promise<void> }>;
    remove(id: string, rev: string): Promise<void>;
}

/** Access the summary store for one device and its current remote membership. */
export interface DeviceSyncSummarySession {
    remoteId: string;
    deviceId: string;
    deviceIds: readonly string[];
    store: DeviceSyncSummaryStore;
    readAgreementAuthority?(): Promise<DeviceAgreementAuthority>;
    readAppliedGC?(): Promise<number | null>;
    publishForReadmission?(
        evidence: DeviceSyncSummaryReadmissionEvidence,
        previous?: DeviceSyncSummaryFingerprint,
        check?: () => void
    ): Promise<DeviceSyncSummaryFingerprint | undefined>;
}

/** An exact Metadata revision, with optional witnessed Chunk references. */
export interface DeviceSyncSummaryAnchor {
    id: string;
    rev: string;
    chunkIds?: readonly string[];
}

/** The verified local prefix and Branch Anchors observed by one physical database. */
export interface DeviceSyncSummaryEvidence {
    databaseId: string;
    through: number | string;
    anchors: readonly DeviceSyncSummaryAnchor[];
    lastAppliedGC: number | null;
}

/** Evidence with a known applied generation, required to rejoin membership. */
export interface DeviceSyncSummaryReadmissionEvidence extends DeviceSyncSummaryEvidence {
    lastAppliedGC: number;
}

/** Identify a published Head across rereads of the device summary. */
export interface DeviceSyncSummaryFingerprint {
    databaseId: string;
    publication: number;
    fingerprint: string;
}

export type DeviceSyncSummaryParticipant =
    | { deviceId: string; status: "unknown" }
    | ({ deviceId: string; status: "verified"; evidence: DeviceSyncSummaryEvidence } & DeviceSyncSummaryFingerprint);
