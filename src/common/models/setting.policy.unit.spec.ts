import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "./setting.const.defaults";
import { prepareSettingsForLoad } from "./setting.lifecycle";
import { CURRENT_SETTING_VERSION, SETTING_VERSION_SUPPORT_CASE_INSENSITIVE } from "./setting.const";
import { createMarkdownSettings, mergeMarkdownSettings, prepareSettingsForPersistence } from "./setting.policy";
import type { ObsidianLiveSyncSettings } from "./setting.type";
import { constructCustomRegExpList, getFileRegExp, splitCustomRegExpList } from "../utils";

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
    it.each(["^Private Notes/", '(?:LSRLV2){0})["^Private Notes/","!!^temp file$"]'])(
        "preserves the stored file list and schema through Markdown settings: %s",
        (value) => {
            const original = {
                ...settings(),
                syncOnlyRegEx: value as ObsidianLiveSyncSettings["syncOnlyRegEx"],
            };
            const merged = mergeMarkdownSettings(createMarkdownSettings(original, false), DEFAULT_SETTINGS);

            expect(merged.settingVersion).toBe(original.settingVersion);
            expect(merged.syncOnlyRegEx).toBe(
                constructCustomRegExpList(splitCustomRegExpList(original.syncOnlyRegEx, "|[]|"), "|[]|")
            );
            expect(original.syncOnlyRegEx).toBe(value);
            const [pattern] = getFileRegExp(merged, "syncOnlyRegEx");
            expect(pattern.test("Private Notes/a.md")).toBe(true);
            expect(pattern.test("PrivateNotes/a.md")).toBe(false);
        }
    );

    it.each([SETTING_VERSION_SUPPORT_CASE_INSENSITIVE, CURRENT_SETTING_VERSION + 1])(
        "declares at least the required schema when writing new-format file lists from schema %s",
        (settingVersion) => {
            const original = {
                ...DEFAULT_SETTINGS,
                settingVersion,
                syncOnlyRegEx: '(?:LSRLV2){0})["^Private Notes/"]' as ObsidianLiveSyncSettings["syncOnlyRegEx"],
            };
            const requiredVersion = Math.max(settingVersion, CURRENT_SETTING_VERSION);

            expect(createMarkdownSettings(original, false).settingVersion).toBe(requiredVersion);
            expect(original.settingVersion).toBe(settingVersion);
            expect(prepareSettingsForPersistence({ ...original }).settingVersion).toBe(requiredVersion);
        }
    );

    it("keeps a default-equivalent Vault unconfigured after a settings Markdown round trip", () => {
        const original = {
            settingVersion: CURRENT_SETTING_VERSION,
            syncInternalFilesIgnorePatterns: DEFAULT_SETTINGS.syncInternalFilesIgnorePatterns,
        };
        const exported = JSON.parse(JSON.stringify(createMarkdownSettings(original, false)));
        const merged = mergeMarkdownSettings(exported, DEFAULT_SETTINGS);

        expect(prepareSettingsForLoad(merged).settings.isConfigured).toBe(false);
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

    it.each([false, true])(
        "shares the plaintext acceptance choice regardless of credential sharing (%s)",
        (includeCredentials) => {
            const original = { ...settings(), acceptUnencryptedContent: true };
            const exported = createMarkdownSettings(original, includeCredentials);

            expect(exported.acceptUnencryptedContent).toBe(true);
        }
    );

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
