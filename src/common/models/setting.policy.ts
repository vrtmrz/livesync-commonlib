import type { ObsidianLiveSyncSettings } from "./setting.type";
import type { TaggedType } from "./shared.type.util";
import { DEFAULT_SETTINGS } from "./setting.const.defaults";
import { normaliseAcceptUnencryptedContent } from "./setting.encryption";

type PersistencePolicyFor<K extends keyof ObsidianLiveSyncSettings> = K extends "passphrase"
    ? "passphrase"
    : K extends "idDerivationKey"
      ? "id-key"
      : K extends "remoteConfigurations"
        ? "profiles"
        : K extends "deviceAndVaultName" | "P2P_DevicePeerName"
          ? "device"
          : NonNullable<ObsidianLiveSyncSettings[K]> extends string
            ? "include" | "connection" | "connection-context" | "omit"
            : "include" | "omit";

/** A rule that omits a property from the prepared payload so the receiver keeps its own value on merge. */
type AcceptedSetupOmitPolicy = {
    /** Remove the property when the payload supplies it. */
    action: "omit";
    /** Distinguishes receiver-local values from state reserved for the local setup flow. */
    reason: "LocalOnly" | "Reservation";
};

/** A rule that sets a key-specific value when its accepted-setup condition is met. */
type AcceptedSetupSetPolicy<K extends keyof ObsidianLiveSyncSettings> = {
    /** Replace the payload value, inserting it when the rule is active and the key is absent. */
    action: "set";
    /** Distinguishes a safety override from restoring the setting's schema default. */
    reason: "Safety" | "SchemaDefault";
    /** Apply to every accepted payload or only when it imports credentials. */
    whenReceived: "always" | "importsCredentials";
    /** The replacement value for this setting key. */
    value: NonNullable<ObsidianLiveSyncSettings[K]>;
};

/** The explicit accepted-setup action for a setting, with distinct omission and replacement reasons. */
type AcceptedSetupPolicy<K extends keyof ObsidianLiveSyncSettings> =
    | AcceptedSetupOmitPolicy
    | AcceptedSetupSetPolicy<K>;

/** Requires a policy for every settings schema key, including its key-specific persistence type. */
type SettingsPropertyPolicyTable = {
    [K in keyof ObsidianLiveSyncSettings]-?: SettingPropertyPolicy & {
        persistence: PersistencePolicyFor<K>;
        /** When absent, no setup-specific filtering or replacement occurs for the property. */
        acceptedSetup?: AcceptedSetupPolicy<K>;
    };
};

export const SettingPolicies = {
    Default: { markdown: "include", persistence: "include" },
    LocalOnly: { markdown: "omit", persistence: "include" },
    DeviceLocal: { markdown: "include", persistence: "device" },
    MarkdownCredentials: { markdown: "credentials", persistence: "include" },
    RemoteProfiles: { markdown: "credentials", persistence: "profiles" },
    LocalConnection: { markdown: "include", persistence: "connection" },
    ConnectionCredentials: { markdown: "credentials", persistence: "connection" },
    ConnectionContext: { markdown: "include", persistence: "connection-context" },
    E2EEPassphrase: { markdown: "credentials", persistence: "passphrase" },
    IdDerivationKey: { markdown: "credentials", persistence: "id-key" },
    RuntimeOnly: { markdown: "omit", persistence: "omit" },
} as const;

export type SettingPropertyPolicy = (typeof SettingPolicies)[keyof typeof SettingPolicies];

const defaultPolicy = SettingPolicies.Default;

/** Omit the property from the prepared payload so the receiver's local value survives merge. */
const preserveLocalValue = { action: "omit", reason: "LocalOnly" } as const;

/** Keep an installation-specific value on the receiver while retaining its Markdown and persistence policies. */
const setupLocal = { ...defaultPolicy, acceptedSetup: preserveLocalValue } as const;

/** Keep an installation-specific value out of both Markdown and accepted setup payloads. */
const setupAndMarkdownLocal = { ...SettingPolicies.LocalOnly, acceptedSetup: preserveLocalValue } as const;

/** Keep device-specific values on the receiving device when setup settings are accepted. */
const setupDeviceLocal = { ...SettingPolicies.DeviceLocal, acceptedSetup: preserveLocalValue } as const;

/** Keep internal-file and plug-in synchronisation disabled until enabled on the receiving device. */
const setupOff = {
    ...defaultPolicy,
    acceptedSetup: { action: "set", reason: "Safety", whenReceived: "always", value: false },
} as const;

