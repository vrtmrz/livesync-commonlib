import { LOG_LEVEL_DEBUG, LOG_LEVEL_VERBOSE, type UXFileInfoStub } from "@lib/common/types";
import { createInstanceLogFunction, type LogFunction } from "@lib/services/lib/logUtils";
import { getStoragePathFromUXFileInfo } from "@lib/common/typeUtils";
import { isAcceptedAll, isDisallowedVaultPathScheme } from "@lib/string_and_binary/path";

import type { NecessaryServices } from "@lib/interfaces/ServiceModule";
import type { IVaultService } from "@lib/services/base/IService";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { getPathNormalizationVersion } from "@lib/common/pathNormalization";

/**
 * This is a simple handler that accepts all files.
 */
export function isAcceptedAlwaysFactory(host: NecessaryServices<never, never>, log: LogFunction) {
    return (file: string | UXFileInfoStub) => {
        log("File is target finally: " + getStoragePathFromUXFileInfo(file), LOG_LEVEL_DEBUG);
        return Promise.resolve(true);
    };
}

/**
 * Check if a file is accepted based on filename duplication in the vault.
 */
export function isAcceptedInFilenameDuplicationFactory(
    host: NecessaryServices<"vault" | "setting", "storageAccess">,
    log: LogFunction
) {
    return async function isAcceptedInFilenameDuplication(
        file: string | UXFileInfoStub,
        options?: Parameters<IVaultService["isTargetFile"]>[1]
    ): Promise<boolean> {
        if (options?.skipCaseCollisionCheck) return true;
        const policy = {
            pathNormalizationVersion: getPathNormalizationVersion(host.services.setting.currentSettings()),
            handleFilenameCaseSensitive: !host.services.vault.shouldCheckCaseInsensitively(),
        };
        const filepath = getStoragePathFromUXFileInfo(file);
        const candidates = await host.serviceModules.storageAccess.findPathIdentityCandidates(filepath, policy);
        if (candidates.length > 1) {
            log("File path identity collision: " + candidates.map((path) => JSON.stringify(path)).join(", "));
            return false;
        }
        log("File is not duplicated: " + filepath, LOG_LEVEL_DEBUG);
        return true;
    };
}
/**
 * Check if a file is accepted by the local database (e.g., not rejected by the local DB's target file check).
 * Local database responsible for non-internal files, syncOnlyRegEx, syncIgnoreRegEx
 * This possibly should be separated.
 */
export function isAcceptedByLocalDBFactory(
    host: NecessaryServices<"database" | "databaseEvents", never>,
    log: LogFunction
) {
    const database = host.services.database;
    const databaseEvents = host.services.databaseEvents;

    let isReady = promiseWithResolvers<void>();
    databaseEvents.onDatabaseHasReady.addHandler(() => {
        isReady.resolve();
        return Promise.resolve(true);
    });
    databaseEvents.onUnloadDatabase.addHandler(() => {
        isReady = promiseWithResolvers<void>();
        return Promise.resolve(true);
    });
    return async (file: string | UXFileInfoStub, options?: { internalFileEvent?: boolean }): Promise<boolean> => {
        // If DB is not ready, we might consider it not accepted or handle gracefully.
        await isReady.promise;
        const filepath = getStoragePathFromUXFileInfo(file);
        // Assuming DB exists for this check based on original logic.
        if (!(await Promise.resolve(database.localDatabase.isTargetFile(filepath, options?.internalFileEvent)))) {
            log("File is not target by local DB: " + filepath);
            return false;
        }
        log("File is target by local DB: " + filepath, LOG_LEVEL_DEBUG);
        return true;
    };
}

/**
 * Factory function to create the isAcceptedByIgnoreFiles handler.
 * This handler checks if a file is ignored based on the ignore files specified in the settings.
 * It also caches the ignore file contents for performance and listens to settings changes to invalidate the cache.
 */
