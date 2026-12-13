import { createDeletableValueStore, type ValueStore, type ValueDeleter } from "@vrtmrz/value-store";
import {
    ChunkAlgorithmNames,
    LOG_LEVEL_NOTICE,
    LOG_LEVEL_URGENT,
    LOG_LEVEL_VERBOSE,
    SALT_OF_PASSPHRASE,
    SETTING_KEY_P2P_DEVICE_NAME,
    omitP2PRuntimeSettings,
    prepareSettingsForLoad,
    type ConfigPassphraseStore,
    type ObsidianLiveSyncSettings,
    type SettingsMigrationState,
} from "@lib/common/types";
import { handlers } from "@lib/services/lib/HandlerUtils";
import type { IAPIService, ISettingService } from "./IService";
import { ServiceBase, type ServiceContext } from "./ServiceBase";
import { createInstanceLogFunction } from "@lib/services/lib/logUtils";
import { normaliseAcceptUnencryptedContent } from "@lib/common/models/setting.encryption";
import { isCloudantURI } from "@lib/pouchdb/utils_couchdb";
import { decryptString, encryptString } from "@lib/encryption/stringEncryption";
import { encryptWithEphemeralSalt, HKDF_SALTED_ENCRYPTED_PREFIX } from "octagonal-wheels/encryption/hkdf";
import {
    ENCRYPT_V1_PREFIX_PROBABLY,
    ENCRYPT_V2_PREFIX,
    ENCRYPT_V3_PREFIX,
} from "octagonal-wheels/encryption/encryption";
import {
    activateP2PRemoteConfiguration,
    activateRemoteConfiguration,
    migrateLegacyRemoteConfigurationsInPlace,
    migrateP2PActiveRemoteConfigurationIdInPlace,
} from "@lib/serviceFeatures/remoteConfig";
import { ConnectionStringParser } from "@lib/common/ConnectionString";
import { configuredIdKey } from "@lib/common/idDerivation";
import {
    clearConnectionSettings,
    cloneSettingValue,
    hasConnectionSettings,
    omitLocalDatabaseIdentity,
    omitUnpersistedSettings,
    prepareSettingsForPersistence,
    requireConfigurationCiphertext,
    restoreConnectionSettings,
    selectConnectionSettings,
    type PersistedSettings,
} from "@lib/common/models/setting.policy";

export interface SettingServiceDependencies {
    APIService: IAPIService;
    /** Host-owned exact-key storage, created once for this application instance. */
    deviceValues: ValueStore & ValueDeleter;
    /** Optional host hook for applying the loaded display language to its catalogue. */
    onDisplayLanguageChanged?: (language: ObsidianLiveSyncSettings["displayLanguage"]) => void;
}

interface PreparedSettingSave {
    persisted: PersistedSettings;
    runtime: ObsidianLiveSyncSettings;
    patch: Partial<ObsidianLiveSyncSettings>;
    passphrase: string | false;
}

/**
 * Drop P2P runtime fields and the local database identity.
 * An explicitly accepted empty passphrase replaces cached ciphertext.
 */
function acceptedExternalSettings(settings: Partial<ObsidianLiveSyncSettings>) {
    const accepted = omitLocalDatabaseIdentity(omitP2PRuntimeSettings(settings));
    if (accepted.passphrase === "" && accepted.encryptedPassphrase === undefined) {
        return { ...accepted, encryptedPassphrase: "" };
    }
    return accepted;
}

class ConfigurationPassphraseError extends Error {}