/** Markdown and persistence policies for every schema property, with optional setup overrides. */
export const SETTINGS_PROPERTY_POLICY = {
    liveSync: defaultPolicy,
    batchSaveInLiveSync: defaultPolicy,
    syncOnSave: defaultPolicy,
    syncOnStart: defaultPolicy,
    strictContentCheckOnStartup: setupAndMarkdownLocal,
    syncOnFileOpen: defaultPolicy,
    syncOnEditorSave: defaultPolicy,
    keepReplicationActiveInBackground: defaultPolicy,
    allowSleepDuringSynchronisation: defaultPolicy,
    allowSleepDuringSynchronisationOnDesktop: defaultPolicy,
    syncMinimumInterval: defaultPolicy,
    showVerboseLog: setupLocal,
    lessInformationInLog: defaultPolicy,
    showLongerLogInsideEditor: defaultPolicy,
    showStatusOnEditor: defaultPolicy,
    showStatusOnStatusbar: defaultPolicy,
    showOnlyIconsOnEditor: defaultPolicy,
    hideFileWarningNotice: defaultPolicy,
    networkWarningStyle: defaultPolicy,
    displayLanguage: defaultPolicy,
    trashInsteadDelete: defaultPolicy,
    doNotDeleteFolder: defaultPolicy,
    batchSave: defaultPolicy,
    batchSaveMinimumDelay: defaultPolicy,
    batchSaveMaximumDelay: defaultPolicy,
    syncMaxSizeInMB: defaultPolicy,
    useIgnoreFiles: defaultPolicy,
    ignoreFiles: defaultPolicy,
    processSizeMismatchedFiles: defaultPolicy,
    syncOnlyRegEx: defaultPolicy,
    syncIgnoreRegEx: defaultPolicy,
    syncAfterMerge: defaultPolicy,
    resolveConflictsByNewerFile: defaultPolicy,
    writeDocumentsIfConflicted: defaultPolicy,
    disableMarkdownAutoMerge: defaultPolicy,
    configPassphraseStore: setupLocal,
    encryptedPassphrase: setupAndMarkdownLocal,
    encryptedIdDerivationKey: setupAndMarkdownLocal,
    encryptedCouchDBConnection: setupAndMarkdownLocal,
    periodicReplication: defaultPolicy,
    periodicReplicationInterval: defaultPolicy,
    syncInternalFiles: setupOff,
    syncInternalFilesBeforeReplication: defaultPolicy,
    syncInternalFilesInterval: defaultPolicy,
    syncInternalFilesIgnorePatterns: defaultPolicy,
    syncInternalFilesTargetPatterns: defaultPolicy,
    watchInternalFileChanges: defaultPolicy,
    suppressNotifyHiddenFilesChange: defaultPolicy,
    syncInternalFileOverwritePatterns: defaultPolicy,
    usePluginSync: setupOff,
    usePluginSettings: defaultPolicy,
    showOwnPlugins: defaultPolicy,
    autoSweepPlugins: defaultPolicy,
    autoSweepPluginsPeriodic: defaultPolicy,
    notifyPluginOrSettingUpdated: defaultPolicy,
    deviceAndVaultName: setupDeviceLocal,
    usePluginSyncV2: defaultPolicy,
    usePluginEtc: defaultPolicy,
    pluginSyncExtendedSetting: defaultPolicy,
    useAdvancedMode: defaultPolicy,
    usePowerUserMode: defaultPolicy,
    useEdgeCaseMode: defaultPolicy,
    notifyThresholdOfRemoteStorageSize: defaultPolicy,
    disableWorkerForGeneratingChunks: defaultPolicy,
    processSmallFilesInUIThread: defaultPolicy,
    savingDelay: defaultPolicy,
    gcDelay: defaultPolicy,
    skipOlderFilesOnSync: defaultPolicy,
    useIndexedDBAdapter: setupLocal,
    enableDebugTools: setupLocal,
    writeLogToTheFile: setupLocal,
    settingSyncFile: setupLocal,
    writeCredentialsForSettingSync: {
        ...defaultPolicy,
        // Set false to revoke the receiver's permission on merge, even if the credential payload omits this field.
        acceptedSetup: { action: "set", reason: "Safety", whenReceived: "importsCredentials", value: false },
    },
    notifyAllSettingSyncFile: defaultPolicy,
    suspendFileWatching: setupLocal,
    suspendParseReplicationResult: setupLocal,
    doNotSuspendOnFetching: defaultPolicy,
    maxMTimeForReflectEvents: defaultPolicy,
    versionUpFlash: setupLocal,
    settingVersion: defaultPolicy,
    isConfigured: {
        ...defaultPolicy,
        // The receiving Vault becomes configured when its user accepts setup.
        acceptedSetup: { action: "omit", reason: "Reservation" },
    },
    lastReadUpdates: defaultPolicy,
    doctorProcessedVersion: {
        ...defaultPolicy,
        // Let Config Doctor check the resulting settings on the receiving device.
        acceptedSetup: {
            action: "set",
            reason: "SchemaDefault",
            whenReceived: "always",
            value: DEFAULT_SETTINGS.doctorProcessedVersion,
        },
    },
    remoteConfigurations: SettingPolicies.RemoteProfiles,
    activeConfigurationId: SettingPolicies.MarkdownCredentials,
    P2P_ActiveRemoteConfigurationId: SettingPolicies.MarkdownCredentials,
    couchDB_URI: SettingPolicies.LocalConnection,
    couchDB_USER: SettingPolicies.ConnectionCredentials,
    couchDB_PASSWORD: SettingPolicies.ConnectionCredentials,
    couchDB_DBNAME: SettingPolicies.LocalConnection,
    couchDB_CustomHeaders: SettingPolicies.ConnectionCredentials,
    useJWT: defaultPolicy,
    jwtAlgorithm: defaultPolicy,
    jwtKey: SettingPolicies.ConnectionCredentials,
    jwtKid: SettingPolicies.ConnectionCredentials,
    jwtSub: SettingPolicies.ConnectionCredentials,
    jwtExpDuration: defaultPolicy,
    useRequestAPI: defaultPolicy,
    useCouchDBCacheControlHeadersOnly: defaultPolicy,
    accessKey: SettingPolicies.ConnectionCredentials,
    secretKey: SettingPolicies.ConnectionCredentials,
    bucket: SettingPolicies.LocalConnection,
    region: SettingPolicies.ConnectionContext,
    endpoint: SettingPolicies.LocalConnection,
    useCustomRequestHandler: defaultPolicy,
    bucketCustomHeaders: SettingPolicies.ConnectionCredentials,
    bucketPrefix: defaultPolicy,
    forcePathStyle: defaultPolicy,
    remoteType: defaultPolicy,
    encrypt: defaultPolicy,
    acceptUnencryptedContent: defaultPolicy,
    passphrase: SettingPolicies.E2EEPassphrase,
    idDerivationVersion: SettingPolicies.MarkdownCredentials,
    pathNormalizationVersion: SettingPolicies.MarkdownCredentials,
    idDerivationKey: SettingPolicies.IdDerivationKey,
    usePathObfuscation: defaultPolicy,
    encryptInternalMetadata: defaultPolicy,
    E2EEAlgorithm: defaultPolicy,
    hashAlg: defaultPolicy,
    minimumChunkSize: defaultPolicy,
    customChunkSize: defaultPolicy,
    longLineThreshold: defaultPolicy,
    useSegmenter: defaultPolicy,
    enableChunkSplitterV2: defaultPolicy,
    doNotUseFixedRevisionForChunks: defaultPolicy,
    chunkSplitterVersion: defaultPolicy,
    useEden: defaultPolicy,
    maxChunksInEden: defaultPolicy,
    maxTotalLengthInEden: defaultPolicy,
    maxAgeInEden: defaultPolicy,
    tweakModified: defaultPolicy,
    checkIntegrityOnSave: defaultPolicy,
    useHistory: defaultPolicy,
    disableRequestURI: defaultPolicy,
    sendChunksBulk: defaultPolicy,
    sendChunksBulkMaxSize: defaultPolicy,
    useDynamicIterationCount: defaultPolicy,
    doNotPaceReplication: defaultPolicy,
    readChunksOnline: defaultPolicy,
    useOnlyLocalChunk: defaultPolicy,
    concurrencyOfReadChunksOnline: defaultPolicy,
    minimumIntervalOfReadChunksOnline: defaultPolicy,
    enableCompression: defaultPolicy,
    batch_size: defaultPolicy,
    batches_limit: defaultPolicy,
    ignoreVersionCheck: defaultPolicy,
    disableCheckingConfigMismatch: defaultPolicy,
    autoAcceptCompatibleTweak: defaultPolicy,
    hashCacheMaxCount: setupLocal,
    hashCacheMaxAmount: setupLocal,
    permitEmptyPassphrase: defaultPolicy,
    handleFilenameCaseSensitive: defaultPolicy,
    checkConflictOnlyOnOpen: defaultPolicy,
    showMergeDialogOnlyOnActive: defaultPolicy,
    additionalSuffixOfDatabaseName: setupAndMarkdownLocal,
    useTimeouts: defaultPolicy,
    deleteMetadataOfDeletedFiles: defaultPolicy,
    automaticallyDeleteMetadataOfDeletedFiles: defaultPolicy,
    P2P_AutoAccepting: defaultPolicy,
    P2P_AutoSyncPeers: defaultPolicy,
    P2P_AutoWatchPeers: defaultPolicy,
    P2P_SyncOnReplication: defaultPolicy,
    P2P_RebuildFrom: defaultPolicy,
    P2P_AutoAcceptingPeers: defaultPolicy,
    P2P_AutoDenyingPeers: defaultPolicy,
    P2P_IsHeadless: defaultPolicy,
    P2P_iceServers: { ...SettingPolicies.RuntimeOnly, acceptedSetup: preserveLocalValue },
    P2P_iceServersExpiresAt: { ...SettingPolicies.RuntimeOnly, acceptedSetup: preserveLocalValue },
    P2P_Enabled: defaultPolicy,
    P2P_relays: defaultPolicy,
    P2P_roomID: defaultPolicy,
    P2P_passphrase: SettingPolicies.MarkdownCredentials,
    P2P_AppID: defaultPolicy,
    P2P_AutoStart: defaultPolicy,
    P2P_AutoBroadcast: defaultPolicy,
    P2P_DevicePeerName: setupDeviceLocal,
    P2P_turnServers: defaultPolicy,
    P2P_turnUsername: SettingPolicies.MarkdownCredentials,
    P2P_turnCredential: SettingPolicies.MarkdownCredentials,
    P2P_managedType: SettingPolicies.RuntimeOnly,
    P2P_managedId: SettingPolicies.RuntimeOnly,
    P2P_managedToken: SettingPolicies.RuntimeOnly,
    P2P_maxWirePayloadBytes: defaultPolicy,
    P2P_connectionPath: defaultPolicy,
    P2P_useDiagRTC: defaultPolicy,
    localDatabaseIdentity: setupAndMarkdownLocal,
} as const satisfies SettingsPropertyPolicyTable;

