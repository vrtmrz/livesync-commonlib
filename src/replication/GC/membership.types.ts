import type { GcGenerationControl } from "./generation.types.ts";

export interface DeviceAgreementMember {
    deviceId: string;
    databaseId: string;
    floor?: { publication: number; fingerprint: string; lastAppliedGC: number };
}

export type DeviceAgreementAuthority = {
    revision: string | null;
    deviceIds: readonly string[];
    members?: readonly DeviceAgreementMember[];
    excluded?: readonly DeviceAgreementMember[];
    gc?: GcGenerationControl;
};
