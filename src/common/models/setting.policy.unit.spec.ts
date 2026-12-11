import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "./setting.const.defaults";
import {
    createMarkdownSettings,
    mergeMarkdownSettings,
    prepareAcceptedSetupSettings,
    prepareSettingsForPersistence,
} from "./setting.policy";
import type { ObsidianLiveSyncSettings } from "./setting.type";

function settings(): ObsidianLiveSyncSettings {
    return {
        ...DEFAULT_SETTINGS,
        accessKey: "synthetic-access-key",
        secretKey: "synthetic-secret-key",
        jwtKey: "synthetic-jwt-key",
        couchDB_CustomHeaders: "Authorization: synthetic-couch-token",
        bucketCustomHeaders: "Authorization: synthetic-bucket-token",
        P2P_passphrase: "synthetic-p2p-passphrase",
        P2P_turnCredential: "synthetic-turn-credential",
        encryptedCouchDBConnection: "synthetic-encrypted-connection",
        additionalSuffixOfDatabaseName: "local-suffix",
        remoteConfigurations: {
            inactive: {
                id: "inactive",
                name: "Inactive",
                uri: "sls+s3://synthetic-access:synthetic-secret@synthetic.invalid/",
                isEncrypted: false,
            },
        },
        activeConfigurationId: "inactive",
    };
}

function profilesWithSpecialIds(): ObsidianLiveSyncSettings["remoteConfigurations"] {
    return JSON.parse(
        JSON.stringify(
            ["__proto__", "constructor", "prototype"].reduce(
                (profiles, id) => ({
                    ...profiles,
                    [id]: {
                        id,
                        name: `Synthetic ${id}`,
                        uri: `sls+s3://synthetic-access:synthetic-secret@synthetic.invalid/${id}`,
                        isEncrypted: false,
                    },
                }),
                {}
            )
        )
    );
}