type PolicyKeys<Axis extends keyof SettingPropertyPolicy, Action> = {
    [K in keyof typeof SETTINGS_PROPERTY_POLICY]: (typeof SETTINGS_PROPERTY_POLICY)[K][Axis] extends Action ? K : never;
}[keyof typeof SETTINGS_PROPERTY_POLICY];

type ConnectionKey = PolicyKeys<"persistence", "connection">;
type ConnectionPayloadKey = ConnectionKey | PolicyKeys<"persistence", "connection-context">;
type AlwaysOmittedMarkdownKey = PolicyKeys<"markdown", "omit">;
type MarkdownCredentialKey = PolicyKeys<"markdown", "credentials">;

const settingKeys = Object.keys(SETTINGS_PROPERTY_POLICY) as (keyof typeof SETTINGS_PROPERTY_POLICY)[];
const protectedConnectionKeys = settingKeys.filter(
    (key): key is ConnectionKey => SETTINGS_PROPERTY_POLICY[key].persistence === "connection"
);
const connectionKeys = settingKeys.filter(
    (key): key is ConnectionPayloadKey =>
        SETTINGS_PROPERTY_POLICY[key].persistence === "connection" ||
        SETTINGS_PROPERTY_POLICY[key].persistence === "connection-context"
);
const omittedPersistenceKeys = settingKeys.filter((key) => SETTINGS_PROPERTY_POLICY[key].persistence === "omit");