export function isAcceptedByIgnoreFilesFactory(
    host: NecessaryServices<"setting" | "appLifecycle", "storageAccess">,
    log: LogFunction
) {
    let ignoreFiles: string[] = [];
    // Invalidate equivalent spellings after a change without sharing rule contents
    // between physically distinct paths on case-sensitive storage.
    const ignoreFileCache = new Map<string, Map<string, readonly string[] | false>>();
    const refreshSettings = () => {
        const settings = host.services.setting.currentSettings();
        ignoreFiles = (settings?.ignoreFiles ?? "")
            .split(",")
            .map((name) => name.trim())
            .filter((name) => name.length > 0);
        ignoreFileCache.clear();
        return Promise.resolve(true);
    };
    const getIgnoreFile = async (path: string): Promise<readonly string[] | false> => {
        const relativePath = path.replace(/^\//, "");
        const key = relativePath.toLowerCase();
        let files = ignoreFileCache.get(key);
        if (!files) {
            files = new Map();
            ignoreFileCache.set(key, files);
        }
        const cached = files.get(relativePath);
        if (cached !== undefined) {
            return cached;
        }
        try {
            if (!(await host.serviceModules.storageAccess.isExistsIncludeHidden(path))) {
                log(`[ignore] Ignore file does not exist: ${path}`, LOG_LEVEL_DEBUG);
                files.set(relativePath, false);
                return false;
            }
            const text = await host.serviceModules.storageAccess.readHiddenFileText(path);
            const rules = Object.freeze(text.split(/\r?\n/));
            files.set(relativePath, rules);
            log(`[ignore] Ignore file loaded: ${path}`, LOG_LEVEL_VERBOSE);
            return rules;
        } catch (ex) {
            log(`[ignore] Failed to read ignore file ${path}`);
            log(ex, LOG_LEVEL_VERBOSE);
            return false;
        }
    };
    host.services.setting.onSettingRealised.addHandler(refreshSettings);
    host.services.appLifecycle.onLoaded.addHandler(refreshSettings);
    void refreshSettings();
    return async function isAcceptedByIgnoreFiles(file: string | UXFileInfoStub): Promise<boolean> {
        const settings = host.services.setting.currentSettings();
        if (!settings.useIgnoreFiles) {
            return true;
        }
        const filepath = getStoragePathFromUXFileInfo(file);
        // Re-read an ignore file when its path is evaluated after a change.
        ignoreFileCache.delete(filepath.replace(/^\//, "").toLowerCase());
        log("Checking ignore files for: " + filepath, LOG_LEVEL_DEBUG);
        if (!(await isAcceptedAll(filepath, ignoreFiles, (filename) => getIgnoreFile(filename)))) {
            log("File is ignored by ignore files: " + filepath);
            return false;
        }
        log("File is not ignored by ignore files: " + filepath, LOG_LEVEL_DEBUG);
        return true;
    };
}

export function useTargetFilters(
    host: NecessaryServices<
        "API" | "vault" | "fileProcessing" | "setting" | "appLifecycle" | "database" | "databaseEvents",
        "storageAccess"
    >
) {
    const logger = createInstanceLogFunction("SFTargetFilter", host.services.API);
    host.services.vault.isTargetFile.addHandler(async (file) => {
        const path = typeof file === "string" ? file : file.path;
        return !isDisallowedVaultPathScheme(path);
    }, 0);
    const services = host.services;
    const serviceModules = host.serviceModules;
    // Bind Middleware Functions
    // 1. Duplication Check
    const _isAcceptedFilenameDuplication = isAcceptedInFilenameDuplicationFactory(
        {
            services: {
                context: services.context,
                vault: services.vault,
                setting: services.setting,
            },
            serviceModules: { storageAccess: serviceModules.storageAccess },
        },
        logger
    );

    // 2. Ignore File Check
    const _isAcceptedByIgnoreFiles = isAcceptedByIgnoreFilesFactory(
        {
            services: { context: services.context, setting: services.setting, appLifecycle: services.appLifecycle },
            serviceModules: { storageAccess: serviceModules.storageAccess },
        },
        logger
    );

    // 3. Local DB Check
    const _isAcceptedByLocalDB = isAcceptedByLocalDBFactory(
        {
            services: { context: services.context, database: services.database, databaseEvents: services.databaseEvents },
            serviceModules: {},
        },
        logger
    );

    // 4. Final Check
    const _isAcceptedAlways = isAcceptedAlwaysFactory(
        {
            services: { context: services.context },
            serviceModules: {},
        },
        logger
    );

    // Register Handlers
    services.vault.isTargetFile.addHandler(_isAcceptedFilenameDuplication, 10);
    services.vault.isTargetFile.addHandler(_isAcceptedByIgnoreFiles, 20);
    services.vault.isTargetFile.addHandler(_isAcceptedByLocalDB, 30);
    // Meaningless. but just to be testing.
    services.vault.isTargetFile.addHandler(_isAcceptedAlways, 100);

    const isTargetIgnored = async (file: string | UXFileInfoStub) => {
        const result = await _isAcceptedByIgnoreFiles(file);
        return !result;
    };

    services.vault.isIgnoredByIgnoreFile.addHandler(isTargetIgnored);
}