describe("settings property policy", () => {
    it("applies only the declared setup rules to a clone of the accepted input", () => {
        const original = {
            ...({
                configPassphraseStore: "LOCALSTORAGE",
                additionalSuffixOfDatabaseName: "sender-db",
                useIndexedDBAdapter: false,
                deviceAndVaultName: "sender-vault",
                P2P_DevicePeerName: "sender-peer",
                encryptedCouchDBConnection: "synthetic-wrapper",
                showVerboseLog: true,
                writeLogToTheFile: true,
                isConfigured: true,
                usePluginSync: true,
                syncInternalFiles: false,
                doctorProcessedVersion: "sender-doctor",
                liveSync: false,
                batchSaveMinimumDelay: 0,
                displayLanguage: "",
                remoteConfigurations: profilesWithSpecialIds(),
            } satisfies Partial<ObsidianLiveSyncSettings>),
            unknownSettings: { values: [false, 0, "", undefined] },
        };
        const before = structuredClone(original);

        const { settings, changes } = prepareAcceptedSetupSettings(original, { importsCredentials: true });

        expect(original).toEqual(before);
        expect(settings).toEqual({
            usePluginSync: false,
            syncInternalFiles: false,
            doctorProcessedVersion: DEFAULT_SETTINGS.doctorProcessedVersion,
            writeCredentialsForSettingSync: false,
            liveSync: false,
            batchSaveMinimumDelay: 0,
            displayLanguage: "",
            remoteConfigurations: original.remoteConfigurations,
            unknownSettings: original.unknownSettings,
        });
        expect(settings.remoteConfigurations?.constructor).not.toBe(original.remoteConfigurations.constructor);
        expect((settings as typeof original).unknownSettings.values).not.toBe(original.unknownSettings.values);
        expect(changes).toHaveLength(12);
        expect(changes).toEqual(
            expect.arrayContaining([
                { key: "configPassphraseStore", action: "omit", reason: "LocalOnly" },
                { key: "additionalSuffixOfDatabaseName", action: "omit", reason: "LocalOnly" },
                { key: "useIndexedDBAdapter", action: "omit", reason: "LocalOnly" },
                { key: "deviceAndVaultName", action: "omit", reason: "LocalOnly" },
                { key: "P2P_DevicePeerName", action: "omit", reason: "LocalOnly" },
                { key: "encryptedCouchDBConnection", action: "omit", reason: "LocalOnly" },
                { key: "showVerboseLog", action: "omit", reason: "LocalOnly" },
                { key: "writeLogToTheFile", action: "omit", reason: "LocalOnly" },
                { key: "isConfigured", action: "omit", reason: "Reservation" },
                { key: "usePluginSync", action: "set", reason: "Safety" },
                { key: "doctorProcessedVersion", action: "set", reason: "SchemaDefault" },
                { key: "writeCredentialsForSettingSync", action: "set", reason: "Safety" },
            ])
        );
        expect(changes.every((change) => Object.keys(change).length === 3)).toBe(true);
    });

    it("preserves the destination's credential write permission during a credential-free setup import", () => {
        const { settings, changes } = prepareAcceptedSetupSettings(
            { displayLanguage: "ja", writeCredentialsForSettingSync: true },
            { importsCredentials: false }
        );

        expect(settings).toEqual({
            displayLanguage: "ja",
            usePluginSync: false,
            syncInternalFiles: false,
            doctorProcessedVersion: DEFAULT_SETTINGS.doctorProcessedVersion,
        });
        expect(changes).toContainEqual({ key: "writeCredentialsForSettingSync", action: "omit", reason: "LocalOnly" });
        expect(prepareAcceptedSetupSettings(settings, { importsCredentials: false }).changes).toEqual([]);
    });

    it("applies the connection sharing option to Markdown settings", () => {
        const original = settings();
        const output = createMarkdownSettings(original, false);
        for (const key of [
            "accessKey",
            "secretKey",
            "jwtKey",
            "couchDB_CustomHeaders",
            "bucketCustomHeaders",
            "P2P_passphrase",
            "P2P_turnCredential",
            "remoteConfigurations",
            "activeConfigurationId",
        ]) {
            expect(output).not.toHaveProperty(key);
        }
        expect(output).not.toHaveProperty("encryptedCouchDBConnection");
        expect(output).not.toHaveProperty("additionalSuffixOfDatabaseName");
        expect(original.secretKey).toBe("synthetic-secret-key");
        expect(original.remoteConfigurations.inactive.uri).toContain("synthetic-secret");
    });

    it.each([false, true])("shares the plaintext acceptance choice regardless of credential sharing (%s)", (includeCredentials) => {
        const original = { ...settings(), acceptUnencryptedContent: true };
        const exported = createMarkdownSettings(original, includeCredentials);

        expect(exported.acceptUnencryptedContent).toBe(true);
    });

    it("preserves a saved plaintext acceptance choice when a partial Markdown import omits it", () => {
        const current = { ...settings(), acceptUnencryptedContent: true };
        const merged = mergeMarkdownSettings({ periodicReplicationInterval: 123 }, current);

        expect(merged.acceptUnencryptedContent).toBe(true);
    });

    it("normalises invalid plaintext acceptance values in Markdown imports and persistence", () => {
        const current = { ...settings(), acceptUnencryptedContent: true };
        const merged = mergeMarkdownSettings(
            { acceptUnencryptedContent: "true" } as unknown as Partial<ObsidianLiveSyncSettings>,
            current
        );
        const persisted = prepareSettingsForPersistence({
            ...DEFAULT_SETTINGS,
            acceptUnencryptedContent: "true",
        } as unknown as ObsidianLiveSyncSettings);

        expect(merged.acceptUnencryptedContent).toBe(false);
        expect(persisted.acceptUnencryptedContent).toBe(false);
    });

    it("includes shared connection values and known properties", () => {
        const original = { ...settings(), unexpectedCredential: "synthetic-unknown-secret" };
        const output = createMarkdownSettings(original, true);
        expect(output.accessKey).toBe(original.accessKey);
        expect(output.secretKey).toBe(original.secretKey);
        expect(output.remoteConfigurations).toEqual(original.remoteConfigurations);
        expect(output.remoteConfigurations).not.toBe(original.remoteConfigurations);
        expect(output).not.toHaveProperty("encryptedCouchDBConnection");
        expect(output).not.toHaveProperty("unexpectedCredential");
    });

    it("shares path identity settings under the existing credential-sharing option", () => {
        const original = { ...settings(), idDerivationVersion: 1 as const, pathNormalizationVersion: 1 as const };
        const withoutCredentials = createMarkdownSettings(original, false);
        const withCredentials = createMarkdownSettings(original, true);

        expect(withoutCredentials).not.toHaveProperty("idDerivationVersion");
        expect(withoutCredentials).not.toHaveProperty("pathNormalizationVersion");
        expect(withCredentials).toMatchObject({ idDerivationVersion: 1, pathNormalizationVersion: 1 });
    });

    it.each([false, true])("exports and imports an explicit LiveSync batching choice of %s", (value) => {
        const original = { ...settings(), batchSaveInLiveSync: value };
        const exported = createMarkdownSettings(original, false);
        const imported = mergeMarkdownSettings(exported, settings());

        expect(exported.batchSaveInLiveSync).toBe(value);
        expect(imported.batchSaveInLiveSync).toBe(value);
    });

    it.each([false, true])("keeps strict startup content checks local and persisted when set to %s", (value) => {
        const original = { ...settings(), strictContentCheckOnStartup: value };
        const exported = createMarkdownSettings(original);
        const imported = mergeMarkdownSettings(exported, original);
        const persisted = prepareSettingsForPersistence({ ...DEFAULT_SETTINGS, strictContentCheckOnStartup: value });

        expect(exported).not.toHaveProperty("strictContentCheckOnStartup");
        expect(imported).toHaveProperty("strictContentCheckOnStartup", value);
        expect(persisted).toHaveProperty("strictContentCheckOnStartup", value);
    });

    it("does not infer LiveSync batching when importing legacy batch-save settings", () => {
        const current = { ...settings(), batchSaveInLiveSync: false };
        const imported = mergeMarkdownSettings({ liveSync: true, batchSave: true }, current);

        expect(imported.batchSave).toBe(true);
        expect(imported.batchSaveInLiveSync).toBe(false);
    });

    it("retains named profile IDs when connection sharing is enabled", () => {
        const original = { ...settings(), remoteConfigurations: profilesWithSpecialIds() };
        const output = createMarkdownSettings(original, true);
        expect(JSON.parse(JSON.stringify(output.remoteConfigurations))).toEqual(original.remoteConfigurations);
        expect(Object.getPrototypeOf(output.remoteConfigurations)).toBe(Object.prototype);
        for (const id of Object.keys(original.remoteConfigurations)) {
            expect(output.remoteConfigurations![id]).not.toBe(original.remoteConfigurations[id]);
        }
    });

    it.each([false, true])(
        "retains named profile IDs when importing with connection sharing %s",
        (includeCredentials) => {
            const original = { ...settings(), remoteConfigurations: profilesWithSpecialIds() };
            const incoming: Pick<ObsidianLiveSyncSettings, "writeCredentialsForSettingSync" | "remoteConfigurations"> =
                {
                    writeCredentialsForSettingSync: includeCredentials,
                    remoteConfigurations: includeCredentials ? profilesWithSpecialIds() : {},
                };
            const output = mergeMarkdownSettings(incoming, original);
            expect(JSON.parse(JSON.stringify(output.remoteConfigurations))).toEqual(original.remoteConfigurations);
            expect(Object.getPrototypeOf(output.remoteConfigurations)).toBe(Object.prototype);
            for (const id of Object.keys(original.remoteConfigurations)) {
                const source = includeCredentials ? incoming.remoteConfigurations : original.remoteConfigurations;
                expect(output.remoteConfigurations[id]).not.toBe(source[id]);
            }
        }
    );

    it("retains local connections while applying ordinary settings", () => {
        const original = settings();
        const merged = mergeMarkdownSettings(
            {
                writeCredentialsForSettingSync: false,
                periodicReplicationInterval: 123,
                secretKey: "synthetic-incoming-key",
                remoteConfigurations: {},
            },
            original
        );
        expect(merged.periodicReplicationInterval).toBe(123);
        expect(merged.secretKey).toBe(original.secretKey);
        expect(merged.jwtKey).toBe(original.jwtKey);
        expect(merged.bucketCustomHeaders).toBe(original.bucketCustomHeaders);
        expect(merged.remoteConfigurations).toEqual(original.remoteConfigurations);
        expect(merged.remoteConfigurations).not.toBe(original.remoteConfigurations);
        expect(merged.activeConfigurationId).toBe(original.activeConfigurationId);
        expect(merged.additionalSuffixOfDatabaseName).toBe(original.additionalSuffixOfDatabaseName);
    });

    it("imports shared connection settings and retains device-local values", () => {
        const original = settings();
        const merged = mergeMarkdownSettings(
            {
                writeCredentialsForSettingSync: true,
                accessKey: "synthetic-shared-access",
                secretKey: "synthetic-shared-secret",
                additionalSuffixOfDatabaseName: "synthetic-incoming-suffix",
            },
            original
        );
        expect(merged.accessKey).toBe("synthetic-shared-access");
        expect(merged.secretKey).toBe("synthetic-shared-secret");
        expect(merged.additionalSuffixOfDatabaseName).toBe(original.additionalSuffixOfDatabaseName);
    });

    it("requires prepared settings before persistence", () => {
        expect(() => prepareSettingsForPersistence(settings())).toThrow("not prepared for persistence");
    });

    it("persists the LiveSync batching choice with connection credentials cleared", () => {
        const persisted = prepareSettingsForPersistence({ ...DEFAULT_SETTINGS, batchSaveInLiveSync: true });

        expect(persisted.batchSaveInLiveSync).toBe(true);
        expect(persisted.couchDB_PASSWORD).toBe("");
        expect(persisted.secretKey).toBe("");
    });
});