export type ConnectionSettings = Pick<ObsidianLiveSyncSettings, ConnectionPayloadKey>;
export type ConfigurationCiphertext = TaggedType<string, "ConfigurationCiphertext">;
export type PersistedSettings = TaggedType<
    Omit<ObsidianLiveSyncSettings, ConnectionKey | "encryptedCouchDBConnection"> & {
        [K in ConnectionKey]: "";
    } & { encryptedCouchDBConnection: ConfigurationCiphertext | "" },
    "PersistedSettings"
>;
export type MarkdownSettings = TaggedType<
    Partial<Omit<ObsidianLiveSyncSettings, AlwaysOmittedMarkdownKey>> & {
        [K in AlwaysOmittedMarkdownKey]?: never;
    },
    "MarkdownSettings"
>;
export type CredentialFreeMarkdownSettings = MarkdownSettings & {
    [K in MarkdownCredentialKey]?: never;
};

/** One policy-driven change made while preparing an accepted setup payload. */
export type AcceptedSetupSettingChange = {
    /** The settings property changed in the prepared payload. */
    key: keyof ObsidianLiveSyncSettings;
    /** Whether preparation omitted the property or set its policy value. */
    action: "omit" | "set";
    /** Why the property policy required the change. */
    reason: AcceptedSetupPolicy<keyof ObsidianLiveSyncSettings>["reason"];
};

