import { describe, expect, it } from "vitest";
import {
    CURRENT_SETTING_VERSION,
    DEFAULT_SETTINGS,
    NEW_VAULT_SETTINGS,
    PREFERRED_JOURNAL_SYNC,
    PREFERRED_SETTING_CLOUDANT,
    PREFERRED_SETTING_SELF_HOSTED,
    SETTING_VERSION_SUPPORT_CASE_INSENSITIVE,
    SETTINGS_SCHEMA_DEFAULTS,
    TweakValuesShouldMatchedTemplate,
    TweakValuesRecommendedTemplate,
    createNewVaultSettings,
} from "../types";
import { IncompatibleChangesInSpecificPattern } from "./tweak.definition";
import { prepareSettingsForLoad, SettingsMigrationReviewCodes } from "./setting.lifecycle";
import type { ObsidianLiveSyncSettings } from "./setting.type";
import { getFileRegExp } from "../utils";

describe("prepareSettingsForLoad", () => {
    it("defaults headers-only CouchDB cache compatibility off and preserves stored choices", () => {
        expect(prepareSettingsForLoad(undefined).settings).toHaveProperty("useCouchDBCacheControlHeadersOnly", false);
        expect(prepareSettingsForLoad({ liveSync: true }).settings).toHaveProperty(
            "useCouchDBCacheControlHeadersOnly",
            false
        );
        for (const value of [false, true]) {
            const first = prepareSettingsForLoad({ liveSync: true, useCouchDBCacheControlHeadersOnly: value });
            expect(first.settings).toHaveProperty("useCouchDBCacheControlHeadersOnly", value);
            expect(prepareSettingsForLoad(first.settings).settings).toHaveProperty(
                "useCouchDBCacheControlHeadersOnly",
                value
            );
        }
    });

    it("normalises omitted and invalid plaintext acceptance while preserving explicit choices", () => {
        const complete = {
            ...DEFAULT_SETTINGS,
            settingVersion: CURRENT_SETTING_VERSION,
            isConfigured: true,
            handleFilenameCaseSensitive: false,
        };
        const missingSettings = { ...complete };
        delete (missingSettings as Partial<ObsidianLiveSyncSettings>).acceptUnencryptedContent;
        const missing = prepareSettingsForLoad(missingSettings);
        const invalid = prepareSettingsForLoad({
            ...complete,
            acceptUnencryptedContent: "true",
        } as unknown as Partial<ObsidianLiveSyncSettings>);
        const enabled = prepareSettingsForLoad({ ...complete, acceptUnencryptedContent: true });

        expect(missing.settings.acceptUnencryptedContent).toBe(false);
        expect(missing.changed).toBe(true);
        expect(invalid.settings.acceptUnencryptedContent).toBe(false);
        expect(invalid.changed).toBe(true);
        expect(enabled.settings.acceptUnencryptedContent).toBe(true);
        expect(enabled.changed).toBe(false);
        expect(prepareSettingsForLoad(missing.settings).changed).toBe(false);
    });

    it("enables internal Metadata protection only for genuinely new settings", () => {
        expect(prepareSettingsForLoad(undefined).settings.encryptInternalMetadata).toBe(true);
        const existing = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            liveSync: true,
        });
        expect(existing.settings.encryptInternalMetadata).toBe(false);
        expect(existing.changed).toBe(true);
        expect(prepareSettingsForLoad(existing.settings).changed).toBe(false);
    });

    it("uses an independent copy of the new-Vault defaults for a blank store", () => {
        const prepared = prepareSettingsForLoad(undefined);

        expect(prepared.isNewVault).toBe(true);
        expect(prepared.changed).toBe(false);
        expect(prepared.settings.batchSaveInLiveSync).toBe(false);
        expect(prepared.settings).toEqual(NEW_VAULT_SETTINGS);
        expect(prepared.settings).not.toBe(NEW_VAULT_SETTINGS);
        expect(prepared.settings.remoteConfigurations).not.toBe(NEW_VAULT_SETTINGS.remoteConfigurations);
    });

    it("creates independently mutable new-Vault settings", () => {
        const first = createNewVaultSettings();
        const second = createNewVaultSettings();

        first.remoteConfigurations.example = {
            id: "example",
            name: "Example",
            uri: "sls+http://localhost/",
            isEncrypted: false,
        };

        expect(second.remoteConfigurations).toEqual({});
        expect(NEW_VAULT_SETTINGS.remoteConfigurations).toEqual({});
    });

    it("completes legacy settings while preserving explicit synchronisation choices", () => {
        const legacy: Partial<ObsidianLiveSyncSettings> = {
            liveSync: true,
            syncOnSave: false,
            syncOnEditorSave: true,
            syncOnStart: false,
            syncOnFileOpen: true,
            syncAfterMerge: false,
            periodicReplication: true,
        };

        const prepared = prepareSettingsForLoad(legacy);

        expect(prepared.sourceVersion).toBe(0);
        expect(prepared.targetVersion).toBe(CURRENT_SETTING_VERSION);
        expect(prepared.changed).toBe(true);
        expect(prepared.settings).toMatchObject(legacy);
        expect(prepared.settings.lessInformationInLog).toBe(SETTINGS_SCHEMA_DEFAULTS.lessInformationInLog);
        expect(prepared.settings.allowSleepDuringSynchronisation).toBe(false);
        expect(prepared.settings.allowSleepDuringSynchronisationOnDesktop).toBe(true);
    });

    it("migrates the five file pattern lists once without stripping expression text", () => {
        const legacy: Partial<ObsidianLiveSyncSettings> = {
            settingVersion: 10,
            isConfigured: true,
            handleFilenameCaseSensitive: true,
            syncOnlyRegEx: "^Private Notes/|[]||[]|^Second\\x20Folder/" as ObsidianLiveSyncSettings["syncOnlyRegEx"],
            syncIgnoreRegEx: " |[]| " as ObsidianLiveSyncSettings["syncIgnoreRegEx"],
            syncInternalFilesIgnorePatterns:
                " ^\\.obsidian/Private Notes/, !! ^other" as ObsidianLiveSyncSettings["syncInternalFilesIgnorePatterns"],
            syncInternalFilesTargetPatterns:
                "^\\.obsidian/Private Notes/" as ObsidianLiveSyncSettings["syncInternalFilesTargetPatterns"],
            syncInternalFileOverwritePatterns:
                "^\\.obsidian/Private Notes/" as ObsidianLiveSyncSettings["syncInternalFileOverwritePatterns"],
        };
        const first = prepareSettingsForLoad(legacy);

        expect(first.sourceVersion).toBe(10);
        expect(first.targetVersion).toBeGreaterThan(first.sourceVersion);
        expect(first.changed).toBe(true);
        expect(first.settings.handleFilenameCaseSensitive).toBe(true);
        expect(first.settings.syncOnlyRegEx).toBe(
            "(?:LSRLV2){0})" + JSON.stringify(["^Private Notes/", "^Second\\x20Folder/"])
        );
        expect(first.settings.syncIgnoreRegEx).toBe('(?:LSRLV2){0})[" "," "]');
        expect(first.settings.syncInternalFilesIgnorePatterns).toBe(
            "(?:LSRLV2){0})" + JSON.stringify([" ^\\.obsidian/Private Notes/", " !! ^other"])
        );
        for (const key of ["syncInternalFilesTargetPatterns", "syncInternalFileOverwritePatterns"] as const) {
            expect(first.settings[key]).toBe("(?:LSRLV2){0})" + JSON.stringify(["^\\.obsidian/Private Notes/"]));
            const [pattern] = getFileRegExp(first.settings, key);
            expect(pattern.test(".obsidian/Private Notes/config.json")).toBe(true);
            expect(pattern.test(".obsidian/PrivateNotes/config.json")).toBe(false);
        }
        expect(getFileRegExp(first.settings, "syncIgnoreRegEx")).toEqual([]);
        expect(getFileRegExp(first.settings, "syncOnlyRegEx")[1].test("Second Folder/a.md")).toBe(true);
        expect(prepareSettingsForLoad(first.settings)).toMatchObject({ changed: false, settings: first.settings });
        expect(legacy.syncOnlyRegEx).toBe("^Private Notes/|[]||[]|^Second\\x20Folder/");
    });

    it("normalises legacy file lists that were saved under the current schema", () => {
        const pattern = "^Private Notes/" as ObsidianLiveSyncSettings["syncIgnoreRegEx"];
        const stored = { ...DEFAULT_SETTINGS, isConfigured: true, syncIgnoreRegEx: pattern };
        const prepared = prepareSettingsForLoad(stored);

        expect(prepared.settings.settingVersion).toBe(CURRENT_SETTING_VERSION);
        expect(prepared.settings.syncIgnoreRegEx).toBe('(?:LSRLV2){0})["^Private Notes/"]');
        expect(prepared.changed).toBe(true);
        expect(prepareSettingsForLoad(prepared.settings).changed).toBe(false);
        expect(stored.syncIgnoreRegEx).toBe(pattern);
    });

    it("does not infer LiveSync batching from the legacy batch-save preference", () => {
        const prepared = prepareSettingsForLoad({
            liveSync: true,
            batchSave: true,
        });

        expect(prepared.settings.batchSave).toBe(true);
        expect(prepared.settings.batchSaveInLiveSync).toBe(false);
    });

    it("preserves an explicit LiveSync batching choice across repeated loads", () => {
        const first = prepareSettingsForLoad({
            liveSync: true,
            batchSave: true,
            batchSaveInLiveSync: true,
        });
        const second = prepareSettingsForLoad(first.settings);

        expect(first.settings.batchSaveInLiveSync).toBe(true);
        expect(second.settings.batchSaveInLiveSync).toBe(true);
        expect(second.changed).toBe(false);
        expect(second.settings).toEqual(first.settings);
    });

    it("defaults strict startup content checks off and preserves explicit stored choices", () => {
        expect(prepareSettingsForLoad(undefined).settings).toHaveProperty("strictContentCheckOnStartup", false);
        expect(
            prepareSettingsForLoad({ settingVersion: CURRENT_SETTING_VERSION, liveSync: true }).settings
        ).toHaveProperty("strictContentCheckOnStartup", false);

        for (const value of [false, true]) {
            const prepared = prepareSettingsForLoad({
                settingVersion: CURRENT_SETTING_VERSION,
                liveSync: true,
                strictContentCheckOnStartup: value,
            });
            expect(prepared.settings).toHaveProperty("strictContentCheckOnStartup", value);
        }
    });

    it("adds P2P transport compatibility defaults when stored settings predate them", () => {
        const prepared = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            liveSync: true,
        });

        expect(prepared.settings.P2P_maxWirePayloadBytes).toBe(15 * 1024);
        expect(prepared.settings.P2P_connectionPath).toBe("automatic");
    });

    it("is idempotent after the current schema has been applied", () => {
        const first = prepareSettingsForLoad({
            liveSync: true,
            handleFilenameCaseSensitive: false,
        });
        const second = prepareSettingsForLoad(first.settings);

        expect(second.sourceVersion).toBe(CURRENT_SETTING_VERSION);
        expect(second.targetVersion).toBe(CURRENT_SETTING_VERSION);
        expect(second.changed).toBe(false);
        expect(second.requiresSyncReview).toBe(false);
        expect(second.settings).toEqual(first.settings);
    });

    it("reports a legacy pending update as requiring synchronisation review", () => {
        const prepared = prepareSettingsForLoad({
            versionUpFlash: "Review this update before synchronising.",
        });

        expect(prepared.requiresSyncReview).toBe(true);
        expect(prepared.reviewReasons).toContainEqual({
            code: SettingsMigrationReviewCodes.LegacyUpdatePending,
            fromVersion: 0,
            toVersion: SETTING_VERSION_SUPPORT_CASE_INSENSITIVE,
        });
    });

    it("does not downgrade settings written by a newer schema", () => {
        const futureVersion = CURRENT_SETTING_VERSION + 1;
        const prepared = prepareSettingsForLoad({
            settingVersion: futureVersion,
            liveSync: true,
        });

        expect(prepared.targetVersion).toBe(futureVersion);
        expect(prepared.settings.settingVersion).toBe(futureVersion);
        expect(prepared.settings.liveSync).toBe(true);
        expect(prepared.changed).toBe(false);
        expect(prepared.isFromFutureSchema).toBe(true);
        expect(prepared.reviewReasons[0]?.code).toBe(SettingsMigrationReviewCodes.FutureSchema);
    });

    it("retains DEFAULT_SETTINGS as the conservative fallback compatibility name", () => {
        expect(DEFAULT_SETTINGS).toBe(SETTINGS_SCHEMA_DEFAULTS);
        expect(NEW_VAULT_SETTINGS).not.toBe(SETTINGS_SCHEMA_DEFAULTS);
        expect(SETTINGS_SCHEMA_DEFAULTS.doNotUseFixedRevisionForChunks).toBe(true);
        expect(NEW_VAULT_SETTINGS.doNotUseFixedRevisionForChunks).toBe(true);
        expect(SETTINGS_SCHEMA_DEFAULTS.usePluginSyncV2).toBe(false);
        expect(NEW_VAULT_SETTINGS.usePluginSyncV2).toBe(true);
        expect(SETTINGS_SCHEMA_DEFAULTS.handleFilenameCaseSensitive).toBeUndefined();
        expect(NEW_VAULT_SETTINGS.handleFilenameCaseSensitive).toBe(false);
        expect(SETTINGS_SCHEMA_DEFAULTS.allowSleepDuringSynchronisation).toBe(false);
        expect(SETTINGS_SCHEMA_DEFAULTS.allowSleepDuringSynchronisationOnDesktop).toBe(true);
    });

    it("keeps the new-Vault differences from stored-setting fallbacks explicit and bounded", () => {
        const differingKeys = Object.keys(SETTINGS_SCHEMA_DEFAULTS)
            .filter(
                (key) =>
                    JSON.stringify(SETTINGS_SCHEMA_DEFAULTS[key as keyof ObsidianLiveSyncSettings]) !==
                    JSON.stringify(NEW_VAULT_SETTINGS[key as keyof ObsidianLiveSyncSettings])
            )
            .sort();
        const deliberatelyUnsetKeys = Object.keys(NEW_VAULT_SETTINGS)
            .filter((key) => NEW_VAULT_SETTINGS[key as keyof ObsidianLiveSyncSettings] === undefined)
            .sort();

        expect(differingKeys).toEqual(["encryptInternalMetadata", "handleFilenameCaseSensitive", "usePluginSyncV2"]);
        expect(deliberatelyUnsetKeys).toEqual(["autoAcceptCompatibleTweak", "isConfigured", "tweakModified"]);
    });

    it("uses one chunk-size recommendation for new setups while retaining remote-specific tuning", () => {
        expect(SETTINGS_SCHEMA_DEFAULTS.customChunkSize).toBe(0);
        expect(NEW_VAULT_SETTINGS.customChunkSize).toBe(0);
        expect(PREFERRED_SETTING_CLOUDANT).toMatchObject({
            customChunkSize: 0,
            sendChunksBulkMaxSize: 1,
            concurrencyOfReadChunksOnline: 100,
            minimumIntervalOfReadChunksOnline: 333,
        });
        expect(PREFERRED_SETTING_SELF_HOSTED).toMatchObject({
            customChunkSize: 0,
            sendChunksBulkMaxSize: 1,
            concurrencyOfReadChunksOnline: 30,
            minimumIntervalOfReadChunksOnline: 25,
        });
        expect(PREFERRED_JOURNAL_SYNC).toMatchObject({
            customChunkSize: 0,
            concurrencyOfReadChunksOnline: 30,
            minimumIntervalOfReadChunksOnline: 25,
        });
    });

    it("preserves an explicitly stored chunk-size choice during settings completion", () => {
        const prepared = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            customChunkSize: 80,
        });

        expect(prepared.settings.customChunkSize).toBe(80);
    });

    it("does not expose the invariant chunk-revision policy as a tweak", () => {
        expect(TweakValuesShouldMatchedTemplate.doNotUseFixedRevisionForChunks).toBeUndefined();
        expect(TweakValuesRecommendedTemplate.doNotUseFixedRevisionForChunks).toBeUndefined();
        expect(
            IncompatibleChangesInSpecificPattern.filter(({ key }) => key === "doNotUseFixedRevisionForChunks")
        ).toEqual([]);
    });

    it("preserves the legacy case-insensitive behaviour when an existing Vault has no stored decision", () => {
        const prepared = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            liveSync: true,
        });

        expect(prepared.changed).toBe(true);
        expect(prepared.requiresSyncReview).toBe(false);
        expect(prepared.reviewReasons).toEqual([]);
        expect(prepared.settings.handleFilenameCaseSensitive).toBe(false);
    });

    it.each([SETTING_VERSION_SUPPORT_CASE_INSENSITIVE, CURRENT_SETTING_VERSION])(
        "preserves the legacy configured-state inference for a schema %s default-equivalent store",
        (settingVersion) => {
            const prepared = prepareSettingsForLoad({
                settingVersion,
                liveSync: SETTINGS_SCHEMA_DEFAULTS.liveSync,
            });

            expect(prepared.changed).toBe(true);
            expect(prepared.settings.isConfigured).toBe(false);
        }
    );

    it("infers a missing legacy configured state only from a non-default stored value", () => {
        const prepared = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            liveSync: true,
        });

        expect(prepared.settings.isConfigured).toBe(true);
    });

    it.each([false, true])("preserves an explicit configured state of %s", (isConfigured) => {
        const prepared = prepareSettingsForLoad({
            settingVersion: CURRENT_SETTING_VERSION,
            isConfigured,
            liveSync: !isConfigured,
        });

        expect(prepared.settings.isConfigured).toBe(isConfigured);
    });

    it.each([false, true])(
        "preserves an explicit filename-case decision of %s without requesting another review",
        (handleFilenameCaseSensitive) => {
            const prepared = prepareSettingsForLoad({
                settingVersion: CURRENT_SETTING_VERSION,
                liveSync: true,
                handleFilenameCaseSensitive,
            });

            expect(prepared.requiresSyncReview).toBe(false);
            expect(prepared.settings.handleFilenameCaseSensitive).toBe(handleFilenameCaseSensitive);
        }
    );
});
