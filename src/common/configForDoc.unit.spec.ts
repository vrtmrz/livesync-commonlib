import { describe, expect, it, vi } from "vitest";

import {
    DEFAULT_SETTINGS,
    E2EEAlgorithms,
    NEW_VAULT_SETTINGS,
    PREFERRED_JOURNAL_SYNC,
    PREFERRED_SETTING_SELF_HOSTED,
    REMOTE_COUCHDB,
    REMOTE_MINIO,
    REMOTE_P2P,
} from "./types";
import { configurationNames, LEVEL_ADVANCED } from "./models/shared.definition.configNames";
import {
    checkUnsuitableValues,
    DoctorRegulation,
    DoctorRegulationV0_24_30,
    DoctorRegulationV1_0_33,
    performDoctorConsultation,
    RebuildOptions,
} from "./configForDoc";

describe("Doctor translation boundary", () => {
    it("classifies Data Compression as advanced rather than experimental", () => {
        expect(configurationNames.enableCompression).toMatchObject({
            name: "Data Compression",
            level: LEVEL_ADVANCED,
        });
        expect(configurationNames.enableCompression?.status).toBeUndefined();
    });

    it("describes plaintext acceptance in its English fallback", () => {
        expect(configurationNames.acceptUnencryptedContent).toMatchObject({
            name: "Accept unencrypted content",
            isAdvanced: true,
        });
        expect(configurationNames.acceptUnencryptedContent?.desc).toContain(
            "third-party tools which do not use the E2EE passphrase"
        );
        expect(configurationNames.acceptUnencryptedContent?.desc).toContain("write access to the database");
    });

    it("exposes history Pin labels and marks the device limit as advanced", () => {
        expect(configurationNames.gcHistoryPinIntervalMinutes).toMatchObject({
            name: "History Pin interval",
        });
        expect(configurationNames.gcHistoryPinMaxCount).toMatchObject({
            name: "Maximum history Pins on this device",
            level: LEVEL_ADVANCED,
        });
        expect(configurationNames.gcHistoryPinMaxCount?.desc).toContain("0 to disable");
    });

    it("accepts Data Compression as a supported opt-in setting", () => {
        const result = checkUnsuitableValues({
            ...DEFAULT_SETTINGS,
            enableCompression: true,
        });

        expect(result.rules.enableCompression).toBeUndefined();
    });

    it("accepts the content-derived revision policy used by new Vaults", () => {
        const result = checkUnsuitableValues(NEW_VAULT_SETTINGS);

        expect(DoctorRegulation.rules.doNotUseFixedRevisionForChunks).toBeUndefined();
        expect(result.rules.doNotUseFixedRevisionForChunks).toBeUndefined();
    });

    it("does not contradict the self-hosted preferred chunk size", () => {
        const result = checkUnsuitableValues({
            ...DEFAULT_SETTINGS,
            ...PREFERRED_SETTING_SELF_HOSTED,
            couchDB_URI: "https://couchdb.example.test/database",
        });

        expect(result.rules.customChunkSize).toBeUndefined();
    });

    it("does not apply the CouchDB chunk-size recommendation to Object Storage", () => {
        const result = checkUnsuitableValues({
            ...DEFAULT_SETTINGS,
            ...PREFERRED_JOURNAL_SYNC,
            remoteType: REMOTE_MINIO,
        });

        expect(result.rules.customChunkSize).toBeUndefined();
    });

    it.each([0, 20, 60])("does not recommend a chunk-size change for CouchDB value %s", (customChunkSize) => {
        const result = checkUnsuitableValues({
            ...DEFAULT_SETTINGS,
            remoteType: REMOTE_COUCHDB,
            chunkSplitterVersion: "v3-rabin-karp",
            customChunkSize,
            couchDB_URI: "https://couchdb.example.test/database",
        });

        expect(DoctorRegulation.rules.customChunkSize).toBeUndefined();
        expect(result.rules.customChunkSize).toBeUndefined();
    });

    it.each([
        ["0.24.30", DoctorRegulationV0_24_30],
        ["1.0.33", DoctorRegulationV1_0_33],
    ])("retains the historical %s chunk-size recommendation for callers using that regulation", (_version, regulation) => {
        const settings = {
            ...DEFAULT_SETTINGS,
            remoteType: REMOTE_COUCHDB,
            chunkSplitterVersion: "v3-rabin-karp",
            customChunkSize: 20,
            couchDB_URI: "https://couchdb.example.test/database",
        };

        expect(regulation.rules.customChunkSize).toMatchObject({ value: 60 });
        expect(checkUnsuitableValues(settings, regulation).rules.customChunkSize).toBeDefined();
    });

    it("withdraws the chunk-size recommendation while retaining the consultation revision", () => {
        const settings = {
            ...NEW_VAULT_SETTINGS,
            customChunkSize: 20,
            couchDB_URI: "https://couchdb.example.test/database",
        };

        expect(DoctorRegulation.version).toBe("1.0.33");
        expect(checkUnsuitableValues(settings).version).toBe("1.0.33");
        expect(checkUnsuitableValues(settings).rules.customChunkSize).toBeUndefined();
    });

    it.each([false, true])("preserves the previous dismissal unless a rescan is forced (%s)", async (forceRescan) => {
        const settings = {
            ...NEW_VAULT_SETTINGS,
            encrypt: true,
            usePathObfuscation: true,
            encryptInternalMetadata: false,
            customChunkSize: 20,
            doctorProcessedVersion: "1.0.33",
        };
        const confirm = {
            askSelectStringDialogue: vi.fn(async (_message: string, options: string[]) => options[0]),
            askYesNoDialog: vi.fn(),
        };

        const result = await performDoctorConsultation(
            { confirm: confirm as never, translate: ((key: string) => key) as never },
            settings,
            {
                localRebuild: RebuildOptions.AutomaticAcceptable,
                remoteRebuild: RebuildOptions.AutomaticAcceptable,
                forceRescan,
            }
        );

        expect(confirm.askSelectStringDialogue).toHaveBeenCalledTimes(forceRescan ? 2 : 0);
        expect(result.settings.encryptInternalMetadata).toBe(forceRescan);
        expect(result.settings.customChunkSize).toBe(20);
        expect(result.settings.doctorProcessedVersion).toBe("1.0.33");
        expect(result.isModified).toBe(forceRescan);
        expect(result.shouldRebuild).toBe(false);
        expect(result.shouldRebuildLocal).toBe(false);
    });

    it("does not apply the CouchDB chunk-size recommendation to P2P", () => {
        const result = checkUnsuitableValues({
            ...DEFAULT_SETTINGS,
            remoteType: REMOTE_P2P,
            chunkSplitterVersion: "v3-rabin-karp",
            customChunkSize: 20,
        });

        expect(result.rules.customChunkSize).toBeUndefined();
    });

    it.each([
        {
            remoteType: REMOTE_COUCHDB,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: false,
            recommended: true,
        },
        {
            remoteType: REMOTE_COUCHDB,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: true,
            recommended: false,
        },
        {
            remoteType: REMOTE_COUCHDB,
            encrypt: false,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: false,
            recommended: false,
        },
        {
            remoteType: REMOTE_COUCHDB,
            encrypt: true,
            usePathObfuscation: false,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: false,
            recommended: false,
        },
        {
            remoteType: REMOTE_COUCHDB,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V1,
            encryptInternalMetadata: false,
            recommended: false,
        },
        {
            remoteType: REMOTE_MINIO,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: false,
            recommended: false,
        },
        {
            remoteType: REMOTE_P2P,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V2,
            encryptInternalMetadata: false,
            recommended: false,
        },
    ])("recommends internal Metadata encryption only when its prerequisites hold: %j", (condition) => {
        const { recommended, ...settings } = condition;
        const result = checkUnsuitableValues({ ...NEW_VAULT_SETTINGS, ...settings });
        expect(Boolean(result.rules.encryptInternalMetadata)).toBe(recommended);
    });

    it("uses the translator supplied by the host", async () => {
        const translate = vi.fn((key: string) => `translated:${key}`);
        const settings = {
            ...DEFAULT_SETTINGS,
            customChunkSize: 60,
            handleFilenameCaseSensitive: false,
            usePluginSyncV2: true,
        };

        const result = await performDoctorConsultation(
            {
                confirm: {} as never,
                translate,
            },
            settings,
            {
                localRebuild: RebuildOptions.ConfirmIfRequired,
                remoteRebuild: RebuildOptions.ConfirmIfRequired,
                forceRescan: true,
            }
        );

        expect(result.isModified).toBe(false);
        expect(translate).toHaveBeenCalledWith("Doctor.Message.NoIssues");
    });

    it("applies an accepted Metadata recommendation without scheduling a rebuild", async () => {
        const settings = {
            ...NEW_VAULT_SETTINGS,
            encrypt: true,
            usePathObfuscation: true,
            encryptInternalMetadata: false,
            customChunkSize: 60,
            doctorProcessedVersion: "1.0.0",
        };
        const confirm = {
            askSelectStringDialogue: vi.fn(async (_message: string, options: string[]) => options[0]),
            askYesNoDialog: vi.fn(),
        };
        const result = await performDoctorConsultation(
            { confirm: confirm as never, translate: ((key: string) => key) as never },
            settings,
            { localRebuild: RebuildOptions.AutomaticAcceptable, remoteRebuild: RebuildOptions.AutomaticAcceptable }
        );
        expect(confirm.askSelectStringDialogue.mock.calls[1][1][0]).toBe(
            "Enable without rebuilding — update every other device first"
        );
        expect(result.settings.encryptInternalMetadata).toBe(true);
        expect(result.settings.doctorProcessedVersion).toBe("1.0.33");
        expect(result.shouldRebuild).toBe(false);
        expect(result.shouldRebuildLocal).toBe(false);
        expect(confirm.askYesNoDialog).not.toHaveBeenCalled();
    });

    it("leaves the new recommendation available after accepting E2EE V2", async () => {
        const settings = {
            ...NEW_VAULT_SETTINGS,
            encrypt: true,
            usePathObfuscation: true,
            E2EEAlgorithm: E2EEAlgorithms.V1,
            encryptInternalMetadata: false,
            customChunkSize: 60,
            doctorProcessedVersion: "1.0.0",
        };
        const confirm = {
            askSelectStringDialogue: vi.fn(async (_message: string, options: string[]) => options[0]),
            askYesNoDialog: vi.fn(),
        };
        const env = { confirm: confirm as never, translate: ((key: string) => key) as never };
        const options = {
            localRebuild: RebuildOptions.AutomaticAcceptable,
            remoteRebuild: RebuildOptions.AutomaticAcceptable,
        };
        const first = await performDoctorConsultation(env, settings, options);
        expect(first.settings.E2EEAlgorithm).toBe(E2EEAlgorithms.V2);
        expect(first.settings.encryptInternalMetadata).toBe(false);
        expect(first.settings.doctorProcessedVersion).toBe("1.0.0");
        const second = await performDoctorConsultation(env, first.settings, options);
        expect(second.settings.encryptInternalMetadata).toBe(true);
    });
});