/**
 * Recursively copy arrays and own enumerable string-keyed properties so policy filtering cannot mutate the input.
 * Scalar values, including omitted-value placeholders, are returned unchanged.
 */
export function cloneSettingValue<T>(value: T): T {
    if (Array.isArray(value)) return value.map(cloneSettingValue) as T;
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneSettingValue(item)])) as T;
    }
    return value;
}

/** Remove the database identity from a settings payload crossing a Vault boundary. */
export function omitLocalDatabaseIdentity<T extends Partial<ObsidianLiveSyncSettings>>(
    settings: T
): Omit<T, "localDatabaseIdentity"> {
    const { localDatabaseIdentity: _localDatabaseIdentity, ...portable } = settings;
    return portable;
}

/**
 * Apply explicit setup rules to a cloned payload before it is merged into local settings.
 * Fields without a rule pass through. The change list describes edits to the payload before the merge.
 *
 * @param input Settings received from an accepted setup payload.
 * @param options Whether the payload imports credentials, which gates credential-sharing safeguards.
 * @returns The prepared payload and the policy changes made to it.
 */
export function prepareAcceptedSetupSettings(
    input: Partial<ObsidianLiveSyncSettings>,
    { importsCredentials }: { importsCredentials: boolean }
): { settings: Partial<ObsidianLiveSyncSettings>; changes: AcceptedSetupSettingChange[] } {
    const policies: SettingsPropertyPolicyTable = SETTINGS_PROPERTY_POLICY;
    const settings = cloneSettingValue(input);
    const changes: AcceptedSetupSettingChange[] = [];
    for (const key of settingKeys) {
        const rule = policies[key].acceptedSetup;
        if (!rule) continue;
        const present = Object.prototype.hasOwnProperty.call(settings, key);
        if (rule.action === "set" && (rule.whenReceived === "always" || importsCredentials)) {
            // Supply a missing value, but report no edit for an input that already matches.
            if (present && Object.is(settings[key], rule.value)) continue;
            Object.assign(settings, { [key]: rule.value });
            changes.push({ key, action: "set", reason: rule.reason });
        } else if (present) {
            // An unmet receive condition also keeps this value local to the receiver.
            delete settings[key];
            changes.push({ key, action: "omit", reason: rule.action === "omit" ? rule.reason : "LocalOnly" });
        }
    }
    return { settings, changes };
}

function copySetting<K extends keyof ObsidianLiveSyncSettings>(
    target: Partial<ObsidianLiveSyncSettings>,
    source: Partial<ObsidianLiveSyncSettings>,
    key: K
): void {
    if (key in source) target[key] = source[key];
    else delete target[key];
}