export abstract class SettingService<T extends ServiceContext = ServiceContext>
    extends ServiceBase<T>
    implements ISettingService
{
    deviceAndVaultName: string = "";
    protected APIService: IAPIService;
    private readonly onDisplayLanguageChanged?: SettingServiceDependencies["onDisplayLanguageChanged"];

    /** Exact-key device values, including legacy keys outside the Vault namespace. */
    readonly deviceValues: ValueStore & ValueDeleter;
    /** Device values scoped by the current Vault name and database suffix. */
    readonly config: ValueStore & ValueDeleter;

    _settings!: ObsidianLiveSyncSettings;

    get settings() {
        return this._settings;
    }
    set settings(value: ObsidianLiveSyncSettings) {
        this._settings = value;
    }

    // Save setting to the runtime storage.
    protected abstract saveData(setting: PersistedSettings): Promise<void>;

    // Load setting from the runtime storage.
    protected abstract loadData(): Promise<ObsidianLiveSyncSettings | undefined>;

    private _lastPersistedSettings?: ObsidianLiveSyncSettings;
    private _settingsMigrationState?: SettingsMigrationState;
    private saveQueue: Promise<void> = Promise.resolve();

    getSettingsMigrationState(): SettingsMigrationState | undefined {
        return this._settingsMigrationState;
    }

    _log: ReturnType<typeof createInstanceLogFunction>;
    constructor(context: T, dependencies: SettingServiceDependencies) {
        super(context);
        this.APIService = dependencies.APIService;
        this.deviceValues = dependencies.deviceValues;
        this.config = createDeletableValueStore({
            get: (key) => this.deviceValues.getValue(this.getKey(key)),
            set: (key, value) => this.deviceValues.setValue(this.getKey(key), value),
            delete: (key) => this.deviceValues.delete(this.getKey(key)),
        });
        this.onDisplayLanguageChanged = dependencies.onDisplayLanguageChanged;
        this._log = createInstanceLogFunction("SettingService", this.APIService);
    }

    /**
     * Adjust the given settings, e.g., migrate old settings to new format.
     * @param settings The settings to adjust.
     */
    adjustSettings(settings: ObsidianLiveSyncSettings): Promise<ObsidianLiveSyncSettings> {
        settings.acceptUnencryptedContent = normaliseAcceptUnencryptedContent(settings.acceptUnencryptedContent);
        if (
            migrateLegacyRemoteConfigurationsInPlace(settings, (message) => {
                this._log(message, LOG_LEVEL_NOTICE);
            })
        ) {
            this._log(
                "Legacy remote configuration has been migrated to the remote configuration list.",
                LOG_LEVEL_NOTICE
            );
        }

        // Delete this feature to avoid problems on mobile.
        settings.disableRequestURI = true;

        // GC is disabled.
        settings.gcDelay = 0;
        // So, use history is always enabled.
        settings.useHistory = true;

        if ("workingEncrypt" in settings) delete settings.workingEncrypt;
        if ("workingPassphrase" in settings) delete settings.workingPassphrase;
        // Splitter configurations have been replaced with chunkSplitterVersion.
        if (settings.chunkSplitterVersion == "") {
            // Migration
            // eslint-disable-next-line @typescript-eslint/no-deprecated
            if (settings.enableChunkSplitterV2) {
                // Migration
                // eslint-disable-next-line @typescript-eslint/no-deprecated
                if (settings.useSegmenter) {
                    settings.chunkSplitterVersion = "v2-segmenter";
                } else {
                    settings.chunkSplitterVersion = "v2";
                }
            } else {
                settings.chunkSplitterVersion = "";
            }
        } else if (!(settings.chunkSplitterVersion in ChunkAlgorithmNames)) {
            settings.chunkSplitterVersion = "";
        }
        return Promise.resolve(settings);
    }
    /**
     * Get the unique name for identify the device.
     */
    getDeviceAndVaultName(): string {
        return this.deviceAndVaultName;
    }

    /**
     * Set the unique name for identify the device.
     * @param name The unique name to set.
     */
    setDeviceAndVaultName(name: string): void {
        this.deviceAndVaultName = name;
    }

    /**
     * Save the current device and vault name to settings, aside from the main settings.
     */
    async saveDeviceAndVaultName(): Promise<void> {
        const lsKey =
            "obsidian-live-sync-vaultanddevicename-" +
            this.APIService.getSystemVaultName() +
            this.additionalSuffixOfDatabaseName();
        await this.deviceValues.setValue(lsKey, this.deviceAndVaultName);
    }

    private additionalSuffixOfDatabaseName() {
        const suffix = this.settings?.additionalSuffixOfDatabaseName;
        if (typeof suffix === "undefined") {
            this._log("too early to get additionalSuffixOfDatabaseName, returning empty string");
            return "";
        }
        return `-${suffix}`;
    }
    private getKey(key: string) {
        const keyMain = this.APIService.getSystemVaultName();
        const addSuffix = this.additionalSuffixOfDatabaseName();
        return `${keyMain}${addSuffix}-${key}`;
    }

    /**
     * Save the current settings and invoke `onSettingSaved` after the write and in-memory commit succeed.
     */
    saveSettingData(): Promise<void> {
        return this.serialiseSave(async () => {
            const settings = this.cloneSettings(this.settings);
            const patches = await this.collectSaveHookPatches(settings);
            const prepared = await this.prepareSettingSave(settings, patches);
            await this.writePreparedSettings(prepared);
            this.commitPreparedSettings(prepared);
            void this.onSettingSaved(prepared.persisted);
        });
    }

    /**
     * Persist one partial settings change, then publish it to live settings after the durable write succeeds.
     * Live settings are left untouched when the write fails, so a later save can never
     * persist a rejected value. Unlike {@link applyPartial}, this never exposes an
     * unpersisted value to subsequent saves.
     */
    savePartialSettings(partial: Partial<ObsidianLiveSyncSettings>): Promise<void> {
        const patch = cloneSettingValue(partial);
        return this.serialiseSave(async () => {
            const candidate = this.cloneSettings({ ...this.settings, ...cloneSettingValue(patch) });
            await this.writeCandidateAndPublish(candidate, () => {
                // Preserve unrelated edits made while the candidate was being written.
                Object.assign(this.settings, cloneSettingValue(patch));
            });
        });
    }

    /**
     * Collect save hooks, prepare the persisted payload, write it, then publish to live settings.
     * Callers mutate only the supplied candidate; live settings change after the durable write.
     */
    private async writeCandidateAndPublish(
        candidate: ObsidianLiveSyncSettings,
        publish: () => void,
        extraPatches: Partial<ObsidianLiveSyncSettings>[] = []
    ): Promise<void> {
        const patches = await this.collectSaveHookPatches(candidate);
        patches.push(...extraPatches);
        const prepared = await this.prepareSettingSave(candidate, patches);
        await this.writePreparedSettings(prepared);
        publish();
        this.commitPreparedSettings(prepared);
    }
    /**
     * Persist accepted setup fields, then apply them to live settings after the queued write succeeds.
     * This setup path intentionally does not invoke `onSettingSaved`.
     */
    saveAcceptedSetupSettings(accepted: Partial<ObsidianLiveSyncSettings>): Promise<void> {
        const { remoteConfigurations, ...fields } = cloneSettingValue(acceptedExternalSettings(accepted));
        // Overlay whole profile rows by ID on the current settings each time this runs.
        const applyAccepted = (current: ObsidianLiveSyncSettings): ObsidianLiveSyncSettings => ({
            ...current,
            ...fields,
            remoteConfigurations: remoteConfigurations
                ? { ...current.remoteConfigurations, ...remoteConfigurations }
                : current.remoteConfigurations,
        });
        // Restoring a dated set of tweaks preserves the sender's modification time.
        const extraPatches: Partial<ObsidianLiveSyncSettings>[] =
            typeof fields.tweakModified === "number" ? [{ tweakModified: fields.tweakModified }] : [];
        return this.serialiseSave(async () => {
            const candidate = cloneSettingValue(omitP2PRuntimeSettings(applyAccepted(this.settings)));
            await this.writeCandidateAndPublish(
                candidate,
                () => {
                    // Preserve unrelated edits made while the candidate was being written.
                    this.settings = applyAccepted(this.settings);
                },
                extraPatches
            );
        });
    }

    private serialiseSave(operation: () => Promise<void>): Promise<void> {
        const result = this.saveQueue.then(operation);
        this.saveQueue = result.catch((): void => undefined);
        return result;
    }

    /** Change the configuration wrapper without changing the protected plaintext values. */
    changeConfigurationEncryption(store: ConfigPassphraseStore, passphrase?: string): Promise<void> {
        const result = this.serialiseSave(async () => {
            if (store !== "" && store !== "LOCALSTORAGE" && store !== "ASK_AT_LAUNCH") {
                throw new Error("The configuration passphrase storage mode is unsupported.");
            }
            const oldLocalKey = await this.deviceValues.getValue("ls-setting-passphrase");
            const settings = this.cloneSettings(this.settings);
            let targetKey: string | false;
            if (store === "LOCALSTORAGE") {
                targetKey = passphrase ?? oldLocalKey ?? false;
            } else if (store === "") {
                targetKey = "*";
            } else {
                targetKey = await this.getSavingPassphrase({ ...settings, configPassphraseStore: store });
            }
            if (!targetKey) {
                throw new Error("A configuration passphrase is required. Settings were not saved.");
            }

            await this.prepareConfigurationKeyChange(settings, targetKey);
            settings.configPassphraseStore = store;
            const patches = await this.collectSaveHookPatches(settings);
            const prepared = await this.prepareSettingSave(settings, patches, targetKey);
            const changesLocalKey = store === "LOCALSTORAGE" && targetKey !== oldLocalKey;
            try {
                if (changesLocalKey) await this.deviceValues.setValue("ls-setting-passphrase", targetKey);
                await this.writePreparedSettings(prepared);
            } catch (error) {
                if (changesLocalKey) await this.restoreConfigurationPassphrase(oldLocalKey, error);
                throw error;
            }
            this.settings.configPassphraseStore = store;
            this.commitPreparedSettings(prepared);
            void this.onSettingSaved(prepared.persisted);
        });
        return result.catch((error: unknown) => {
            this._log(this.context.translate("SettingService.ConfigurationEncryptionSaveFailed"), LOG_LEVEL_URGENT);
            throw error;
        });
    }

    private async restoreConfigurationPassphrase(previous: string | null, cause: unknown): Promise<void> {
        try {
            if (previous) await this.deviceValues.setValue("ls-setting-passphrase", previous);
            else await this.deviceValues.delete("ls-setting-passphrase");
        } catch {
            const message = this.context.translate("SettingService.ConfigurationPassphraseRollbackFailed");
            this._log(message, LOG_LEVEL_URGENT);
            throw new Error(message, { cause });
        }
    }

    private async prepareConfigurationKeyChange(settings: ObsidianLiveSyncSettings, targetKey: string): Promise<void> {
        for (const config of Object.values(settings.remoteConfigurations)) {
            if (config.isEncrypted && this.isPlainConfigurationUri(config.uri)) config.isEncrypted = false;
        }
        const hasCiphertext = this.hasProtectedConfiguration(settings);
        if (!hasCiphertext) return;
        const oldKey = await this.getSavingPassphrase(settings);
        const failure = () => new Error(this.context.translate("SettingService.ConfigurationCouldNotBeDecrypted"));
        if (!oldKey) throw failure();
        if (settings.encryptedCouchDBConnection) {
            const connection = this.tryDecodeJson(
                await this.decryptConfigurationItem(settings.encryptedCouchDBConnection, oldKey)
            );
            if (!restoreConnectionSettings(this.cloneSettings(settings), connection)) throw failure();
            settings.encryptedCouchDBConnection = "";
        }
        if (settings.encryptedPassphrase) {
            const plaintext = await this.decryptConfigurationItem(settings.encryptedPassphrase, oldKey);
            if (plaintext === false) throw failure();
            settings.encryptedPassphrase = requireConfigurationCiphertext(
                await this.encryptPlainConfigurationItem(plaintext, settings, targetKey)
            );
        }
        if (settings.idDerivationVersion === 1 && settings.encryptedIdDerivationKey) {
            const idKey = await this.decryptConfigurationItem(settings.encryptedIdDerivationKey, oldKey);
            if (idKey === false) throw failure();
            configuredIdKey({ ...settings, idDerivationKey: idKey });
        }
        for (const config of Object.values(settings.remoteConfigurations)) {
            if (!config.isEncrypted) continue;
            const plaintext = await this.decryptConfigurationItem(config.uri, oldKey);
            if (plaintext === false) {
                try {
                    ConnectionStringParser.parse(config.uri);
                } catch {
                    throw failure();
                }
            } else {
                config.uri = plaintext;
            }
            config.isEncrypted = false;
        }
    }

    /**
     * Collect patches in handler order. The parallel dispatcher returns an Error for a failed handler.
     * Successful handlers may return void when they have no patch.
     */
    private async collectSaveHookPatches(settings: ObsidianLiveSyncSettings) {
        const previousSettings = this._lastPersistedSettings ?? this.cloneSettings(this.settings);
        const results = await this.onBeforeSaveSettingData(settings, previousSettings);
        return results.filter(
            (patch): patch is Partial<ObsidianLiveSyncSettings> => !!patch && !(patch instanceof Error)
        );
    }

    /** Apply the patches in order before making the runtime snapshot and its encrypted storage representation. */
    private async prepareSettingSave(
        settings: ObsidianLiveSyncSettings,
        patches: readonly Partial<ObsidianLiveSyncSettings>[],
        selectedPassphrase?: string
    ): Promise<PreparedSettingSave> {
        const savedPatch: Partial<ObsidianLiveSyncSettings> = {};
        for (const patch of patches) {
            Object.assign(settings, patch);
            Object.assign(savedPatch, patch);
        }
        const runtime = this.cloneSettings(settings);
        const idKey = configuredIdKey(settings);
        const configurationPassphrase = selectedPassphrase ?? (await this.getSavingPassphrase(settings));
        if (settings.idDerivationVersion === 1) {
            if (idKey === false) {
                throw new Error("The configured ID derivation key is unavailable.");
            }
            if (!configurationPassphrase) {
                const message = "Failed to retrieve a passphrase for the ID derivation key. Settings were not saved.";
                this._log(message, LOG_LEVEL_URGENT);
                throw new Error(message);
            }
            const encryptedIdKey = await encryptString(idKey, configurationPassphrase + SALT_OF_PASSPHRASE);
            if (encryptedIdKey === "") {
                const message = "Failed to encrypt the ID derivation key. Settings were not saved.";
                this._log(message, LOG_LEVEL_URGENT);
                throw new Error(message);
            }
            settings.encryptedIdDerivationKey = encryptedIdKey;
            settings.idDerivationKey = "";
        } else {
            settings.encryptedIdDerivationKey = "";
        }
        settings.deviceAndVaultName = "";
        if (settings.P2P_DevicePeerName && settings.P2P_DevicePeerName.trim() !== "") {
            settings.P2P_DevicePeerName = "";
        }
        omitUnpersistedSettings(settings);
        if (!configurationPassphrase) {
            if (
                Object.values(settings.remoteConfigurations).some((config) => this.hasManagedP2PProfileURI(config.uri))
            ) {
                const message = "Failed to retrieve a passphrase for managed P2P source data. Settings were not saved.";
                this._log(message, LOG_LEVEL_URGENT);
                throw new Error(message);
            }
            if (
                hasConnectionSettings(settings) ||
                (settings.encrypt && settings.passphrase !== "") ||
                (settings.configPassphraseStore !== "" &&
                    Object.values(settings.remoteConfigurations).some(
                        (config) => !config.isEncrypted && config.uri.trim() !== ""
                    ))
            ) {
                const message = "Failed to retrieve a configuration passphrase. Settings were not saved.";
                this._log(message, LOG_LEVEL_URGENT);
                throw new Error(message);
            }
            this._log("Failed to retrieve passphrase. data.json contains unencrypted items!", LOG_LEVEL_NOTICE);
        } else {
            if (hasConnectionSettings(settings)) {
                settings.encryptedCouchDBConnection = requireConfigurationCiphertext(
                    await this.encryptConfigurationItem(
                        JSON.stringify(selectConnectionSettings(settings)),
                        settings,
                        configurationPassphrase
                    )
                );
                clearConnectionSettings(settings);
            } else if (settings.encryptedCouchDBConnection) {
                const existingConnection = this.tryDecodeJson(
                    await this.decryptConfigurationItem(settings.encryptedCouchDBConnection, configurationPassphrase)
                );
                if (restoreConnectionSettings(this.cloneSettings(settings), existingConnection)) {
                    settings.encryptedCouchDBConnection = "";
                }
            }
            if (settings.encrypt && settings.passphrase != "") {
                settings.encryptedPassphrase = requireConfigurationCiphertext(
                    await this.encryptPlainConfigurationItem(settings.passphrase, settings, configurationPassphrase)
                );
                settings.passphrase = "";
            }
            await this.encryptRemoteConfigurationUris(settings, configurationPassphrase);
        }
        const persisted = prepareSettingsForPersistence(settings);
        return { persisted, runtime, patch: savedPatch, passphrase: configurationPassphrase };
    }

    private async writePreparedSettings(prepared: PreparedSettingSave): Promise<void> {
        await this.saveDeviceAndVaultName();
        if (prepared.runtime.P2P_DevicePeerName?.trim()) {
            await this.config.setValue(SETTING_KEY_P2P_DEVICE_NAME, prepared.runtime.P2P_DevicePeerName.trim());
        }
        await this.saveData(prepared.persisted);
    }

    /** Record the successful write in memory. The caller owns the `onSettingSaved` notification. */
    private commitPreparedSettings(prepared: PreparedSettingSave): void {
        Object.assign(this.settings, prepared.patch);
        this.settings.encryptedCouchDBConnection = prepared.persisted.encryptedCouchDBConnection;
        this.settings.encryptedPassphrase = prepared.persisted.encryptedPassphrase;
        this.settings.encryptedIdDerivationKey = prepared.persisted.encryptedIdDerivationKey;
        this._lastPersistedSettings = prepared.runtime;
        if (prepared.passphrase) this.rememberPassphrase(prepared.runtime, prepared.passphrase);
    }

    private async encryptRemoteConfigurationUris(
        settings: ObsidianLiveSyncSettings,
        passphrase: string
    ): Promise<void> {
        const configs = settings.remoteConfigurations || {};
        for (const [id, config] of Object.entries(configs)) {
            if (config.isEncrypted || config.uri.trim() === "") {
                continue;
            }
            const managedP2PProfile = this.hasManagedP2PProfileURI(config.uri);
            let encryptedURI: string;
            try {
                encryptedURI = await this.encryptConfigurationItem(config.uri, settings, passphrase);
            } catch (error) {
                if (managedP2PProfile) {
                    const message = `Failed to encrypt managed P2P remote configuration '${id}'. Settings were not saved.`;
                    this._log(message, LOG_LEVEL_URGENT);
                    throw new Error(message);
                }
                throw error;
            }
            if (encryptedURI === "") {
                if (managedP2PProfile) {
                    const message = `Failed to encrypt managed P2P remote configuration '${id}'. Settings were not saved.`;
                    this._log(message, LOG_LEVEL_URGENT);
                    throw new Error(message);
                }
                if (settings.configPassphraseStore !== "") {
                    const message = `Failed to encrypt remote configuration '${id}'. Settings were not saved.`;
                    this._log(message, LOG_LEVEL_URGENT);
                    throw new Error(message);
                }
                this._log(
                    `Failed to encrypt remote configuration '${id}'. This entry will be saved in plain text.`,
                    LOG_LEVEL_URGENT
                );
                continue;
            }
            configs[id] = {
                ...config,
                uri: encryptedURI,
                isEncrypted: true,
            };
        }
    }

    private hasManagedP2PProfileURI(uri: string): boolean {
        const trimmed = uri.trim();
        if (!trimmed.startsWith("sls+p2p://")) return false;
        const queryStart = trimmed.indexOf("?");
        if (queryStart < 0) return false;
        const query = trimmed.slice(queryStart + 1).split("#", 1)[0];
        return (new URLSearchParams(query).get("managedType") ?? "").trim().length > 0;
    }

    private async decryptRemoteConfigurationUris(
        settings: ObsidianLiveSyncSettings,
        passphrase: string
    ): Promise<boolean> {
        let verified = false;
        const configs = settings.remoteConfigurations || {};
        for (const [id, config] of Object.entries(configs)) {
            if (!config.isEncrypted) {
                continue;
            }
            const decryptedURI = await this.decryptConfigurationItem(config.uri, passphrase);
            if (decryptedURI === false) {
                try {
                    ConnectionStringParser.parse(config.uri);
                    configs[id] = {
                        ...config,
                        isEncrypted: false,
                    };
                    this._log(
                        `Remote configuration '${id}' had a plain-text URI marked as encrypted. The flag has been repaired.`,
                        LOG_LEVEL_NOTICE
                    );
                    continue;
                } catch {
                    // If parsing also fails, keep the original entry and report the error below.
                }
                this._log(
                    `Failed to decrypt remote configuration '${id}'. Verify passphrase and configuration.`,
                    LOG_LEVEL_URGENT
                );
                continue;
            }
            configs[id] = {
                ...config,
                uri: decryptedURI,
                isEncrypted: false,
            };
            verified = true;
        }
        return verified;
    }

    /**
     * Event triggered before realising the settings.
     * Handlers can return false to abort the realisation process.
     */
    readonly onBeforeRealiseSetting = handlers<ISettingService>().bailFirstFailure("onBeforeRealiseSetting");

    /**
     * Event triggered after the settings have been realised.
     */
    readonly onSettingRealised = handlers<ISettingService>().bailFirstFailure("onSettingRealised");

    /**
     * Event triggered to realise the settings.
     */
    readonly onRealiseSetting = handlers<ISettingService>().bailFirstFailure("onRealiseSetting");

    /**
     * Suspend all synchronisation activities and save to the settings.
     */
    readonly suspendAllSync = handlers<ISettingService>().all("suspendAllSync");

    /**
     * Suspend extra synchronisation activities, e.g., hidden files sync.
     */
    readonly suspendExtraSync = handlers<ISettingService>().all("suspendExtraSync");

    /**
     * Enable an optional feature and save to the settings.
     * @param mode The optional feature to enable.
     */
    readonly enableOptionalFeature = handlers<ISettingService>().all("enableOptionalFeature");
    readonly onSettingLoaded = handlers<ISettingService>().allParallel("onSettingLoaded");
    readonly onSettingChanged = handlers<ISettingService>().allParallel("onSettingChanged");
    readonly onSettingSaved = handlers<ISettingService>().allParallel("onSettingSaved");
    readonly onBeforeSaveSettingData = handlers<ISettingService>().dispatchParallel("onBeforeSaveSettingData");

    /**
     * Get the current settings.
     */
    currentSettings(): ObsidianLiveSyncSettings {
        return this.settings;
    }

    updateSettings(
        updateFn: (settings: ObsidianLiveSyncSettings) => ObsidianLiveSyncSettings,
        saveImmediately?: boolean
    ): Promise<void> {
        try {
            const updated = updateFn(this.settings);
            this.settings = updated;
        } catch (ex) {
            this._log("Error in update function: ", LOG_LEVEL_URGENT);
            this._log(ex, LOG_LEVEL_VERBOSE);
            return Promise.reject(ex instanceof Error ? ex : new Error(String(ex)));
        }
        if (saveImmediately) {
            return this.saveSettingData();
        }
        return Promise.resolve();
    }
    async applyExternalSettings(partial: Partial<ObsidianLiveSyncSettings>, saveImmediately?: boolean): Promise<void> {
        try {
            const adjusted = await this.adjustSettings({
                ...this.settings,
                ...acceptedExternalSettings(partial),
            });
            // A trusted save can publish a newer identity while adjustment is pending.
            const identity = this.settings.localDatabaseIdentity;
            if (identity === undefined) {
                delete adjusted.localDatabaseIdentity;
            } else {
                adjusted.localDatabaseIdentity = identity;
            }
            this.settings = adjusted;
        } catch (ex) {
            this._log("Error in applying external settings: ", LOG_LEVEL_URGENT);
            this._log(ex, LOG_LEVEL_VERBOSE);
            return Promise.reject(ex instanceof Error ? ex : new Error(String(ex)));
        }
        if (saveImmediately) {
            return this.saveSettingData();
        }
        return Promise.resolve();
    }
    applyPartial(partial: Partial<ObsidianLiveSyncSettings>, saveImmediately?: boolean): Promise<void> {
        try {
            this.settings = { ...this.settings, ...partial };
        } catch (ex) {
            this._log("Error in applying partial settings: ", LOG_LEVEL_URGENT);
            this._log(ex, LOG_LEVEL_VERBOSE);
            return Promise.reject(ex instanceof Error ? ex : new Error(String(ex)));
        }
        if (saveImmediately) {
            return this.saveSettingData();
        }
        return Promise.resolve();
    }
    getPassphrase(settings: ObsidianLiveSyncSettings) {
        const methods: Record<ConfigPassphraseStore, () => Promise<string | false>> = {
            "": () => Promise.resolve("*"),
            LOCALSTORAGE: () => this.deviceValues.getValue("ls-setting-passphrase", ""),
            ASK_AT_LAUNCH: () =>
                this.APIService.confirm.askString(
                    this.context.translate("SettingService.ConfigurationPassphraseTitle"),
                    "passphrase",
                    "",
                    true
                ),
        };
        const method = settings.configPassphraseStore;
        const methodFunc = method in methods ? methods[method] : methods[""];
        return methodFunc();
    }

    private usedPassphrase?: { store: ConfigPassphraseStore; value: string };

    private getSavingPassphrase(settings: ObsidianLiveSyncSettings): Promise<string | false> {
        if (settings.configPassphraseStore === "ASK_AT_LAUNCH" && this.usedPassphrase?.store === "ASK_AT_LAUNCH") {
            return Promise.resolve(this.usedPassphrase.value);
        }
        return this.getPassphrase(settings);
    }

    private rememberPassphrase(settings: ObsidianLiveSyncSettings, passphrase: string): void {
        this.usedPassphrase = { store: settings.configPassphraseStore, value: passphrase };
    }
    /**
     * Clear any used passphrase from memory.
     */
    clearUsedPassphrase(): void {
        this.usedPassphrase = undefined;
    }

    async decryptConfigurationItem(encrypted: string, passphrase: string) {
        try {
            const dec = await decryptString(encrypted, passphrase + SALT_OF_PASSPHRASE);
            if (dec) {
                return dec;
            }
        } catch (ex) {
            this._log(`Failed to decrypt configuration item`, LOG_LEVEL_NOTICE);
            this._log(ex, LOG_LEVEL_VERBOSE);
        }
        return false;
    }
    async encryptConfigurationItem(src: string, settings: ObsidianLiveSyncSettings, passphrase?: string) {
        return this.encryptConfigurationItemWith(src, settings, encryptString, passphrase);
    }
    private async encryptPlainConfigurationItem(src: string, settings: ObsidianLiveSyncSettings, passphrase?: string) {
        return this.encryptConfigurationItemWith(src, settings, encryptWithEphemeralSalt, passphrase);
    }
    private async encryptConfigurationItemWith(
        src: string,
        settings: ObsidianLiveSyncSettings,
        encrypt: (source: string, passphrase: string) => Promise<string>,
        selectedPassphrase?: string
    ) {
        const passphrase = selectedPassphrase ?? (await this.getSavingPassphrase(settings));
        if (!passphrase) {
            this._log(
                "Failed to obtain passphrase when saving data.json! Please verify the configuration.",
                LOG_LEVEL_URGENT
            );
            return "";
        }
        const dec = await encrypt(src, passphrase + SALT_OF_PASSPHRASE);
        if (dec) {
            if (selectedPassphrase === undefined) this.rememberPassphrase(settings, passphrase);
            return dec;
        }

        return "";
    }

    /**
     * Decrypt the given settings.
     * @param settings The settings to decrypt.
     */
    async decryptSettings(settings: ObsidianLiveSyncSettings): Promise<ObsidianLiveSyncSettings> {
        this.validateStoredIdConfiguration(settings);
        const passphrase = await this.getPassphrase(settings);
        const result = await this.decryptSettingsWithPassphrase(settings, passphrase);
        if (result.verified && passphrase) this.rememberPassphrase(settings, passphrase);
        return result.settings;
    }

    private async decryptSettingsWithPassphrase(
        settings: ObsidianLiveSyncSettings,
        passphrase: string | false
    ): Promise<{ settings: ObsidianLiveSyncSettings; verified: boolean }> {
        let verified = false;
        this.validateStoredIdConfiguration(settings);
        if (settings.idDerivationVersion === 1) {
            if (passphrase === false || passphrase === "") {
                throw new ConfigurationPassphraseError(
                    "The configured ID derivation key cannot be decrypted without a passphrase."
                );
            }
            const decryptedIdKey = await this.decryptConfigurationItem(settings.encryptedIdDerivationKey, passphrase);
            if (decryptedIdKey === false) {
                throw new ConfigurationPassphraseError("The configured ID derivation key could not be decrypted.");
            }
            try {
                configuredIdKey({ ...settings, idDerivationKey: decryptedIdKey });
            } catch {
                throw new Error("The configured ID derivation key is invalid.");
            }
            settings.idDerivationKey = decryptedIdKey;
            verified = true;
        }
        if (passphrase === false) {
            this._log("No passphrase found for data.json! Verify configuration before syncing.", LOG_LEVEL_URGENT);
            const hasEncryptedRemoteConfigurations = Object.values(settings.remoteConfigurations || {}).some(
                (config) => config.isEncrypted
            );
            if (hasEncryptedRemoteConfigurations) {
                this._log(
                    "Encrypted remote configurations found, but passphrase is unavailable. Verify configuration before syncing.",
                    LOG_LEVEL_URGENT
                );
            }
        } else {
            if (settings.encryptedCouchDBConnection) {
                const decrypted = this.tryDecodeJson(
                    await this.decryptConfigurationItem(settings.encryptedCouchDBConnection, passphrase)
                );
                if (!restoreConnectionSettings(settings, decrypted)) {
                    this._log(
                        "Failed to decrypt passphrase from data.json! Ensure configuration is correct before syncing with remote.",
                        LOG_LEVEL_URGENT
                    );
                    clearConnectionSettings(settings);
                } else {
                    verified = true;
                }
            }
            if (settings.encrypt && settings.encryptedPassphrase) {
                const encrypted = settings.encryptedPassphrase;
                const decrypted = await this.decryptConfigurationItem(encrypted, passphrase);
                if (decrypted) {
                    settings.passphrase = decrypted;
                    verified = true;
                } else {
                    this._log(
                        "Failed to decrypt passphrase from data.json! Ensure configuration is correct before syncing with remote.",
                        LOG_LEVEL_URGENT
                    );
                    settings.passphrase = "";
                }
            }
            verified = (await this.decryptRemoteConfigurationUris(settings, passphrase)) || verified;
        }
        return { settings, verified };
    }

    private hasProtectedConfiguration(settings: ObsidianLiveSyncSettings): boolean {
        return !!(
            settings.encryptedCouchDBConnection ||
            (settings.encrypt && settings.encryptedPassphrase) ||
            settings.encryptedIdDerivationKey ||
            Object.values(settings.remoteConfigurations || {}).some(
                (config) => config.isEncrypted && !this.isPlainConfigurationUri(config.uri)
            )
        );
    }

    private validateStoredIdConfiguration(settings: ObsidianLiveSyncSettings): void {
        if (settings.idDerivationVersion !== 1) {
            configuredIdKey(settings);
        } else if (!settings.encryptedIdDerivationKey) {
            throw new Error("The configured ID derivation key is missing or unavailable.");
        }
    }

    private isPlainConfigurationUri(uri: string): boolean {
        try {
            ConnectionStringParser.parse(uri);
            return true;
        } catch {
            return false;
        }
    }

    private async loadConfiguration(settings: ObsidianLiveSyncSettings): Promise<ObsidianLiveSyncSettings> {
        if (settings.configPassphraseStore !== "LOCALSTORAGE" || !this.hasProtectedConfiguration(settings)) {
            return this.decryptSettings(settings);
        }
        if (settings.idDerivationVersion === 1) {
            const ciphertext = settings.encryptedIdDerivationKey;
            if (
                ![HKDF_SALTED_ENCRYPTED_PREFIX, ENCRYPT_V1_PREFIX_PROBABLY, ENCRYPT_V2_PREFIX, ENCRYPT_V3_PREFIX].some(
                    (prefix) => ciphertext?.startsWith(prefix)
                )
            ) {
                throw new Error("The configured ID derivation key is missing or unavailable.");
            }
        } else {
            configuredIdKey(settings);
        }
        const previous = await this.deviceValues.getValue("ls-setting-passphrase");
        let candidate: string | false = previous || false;
        let retry = false;
        while (true) {
            if (candidate) {
                try {
                    const result = await this.decryptSettingsWithPassphrase(this.cloneSettings(settings), candidate);
                    if (result.verified) {
                        if (candidate !== previous) {
                            try {
                                await this.deviceValues.setValue("ls-setting-passphrase", candidate);
                            } catch (error) {
                                await this.restoreConfigurationPassphrase(previous, error);
                                throw error;
                            }
                        }
                        this.rememberPassphrase(settings, candidate);
                        return result.settings;
                    }
                } catch (error) {
                    if (!(error instanceof ConfigurationPassphraseError)) throw error;
                }
                retry = true;
            }
            candidate = await this.APIService.confirm.askString(
                this.context.translate(
                    retry
                        ? "SettingService.ConfigurationPassphraseRetryTitle"
                        : "SettingService.ConfigurationPassphraseTitle"
                ),
                "passphrase",
                "",
                true
            );
            if (!candidate) {
                throw new Error(this.context.translate("SettingService.ConfigurationPassphraseCancelled"));
            }
        }
    }

    async loadSettings(): Promise<void> {
        const prepared = prepareSettingsForLoad(await this.loadData());
        const { settings, ...migrationState } = prepared;
        this._settingsMigrationState = migrationState;
        const hadRemoteConfigurations = Object.keys(settings.remoteConfigurations ?? {}).length > 0;

        if (typeof settings.isConfigured == "undefined") {
            if (!prepared.isNewVault) {
                settings.isConfigured = true;
            } else {
                const appId = this.APIService.getAppID();
                settings.additionalSuffixOfDatabaseName = appId;
                settings.isConfigured = false;
            }
        }

        this.settings = await this.loadConfiguration(settings);

        // I wonder can we call here.
        this.onDisplayLanguageChanged?.(this.settings.displayLanguage);

        await this.adjustSettings(this.settings);
        const migratedLegacyRemoteConfigurations =
            !hadRemoteConfigurations && Object.keys(this.settings.remoteConfigurations ?? {}).length > 0;
        // Run this compatibility migration only when legacy remotes were migrated in this load.
        // This prevents repeatedly overriding an intentionally empty P2P active remote selection.
        const migratedP2PActiveRemoteConfiguration =
            migratedLegacyRemoteConfigurations && migrateP2PActiveRemoteConfigurationIdInPlace(this.settings);

        // Keep runtime legacy fields in sync with the active remote configuration.
        // Replication and status checks still consume these fields.
        const activeConfigurationId = this.settings.activeConfigurationId;
        if (activeConfigurationId && this.settings.remoteConfigurations?.[activeConfigurationId]) {
            const activated = activateRemoteConfiguration(this.settings, activeConfigurationId);
            if (!activated) {
                this._log(
                    `Failed to activate the selected remote configuration: ${activeConfigurationId}`,
                    LOG_LEVEL_NOTICE
                );
            } else {
                this._log(
                    `Active remote configuration '${activeConfigurationId}' has been activated.`,
                    LOG_LEVEL_VERBOSE
                );
            }
        }

        const p2pActiveConfigurationId = this.settings.P2P_ActiveRemoteConfigurationId;
        if (p2pActiveConfigurationId && this.settings.remoteConfigurations?.[p2pActiveConfigurationId]) {
            const activatedP2P = activateP2PRemoteConfiguration(this.settings, p2pActiveConfigurationId);
            if (!activatedP2P) {
                this._log(
                    `Failed to activate the selected P2P remote configuration: ${p2pActiveConfigurationId}`,
                    LOG_LEVEL_NOTICE
                );
            } else {
                this._log(
                    `P2P active remote configuration '${p2pActiveConfigurationId}' has been activated.`,
                    LOG_LEVEL_VERBOSE
                );
            }
        }

        const lsKey =
            "obsidian-live-sync-vaultanddevicename-" +
            this.APIService.getSystemVaultName() +
            this.additionalSuffixOfDatabaseName();
        if (this.settings.deviceAndVaultName != "") {
            if (!(await this.deviceValues.getValue(lsKey))) {
                this.setDeviceAndVaultName(this.settings.deviceAndVaultName);
                await this.saveDeviceAndVaultName();
                this.settings.deviceAndVaultName = "";
            }
        }
        if (isCloudantURI(this.settings.couchDB_URI) && this.settings.customChunkSize != 0) {
            this._log(
                "Configuration issues detected and automatically resolved. However, unsynchronized data may exist. Consider rebuilding if necessary.",
                LOG_LEVEL_NOTICE
            );
            this.settings.customChunkSize = 0;
        }
        this.setDeviceAndVaultName((await this.deviceValues.getValue(lsKey)) || "");
        if (this.getDeviceAndVaultName() == "") {
            if (this.settings.usePluginSync) {
                this._log("Device name missing. Disabling plug-in sync.", LOG_LEVEL_NOTICE);
                this.settings.usePluginSync = false;
            }
        }

        if (
            !prepared.isFromFutureSchema &&
            (prepared.changed || migratedLegacyRemoteConfigurations || migratedP2PActiveRemoteConfiguration)
        ) {
            await this.saveSettingData();
        }

        this._lastPersistedSettings = this.cloneSettings(this.settings);

        // this.core.ignoreFiles = this.settings.ignoreFiles.split(",").map(e => e.trim());
        const dispatch = this.settings;
        void this.onSettingLoaded(dispatch);
        void this.onSettingChanged(dispatch);
    }
    private tryDecodeJson(encoded: string | false): object | false {
        try {
            if (!encoded) return false;
            return JSON.parse(encoded) as object;
        } catch {
            return false;
        }
    }

    private cloneSettings(settings: ObsidianLiveSyncSettings): ObsidianLiveSyncSettings {
        return {
            ...omitP2PRuntimeSettings(settings),
            remoteConfigurations: Object.fromEntries(
                Object.entries(settings.remoteConfigurations || {}).map(([id, config]) => [id, { ...config }])
            ),
        } as ObsidianLiveSyncSettings;
    }
}
