import type { CommonlibMessageKey } from "@lib/services/base/CommonlibMessages";
import { englishMessageTranslator, type MessageTranslator } from "@lib/services/base/MessageTranslator";
import {
    DEFAULT_SETTINGS,
    configurationNames,
    type ConfigurationItem,
    type ObsidianLiveSyncSettings,
} from "./types.ts";

type ExtractPropertiesByType<T, U> = {
    [K in keyof T as T[K] extends U ? K : never]: T[K] extends U ? K : never;
};

export type FilterStringKeys<T> = keyof ExtractPropertiesByType<T, string | undefined>;

export type FilterBooleanKeys<T> = keyof ExtractPropertiesByType<T, boolean | undefined>;

export type FilterNumberKeys<T> = keyof ExtractPropertiesByType<T, number | undefined>;

import type { FilePath, FilePathWithPrefixLC, FilePathWithPrefix, DocumentID } from "./models/db.type.ts";

export type { FilePath, FilePathWithPrefixLC, FilePathWithPrefix, DocumentID };

/**
 * Self-hosted LiveSync settings pane items.
 */
export type OnDialogSettings = {
    configPassphrase: string;
    preset: "" | "PERIODIC" | "LIVESYNC" | "DISABLE";
    syncMode: "ONEVENTS" | "PERIODIC" | "LIVESYNC";
    dummy: number;
    deviceAndVaultName: string;
};

/**
 * Default settings for the OnDialogSettings.
 * Not used for the common library, but used for the Obsidian plugin.
 */
export const OnDialogSettingsDefault: OnDialogSettings = {
    configPassphrase: "",
    preset: "",
    syncMode: "ONEVENTS",
    dummy: 0,
    deviceAndVaultName: "",
};
export const AllSettingDefault = { ...DEFAULT_SETTINGS, ...OnDialogSettingsDefault };

export type AllSettings = ObsidianLiveSyncSettings & OnDialogSettings;
export type AllStringItemKey = FilterStringKeys<AllSettings>;
export type AllNumericItemKey = FilterNumberKeys<AllSettings>;
export type AllBooleanItemKey = FilterBooleanKeys<AllSettings>;
export type AllSettingItemKey = AllStringItemKey | AllNumericItemKey | AllBooleanItemKey;

export type ValueOf<T extends AllSettingItemKey> = T extends AllStringItemKey
    ? string
    : T extends AllNumericItemKey
      ? number
      : T extends AllBooleanItemKey
        ? boolean
        : AllSettings[T];