function cloneProfiles(settings: Partial<ObsidianLiveSyncSettings>): ObsidianLiveSyncSettings["remoteConfigurations"] {
    const profiles: ObsidianLiveSyncSettings["remoteConfigurations"] = {};
    for (const [id, profile] of Object.entries(settings.remoteConfigurations ?? {})) {
        Object.defineProperty(profiles, id, {
            value: { ...profile },
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return profiles;
}

/** Omit credentials and their dependent profile selections unless sharing is enabled. */
export function createMarkdownSettings(
    settings: Partial<ObsidianLiveSyncSettings>,
    includeCredentials: false
): CredentialFreeMarkdownSettings;
export function createMarkdownSettings(
    settings: Partial<ObsidianLiveSyncSettings>,
    includeCredentials?: boolean
): MarkdownSettings;
export function createMarkdownSettings(
    settings: Partial<ObsidianLiveSyncSettings>,
    includeCredentials = settings.writeCredentialsForSettingSync === true
): MarkdownSettings {
    const output: Partial<ObsidianLiveSyncSettings> = {};
    for (const key of settingKeys) {
        const action = SETTINGS_PROPERTY_POLICY[key].markdown;
        if (action === "omit" || (action === "credentials" && !includeCredentials)) continue;
        copySetting(output, settings, key);
    }
    if (output.remoteConfigurations) output.remoteConfigurations = cloneProfiles(output);
    if ("acceptUnencryptedContent" in output) {
        output.acceptUnencryptedContent = normaliseAcceptUnencryptedContent(output.acceptUnencryptedContent);
    }
    return output as MarkdownSettings;
}

/** Keep local values for properties which Markdown is not permitted to replace. */
export function mergeMarkdownSettings(
    incoming: Partial<ObsidianLiveSyncSettings>,
    current: ObsidianLiveSyncSettings
): ObsidianLiveSyncSettings {
    const merged: ObsidianLiveSyncSettings = { ...DEFAULT_SETTINGS, ...incoming };
    for (const key of settingKeys) {
        const action = SETTINGS_PROPERTY_POLICY[key].markdown;
        if (action === "omit" || (action === "credentials" && merged.writeCredentialsForSettingSync !== true)) {
            copySetting(merged, current, key);
        }
    }
    merged.remoteConfigurations = cloneProfiles(merged);
    merged.acceptUnencryptedContent = normaliseAcceptUnencryptedContent(
        Object.prototype.hasOwnProperty.call(incoming, "acceptUnencryptedContent")
            ? incoming.acceptUnencryptedContent
            : current.acceptUnencryptedContent
    );
    return merged;
}

export function selectConnectionSettings(settings: ObsidianLiveSyncSettings): ConnectionSettings {
    const connection = {} as ConnectionSettings;
    for (const key of connectionKeys) connection[key] = settings[key];
    return connection;
}

export function hasConnectionSettings(settings: ObsidianLiveSyncSettings): boolean {
    return protectedConnectionKeys.some((key) => settings[key] !== "");
}

export function clearConnectionSettings(settings: ObsidianLiveSyncSettings): void {
    for (const key of connectionKeys) settings[key] = "";
}

/** Older encrypted payloads may omit properties added by later schema versions. */
export function restoreConnectionSettings(settings: ObsidianLiveSyncSettings, payload: unknown): boolean {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
    const connection = payload as Record<string, unknown>;
    if (connectionKeys.some((key) => key in connection && typeof connection[key] !== "string")) return false;
    for (const key of connectionKeys) {
        if (key in connection) settings[key] = connection[key] as string;
    }
    return true;
}

export function omitUnpersistedSettings(settings: ObsidianLiveSyncSettings): void {
    for (const key of omittedPersistenceKeys) delete settings[key];
}

/** An empty encryption result must never be treated as a successfully encrypted value. */
export function requireConfigurationCiphertext(value: string): ConfigurationCiphertext {
    if (value === "") throw new Error("Failed to encrypt configuration. Settings were not saved.");
    return value as ConfigurationCiphertext;
}

/** Grant the persistence type only after the runtime policy has been checked. */
export function prepareSettingsForPersistence(settings: ObsidianLiveSyncSettings): PersistedSettings {
    settings.acceptUnencryptedContent = normaliseAcceptUnencryptedContent(settings.acceptUnencryptedContent);
    if (hasConnectionSettings(settings)) throw new Error("Connection settings were not prepared for persistence.");
    if (settings.encrypt && settings.passphrase !== "")
        throw new Error("The passphrase was not prepared for persistence.");
    if (settings.idDerivationVersion === 1 && settings.idDerivationKey !== "") {
        throw new Error("The ID derivation key was not prepared for persistence.");
    }
    if (omittedPersistenceKeys.some((key) => key in settings)) {
        throw new Error("Runtime settings were not removed before persistence.");
    }
    if (
        settings.configPassphraseStore !== "" &&
        Object.values(settings.remoteConfigurations).some(
            (profile) => profile.uri.trim() !== "" && !profile.isEncrypted
        )
    ) {
        throw new Error("Remote configurations were not prepared for persistence.");
    }
    return settings as PersistedSettings;
}