export const SettingInformation: Partial<Record<keyof AllSettings, ConfigurationItem>> = {
    liveSync: {
        name: "Sync Mode",
    },
    couchDB_URI: {
        name: "Server URI",
        placeHolder: "https://........",
    },
    couchDB_USER: {
        name: "Username",
        desc: "username",
    },
    couchDB_PASSWORD: {
        name: "Password",
        desc: "password",
        isHidden: true,
    },
    couchDB_DBNAME: {
        name: "Database Name",
    },
    passphrase: {
        name: "Passphrase",
        desc: "Encryption passphrase. If changed, you should overwrite the server's database with the new (encrypted) files.",
        isHidden: true,
    },
    showStatusOnEditor: {
        name: "Show status inside the editor",
        desc: "Requires restart of Obsidian.",
    },
    showOnlyIconsOnEditor: {
        name: "Show status as icons only",
    },
    showStatusOnStatusbar: {
        name: "Show status on the status bar",
        desc: "Requires restart of Obsidian.",
    },
    lessInformationInLog: {
        name: "Show only notifications",
        desc: "Disables logging, only shows notifications. Please disable if you report an issue.",
    },
    showVerboseLog: {
        name: "Verbose Log",
        desc: "Show verbose log. Please enable if you report an issue.",
    },
    hashCacheMaxCount: {
        name: "Memory cache size (by total items)",
    },
    hashCacheMaxAmount: {
        name: "Memory cache size (by total characters)",
        desc: "(Mega chars)",
    },
    writeCredentialsForSettingSync: {
        name: "Write credentials in the file",
        desc: "(Not recommended) If set, credentials will be stored in the file.",
    },
    notifyAllSettingSyncFile: {
        name: "Notify all setting files",
    },
    configPassphrase: {
        name: "Passphrase of sensitive configuration items",
        desc: "SettingService.ConfigurationPassphraseDeviceLocalDescription",
    },
    configPassphraseStore: {
        name: "Encrypting sensitive configuration items",
    },
    syncOnSave: {
        name: "Sync on Save",
        desc: "Starts synchronisation when a file is saved.",
    },
    syncOnEditorSave: {
        name: "Sync on Editor Save",
        desc: "When you save a file in the editor, start a sync automatically",
    },
    keepReplicationActiveInBackground: {
        name: "Keep replication active in the background",
        desc: "Desktop only; uses more battery and network.",
    },
    allowSleepDuringSynchronisation: {
        name: "Allow sleep during synchronisation",
        desc: "Allow the operating system to sleep while finite synchronisation operations are in progress.",
    },
    allowSleepDuringSynchronisationOnDesktop: {
        name: "Allow sleep during synchronisation on the desktop",
        desc: "Desktop only. Allow sleep on this device even when the general option is disabled.",
    },
    syncOnFileOpen: {
        name: "Sync on File Open",
        desc: "Forces the file to be synced when opened.",
    },
    syncOnStart: {
        name: "Sync on Startup",
        desc: "Automatically Sync all files when opening Obsidian.",
    },
    strictContentCheckOnStartup: {
        name: "Strict content check on startup",
        desc: "Compare file contents even when modification time and size match. This can slow startup in large vaults.",
    },
    syncAfterMerge: {
        name: "Sync after merging file",
        desc: "Sync automatically after merging files",
    },
    trashInsteadDelete: {
        name: "Use the trash bin",
        desc: "Move remotely deleted files to the trash, instead of deleting. (This setting is ineffective from Obsidian v1.7.2 onwards, as deletion always respects your Obsidian preferences.)",
    },
    doNotDeleteFolder: {
        name: "Keep empty folder",
        desc: "Should we keep folders that don't have any files inside?",
    },
    resolveConflictsByNewerFile: {
        name: "(BETA) Always overwrite with a newer file",
        desc: "Testing only - Resolve file conflicts by syncing newer copies of the file, this can overwrite modified files. Be Warned.",
    },
    checkConflictOnlyOnOpen: {
        name: "Delay conflict resolution of inactive files",
        desc: "Should we only check for conflicts when a file is opened?",
    },
    showMergeDialogOnlyOnActive: {
        name: "Delay merge conflict prompt for inactive files.",
        desc: "Should we prompt you about conflicting files when a file is opened?",
    },
    disableMarkdownAutoMerge: {
        name: "Always prompt merge conflicts",
        desc: "Should we prompt you for every single merge, even if we can safely merge automatcially?",
    },
    writeDocumentsIfConflicted: {
        name: "Apply Latest Change if Conflicting",
        desc: "Enable this option to automatically apply the most recent change to documents even when it conflicts",
    },
    syncInternalFilesInterval: {
        name: "Scan hidden files periodically",
        desc: "Seconds, 0 to disable",
    },
    batchSave: {
        name: "Batch database update",
        desc: "Reducing the frequency with which on-disk changes are reflected into the DB",
    },
    batchSaveInLiveSync: {
        name: "Batch database updates in LiveSync mode",
        desc: "Wait for a bounded local quiet period before processing file updates in LiveSync mode, reducing intermediate database updates while delaying their reflection to remote devices.",
    },
    useCoordinatedGC: {
        name: "Use Coordinated Garbage Collection",
    },
    readChunksOnline: {
        name: "Fetch chunks on demand",
        desc: "(ex. Read chunks online) If this option is enabled, LiveSync reads chunks online directly instead of replicating them locally. Increasing Custom chunk size is recommended.",
    },
    syncMaxSizeInMB: {
        name: "Maximum file size",
        desc: "(MB) If this is set, changes to local and remote files that are larger than this will be skipped. If the file becomes smaller again, a newer one will be used.",
    },
    useIgnoreFiles: {
        name: "(Beta) Use ignore files",
        desc: "If this is set, changes to local files which are matched by the ignore files will be skipped. Remote changes are determined using local ignore files.",
    },
    ignoreFiles: {
        name: "Ignore files",
        desc: "Comma-separated filenames using `.gitignore` rules, such as `.gitignore, .obsidianignore`.",
    },
    batch_size: {
        name: "Batch size",
        desc: "Number of changes to sync at a time. Defaults to 50. Minimum is 2.",
    },
    batches_limit: {
        name: "Batch limit",
        desc: "Number of batches to process at a time. Defaults to 40. Minimum is 2. This along with batch size controls how many docs are kept in memory at a time.",
    },
    useTimeouts: {
        name: "Use timeouts instead of heartbeats",
        desc: "If this option is enabled, PouchDB will hold the connection open for 60 seconds, and if no change arrives in that time, close and reopen the socket, instead of holding it open indefinitely. Useful when a proxy limits request duration but can increase resource usage.",
    },
    concurrencyOfReadChunksOnline: {
        name: "Batch size of on-demand fetching",
    },
    minimumIntervalOfReadChunksOnline: {
        name: "The delay for consecutive on-demand fetches",
    },
    suspendFileWatching: {
        name: "Suspend file watching",
        desc: "Stop watching for file changes.",
    },
    suspendParseReplicationResult: {
        name: "Suspend database reflecting",
        desc: "Stop reflecting database changes to storage files.",
    },
    writeLogToTheFile: {
        name: "Write logs into the file",
        desc: "Warning! This will have a serious impact on performance. And the logs will not be synchronised under the default name. Please be careful with logs; they often contain your confidential information.",
    },
    deleteMetadataOfDeletedFiles: {
        name: "Do not keep metadata of deleted files.",
    },
    useIndexedDBAdapter: {
        name: "(Obsolete) Use an old adapter for compatibility",
        desc: "Before v0.17.16, we used an old adapter for the local database. Now the new adapter is preferred. However, it needs local database rebuilding. Please disable this toggle when you have enough time. If leave it enabled, also while fetching from the remote database, you will be asked to disable this.",
        obsolete: true,
    },
    watchInternalFileChanges: {
        name: "Scan changes on customization sync",
        desc: "Do not use internal API",
    },
    doNotSuspendOnFetching: {
        name: "Fetch database with previous behaviour",
    },
    disableCheckingConfigMismatch: {
        name: "Do not check configuration mismatch before replication",
    },
    usePluginSync: {
        name: "Enable customization sync",
    },
    autoSweepPlugins: {
        name: "Scan customization automatically",
        desc: "Scan customization before replicating.",
    },
    autoSweepPluginsPeriodic: {
        name: "Scan customization periodically",
        desc: "Scan customization every 1 minute.",
    },
    notifyPluginOrSettingUpdated: {
        name: "Notify customized",
        desc: "Notify when other device has newly customized.",
    },
    remoteType: {
        name: "Active Remote Type",
        desc: "Remote server type",
    },
    endpoint: {
        name: "Endpoint URL",
        placeHolder: "https://........",
    },
    accessKey: {
        name: "Access Key",
    },
    secretKey: {
        name: "Secret Key",
        isHidden: true,
    },
    region: {
        name: "Region",
        placeHolder: "auto",
    },
    bucket: {
        name: "Bucket Name",
    },
    useCustomRequestHandler: {
        name: "Use Custom HTTP Handler",
        desc: "Enable this if your Object Storage doesn't support CORS",
    },
    maxChunksInEden: {
        name: "Maximum Incubating Chunks",
        desc: "The maximum number of chunks that can be incubated within the document. Chunks exceeding this number will immediately graduate to independent chunks.",
    },
    maxTotalLengthInEden: {
        name: "Maximum Incubating Chunk Size",
        desc: "The maximum total size of chunks that can be incubated within the document. Chunks exceeding this size will immediately graduate to independent chunks.",
    },
    maxAgeInEden: {
        name: "Maximum Incubation Period",
        desc: "The maximum duration for which chunks can be incubated within the document. Chunks exceeding this period will graduate to independent chunks.",
    },
    settingSyncFile: {
        name: "Filename",
        desc: "Save settings to a markdown file. You will be notified when new settings arrive. You can set different files by the platform.",
    },
    preset: {
        name: "Presets",
        desc: "Apply preset configuration",
    },
    syncMode: {
        name: "Sync Mode",
    },
    periodicReplicationInterval: {
        name: "Periodic Sync interval",
        desc: "Interval (sec)",
    },
    syncInternalFilesBeforeReplication: {
        name: "Scan for hidden files before replication",
    },
    automaticallyDeleteMetadataOfDeletedFiles: {
        name: "Delete old metadata of deleted files on start-up",
        desc: "(Days passed, 0 to disable automatic-deletion)",
    },
    additionalSuffixOfDatabaseName: {
        name: "Database suffix",
        desc: "LiveSync could not handle multiple vaults which have same name without different prefix, This should be automatically configured.",
    },
    hashAlg: {
        name: configurationNames["hashAlg"]?.name || "",
        desc: "xxhash64 is the current default.",
    },
    deviceAndVaultName: {
        name: "Device name",
        desc: "Unique name between all synchronized devices. To edit this setting, please disable customization sync once.",
    },
    displayLanguage: {
        name: "Display Language",
        desc: 'Not all messages have been translated. And, please revert to "Default" when reporting errors.',
    },
    enableChunkSplitterV2: {
        name: "Use splitting-limit-capped chunk splitter",
        desc: "If enabled, chunks will be split into no more than 100 items. However, dedupe is slightly weaker.",
    },
    disableWorkerForGeneratingChunks: {
        name: "Do not split chunks in the background",
        desc: "If disabled(toggled), chunks will be split on the UI thread (Previous behaviour).",
    },
    processSmallFilesInUIThread: {
        name: "Process small files in the foreground",
        desc: "If enabled, the file under 1kb will be processed in the UI thread.",
    },
    batchSaveMinimumDelay: {
        name: "Minimum delay for batch database updating",
        desc: "Seconds. The quiet period after the latest pending update before local database processing becomes due.",
    },
    batchSaveMaximumDelay: {
        name: "Maximum delay for batch database updating",
        desc: "Seconds. The maximum intentional wait from the first pending update before local database processing becomes due. This does not guarantee when database processing, network delivery, or reflection to another device will complete.",
    },
    notifyThresholdOfRemoteStorageSize: {
        name: "Notify when the estimated remote storage size exceeds on start up",
        desc: "MB (0 to disable).",
    },
    usePluginSyncV2: {
        name: "Enable per-file customization sync",
        desc: "If enabled, efficient per-file customization sync will be used. A minor migration is required when enabling this feature, and all devices must be updated to v0.23.18. Enabling this feature will result in losing compatibility with older versions.",
    },
    handleFilenameCaseSensitive: {
        name: "Handle files as Case-Sensitive",
        desc: "If this enabled, All files are handled as case-Sensitive (Previous behaviour).",
    },
    doNotUseFixedRevisionForChunks: {
        name: "Content-derived chunk revisions (obsolete setting)",
        desc: "Chunk revisions are always derived from their content. This stored key is retained only for compatibility.",
    },
    sendChunksBulkMaxSize: {
        name: "Maximum request size for manually resending chunks",
        desc: "MB per request",
    },
    useAdvancedMode: {
        name: "Enable advanced features",
        // desc: "Enable advanced mode"
    },
    usePowerUserMode: {
        name: "Enable poweruser features",
        // desc: "Enable power user mode",
        // level: LEVEL_ADVANCED
    },
    useEdgeCaseMode: {
        name: "Enable edge case treatment features",
    },
    enableDebugTools: {
        name: "Enable Developers' Debug Tools (If available).",
        desc: "While enabled, it causes very performance impact but debugging replication testing and other features will be enabled. Please disable this if you have not read the source code. Requires restart of Obsidian. Sometimes there is no implementation.",
    },
    suppressNotifyHiddenFilesChange: {
        name: "Suppress notification of hidden files change",
        desc: "If enabled, the notification of hidden files change will be suppressed.",
    },
    syncMinimumInterval: {
        name: "Minimum interval for syncing",
        desc: "The minimum interval for automatic synchronisation on event.",
    },
    useRequestAPI: {
        name: "Use Request API to avoid `inevitable` CORS problem",
        desc: "If enabled, the request API will be used to avoid `inevitable` CORS problems. This is a workaround and may not work in all cases. PLEASE READ THE DOCUMENTATION BEFORE USING THIS OPTION. This is a less-secure option.",
    },
    useCouchDBCacheControlHeadersOnly: {
        name: "Use headers only for HTTP cache control (compatibility)",
        desc: "Remove the query parameter used to invalidate cached responses (the same URL behaviour as in 1.0.44 and earlier). Enable only if your CouchDB server or proxy rejects the additional cache query parameter. Older cached encrypted responses may then be reused after a remote Rebuild.",
    },
    hideFileWarningNotice: {
        name: "Show status icon instead of file warnings banner",
        desc: "If enabled, the ⛔ icon will be shown inside the status instead of the file warnings banner. No details will be shown.",
    },
    networkWarningStyle: {
        name: "Network warning style",
        desc: "How to display network errors when the sync server is unreachable.",
    },
    bucketPrefix: {
        name: "File prefix on the bucket",
        desc: "Effectively a directory. Should end with `/`. e.g., `vault-name/`.",
    },
    chunkSplitterVersion: {
        name: "Chunk Splitter",
        desc: "Now we can choose how to split the chunks; V3 is the most efficient. If you have troubled, please make this Default or Legacy.",
    },
    processSizeMismatchedFiles: {
        name: "Process files even if seems to be corrupted",
        desc: "You can enable this setting to process the files with size mismatches, these files can be created by some APIs or integrations.",
    },
    forcePathStyle: {
        name: "Enable forcePathStyle",
        desc: "If enabled, the forcePathStyle option will be used for bucket operations.",
    },
    P2P_AutoBroadcast: {
        name: "Automatically broadcast changes to connected peers",
        desc: "If enabled, changes will be automatically broadcasted to all connected peers. Notified peers will start fetching the changes.",
    },
    P2P_AutoStart: {
        name: "Automatically start P2P connection on launch",
        desc: "If enabled, the P2P connection will be automatically started when the application launches.",
    },
    P2P_Enabled: {
        name: "Enable P2P Synchronization",
    },
    maxMTimeForReflectEvents: {
        name: "Maximum file modification time for reflected file events",
        desc: "Files with modification times greater than this value (in seconds since the Unix epoch) will not have their events reflected. Set to 0 to disable this limit.",
    },
};
type SettingLabelTranslator = MessageTranslator;

function translateInfo(
    infoSrc: ConfigurationItem | undefined | false,
    translate: SettingLabelTranslator = englishMessageTranslator
) {
    if (!infoSrc) return false;
    const info = { ...infoSrc };
    info.name = translate(info.name as CommonlibMessageKey);
    if (info.desc) {
        info.desc = translate(info.desc as CommonlibMessageKey);
    }
    return info;
}
function _getConfig(key: AllSettingItemKey) {
    if (key in configurationNames) {
        return configurationNames[key as keyof ObsidianLiveSyncSettings];
    }
    if (key in SettingInformation) {
        return SettingInformation[key as keyof ObsidianLiveSyncSettings];
    }
    return false;
}
export function getConfig(key: AllSettingItemKey, translate?: SettingLabelTranslator) {
    return translateInfo(_getConfig(key), translate);
}
export function getConfName(key: AllSettingItemKey, translate?: SettingLabelTranslator) {
    const conf = getConfig(key, translate);
    if (!conf) return `${key} (No info)`;
    return conf.name;
}
