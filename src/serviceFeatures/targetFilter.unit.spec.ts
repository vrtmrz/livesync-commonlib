import { describe, it, expect, beforeAll, vi } from "vitest";

import { isAcceptedAlwaysFactory, useTargetFilters } from "./targetFilter";
import { type LogFunction, createInstanceLogFunction } from "@lib/services/lib/logUtils";
import { handlers } from "@lib/services/lib/HandlerUtils";
import type { IVaultService } from "@lib/services/base/IService";
import { getStoragePathComparisonKey } from "@lib/platform/pathComparison.ts";
import type { FilePath, PathComparisonSettings } from "@lib/platform/pathTypes.ts";
const APIServiceMock = {
    addLog(message: string, level?: any) {
        // For testing, we can simply log to console or store logs in an array if needed.
        console.log(`${message}`);
    },
};
function createLogger(name: string): LogFunction {
    return createInstanceLogFunction(name, APIServiceMock as any);
}
describe("useTargetFilters", () => {
    function setup() {
        const isTargetFile = handlers<IVaultService>().bailFirstFailure("isTargetFile");
        const findPathIdentityCandidates = vi.fn(async () => []);
        const isLocalDBTarget = vi.fn(() => true);
        useTargetFilters({
            services: {
                API: { addLog: vi.fn() },
                vault: {
                    isTargetFile,
                    isIgnoredByIgnoreFile: handlers<IVaultService>().bailFirstFailure("isIgnoredByIgnoreFile"),
                    shouldCheckCaseInsensitively: () => false,
                },
                setting: {
                    currentSettings: () => ({ ignoreFiles: "", useIgnoreFiles: false }),
                    onSettingRealised: { addHandler: vi.fn() },
                },
                appLifecycle: { onLoaded: { addHandler: vi.fn() } },
                database: { localDatabase: { isTargetFile: isLocalDBTarget } },
                databaseEvents: {
                    onDatabaseHasReady: {
                        addHandler: (handler: () => Promise<boolean>): void => {
                            void handler();
                        },
                    },
                    onUnloadDatabase: { addHandler: vi.fn() },
                },
            },
            serviceModules: { storageAccess: { findPathIdentityCandidates } },
        } as unknown as Parameters<typeof useTargetFilters>[0]);
        return { isTargetFile, findPathIdentityCandidates, isLocalDBTarget };
    }

    it.each([
        ["file:/outside/vault/external.md", "FiLe:/outside/vault/external.md"],
        ["file:C:/outside/vault/external.md", "FiLe:C:/outside/vault/external.md"],
    ])("rejects %s before consulting storage or the local database", async (path, fileInfoPath) => {
        const { isTargetFile, findPathIdentityCandidates, isLocalDBTarget } = setup();
        const file: UXFileInfoStub = {
            name: "external.md",
            path: fileInfoPath as FilePath,
            stat: { size: 10, mtime: 0, ctime: 0, type: "file" },
        };

        await expect(isTargetFile(path)).resolves.toBe(false);
        await expect(isTargetFile(file)).resolves.toBe(false);
        expect(findPathIdentityCandidates).not.toHaveBeenCalled();
        expect(isLocalDBTarget).not.toHaveBeenCalled();
    });

    it("preserves a valid Vault path containing a colon", async () => {
        const { isTargetFile, isLocalDBTarget } = setup();
        const path = "meeting:notes.md";

        await expect(isTargetFile(path)).resolves.toBe(true);
        expect(isLocalDBTarget).toHaveBeenCalledWith(path, undefined);
    });
});

describe("isAcceptedAlways", () => {
    let logger: LogFunction;
    beforeAll(() => {
        logger = createLogger("TestLogger");
    });
    it("should always return true", async () => {
        const handler = isAcceptedAlwaysFactory(
            {
                services: {},
                serviceModules: {},
            },
            logger
        );
        const result = await handler("a.txt");
        expect(result).toBe(true);
    });
    // Mock vault, fileProcessing, storageAccess to test isAcceptedInFilenameDuplicationFactory, isAcceptedByIgnoreFilesFactory
});
import { isAcceptedInFilenameDuplicationFactory } from "./targetFilter";
const mockVault = {
    _caseSensitivityDisabled: false,
    shouldCheckCaseInsensitively() {
        return this._caseSensitivityDisabled;
    },
};
function createCandidateStorage(files: string[]) {
    return {
        _files: files,
        findPathIdentityCandidates(path: FilePath, policy: PathComparisonSettings) {
            const key = getStoragePathComparisonKey(path, policy);
            return Promise.resolve(
                this._files
                    .filter((candidate) => getStoragePathComparisonKey(candidate as FilePath, policy) === key)
                    .sort()
            );
        },
    };
}
describe("isAcceptedInFilenameDuplication", () => {
    let logger: LogFunction;
    beforeAll(() => {
        logger = createLogger("TestLogger");
    });
    function createHost({ caseInsensitive = false } = {}) {
        mockVault._caseSensitivityDisabled = caseInsensitive;
        return {
            services: {
                vault: mockVault,
                setting: { currentSettings: () => ({ pathNormalizationVersion: 0 }) },
            },
            serviceModules: {
                storageAccess: createCandidateStorage(["a.md", "A.md", "b.txt", "c.txt", "c.md"]),
            },
        } as any;
    }
    it("should accept duplicates and return true for duplicated files (case-sensitive setting, environment)", async () => {
        const host = createHost();
        const handler = isAcceptedInFilenameDuplicationFactory(host, logger);
        expect(await handler("a.md")).toBe(true);
        expect(await handler("A.md")).toBe(true);
        expect(await handler("b.md")).toBe(true);
    });
    it("should detect duplicates and return false for duplicated files (case-insensitive setting, environment)", async () => {
        const host = createHost({ caseInsensitive: true });
        const handler = isAcceptedInFilenameDuplicationFactory(host, logger);
        expect(await handler("a.md")).toBe(false);
        expect(await handler("A.md")).toBe(false);
        expect(await handler("b.txt")).toBe(true);
    });
    it("delegates candidate freshness to storage access", async () => {
        const host = createHost({ caseInsensitive: true });
        const handler = isAcceptedInFilenameDuplicationFactory(host, logger);
        expect(await handler("b.txt")).toBe(true);
        host.serviceModules.storageAccess._files.push("B.txt");
        expect(await handler("b.txt")).toBe(false);
    });

    it("can inspect selection independently of temporary filename collisions", async () => {
        const host = createHost({ caseInsensitive: true });
        const handler = isAcceptedInFilenameDuplicationFactory(host, logger);

        expect(await handler("a.md", { skipCaseCollisionCheck: true })).toBe(true);
        expect(await handler("a.md")).toBe(false);
    });

    it("still applies other target policies when inspecting without case-collision rejection", async () => {
        const host = createHost({ caseInsensitive: true });
        const isTargetFile = handlers<IVaultService>().bailFirstFailure("isTargetFile");
        isTargetFile.addHandler(isAcceptedInFilenameDuplicationFactory(host, logger));
        isTargetFile.addHandler(async (file) => file !== "a.md");

        expect(await isTargetFile("a.md", { skipCaseCollisionCheck: true })).toBe(false);
        expect(await isTargetFile("A.md", { skipCaseCollisionCheck: true })).toBe(true);
        expect(await isTargetFile("A.md")).toBe(false);
    });
});

import { isAcceptedByLocalDBFactory } from "./targetFilter";
describe("NFC filename duplication", () => {
    function setup(caseInsensitive: boolean) {
        const settings = { pathNormalizationVersion: 1 };
        const files = ["Caf\u00e9.md", "Cafe\u0301.md"];
        const host = {
            services: {
                setting: { currentSettings: () => settings },
                vault: { shouldCheckCaseInsensitively: () => caseInsensitive },
            },
            serviceModules: { storageAccess: createCandidateStorage(files) },
        } as any;
        return { settings, files, handler: isAcceptedInFilenameDuplicationFactory(host, createLogger("NFC")) };
    }

    it.each([false, true])(
        "rejects both canonical equivalents with case-insensitive mode %s",
        async (caseInsensitive) => {
            const { handler } = setup(caseInsensitive);
            expect(await handler("Caf\u00e9.md")).toBe(false);
            expect(await handler("Cafe\u0301.md")).toBe(false);
        }
    );

    it("refreshes its collision policy when the normalisation setting changes without a file event", async () => {
        const { handler, settings } = setup(false);
        settings.pathNormalizationVersion = 0;
        expect(await handler("Caf\u00e9.md")).toBe(true);
        settings.pathNormalizationVersion = 1;
        expect(await handler("Caf\u00e9.md")).toBe(false);
    });
});

describe("filename collision candidate lookup", () => {
    it("delegates candidate lookup with one explicit comparison policy", async () => {
        const candidateLookups: Array<{ path: string; policy: unknown }> = [];
        let wholeNameReads = 0;
        const storageAccess = {
            getFileNames: async () => {
                wholeNameReads++;
                return ["a.md"];
            },
            findPathIdentityCandidates: async (path: string, policy: unknown) => {
                candidateLookups.push({ path, policy });
                return [path];
            },
        };
        const host = {
            services: {
                setting: { currentSettings: () => ({ pathNormalizationVersion: 1 }) },
                vault: { shouldCheckCaseInsensitively: () => false },
                fileProcessing: { totalStorageFileEventCount: 0 },
            },
            serviceModules: { storageAccess },
        } as any;

        const accepted = await isAcceptedInFilenameDuplicationFactory(host, createLogger("candidate lookup"))("a.md");

        expect(accepted).toBe(true);
        expect(wholeNameReads).toBe(0);
        expect(candidateLookups).toEqual([
            {
                path: "a.md",
                policy: { pathNormalizationVersion: 1, handleFilenameCaseSensitive: true },
            },
        ]);
    });
});

describe("isAcceptedByLocalDB", () => {
    let logger: LogFunction;
    beforeAll(() => {
        logger = createInstanceLogFunction("TestLogger");
    });
    // Similar approach to test isAcceptedByLocalDBFactory by mocking database service and testing the acceptance logic based on local DB state.
    it("should return true if local DB considers the file as target, false otherwise", async () => {
        const mockDatabase = {
            localDatabase: {
                isTargetFile: (filepath: string) => filepath === "target.md",
            },
        };
        let onDatabaseReadyHandler: (() => Promise<boolean>) | null = null;
        let onDatabaseUnloadHandler: (() => Promise<boolean>) | null = null;
        const mockDatabaseEvents = {
            onDatabaseHasReady: {
                addHandler: (handler: () => Promise<boolean>) => {
                    onDatabaseReadyHandler = handler;
                },
            },
            onUnloadDatabase: {
                addHandler: (handler: () => Promise<boolean>) => {
                    onDatabaseUnloadHandler = handler;
                },
            },
        };
        const host = {
            services: {
                database: mockDatabase,
                databaseEvents: mockDatabaseEvents,
            },
            serviceModules: {},
        } as any;
        const handler = isAcceptedByLocalDBFactory(host, logger);

        const p = handler("target.md");
        expect(await Promise.race([p, Promise.resolve("timeout")])).toBe("timeout"); // DB is not ready yet, should timeout
        await onDatabaseReadyHandler!(); // Simulate DB ready
        expect(await p).toBe(true); // Now it should return true for target.md
        expect(await handler("target.md")).toBe(true);
        expect(await handler("non-target.md")).toBe(false);
        await onDatabaseUnloadHandler!(); // Simulate DB unload
        const p2 = handler("target.md");
        expect(await Promise.race([p2, Promise.resolve("timeout")])).toBe("timeout"); // DB is unloaded, should timeout
        await onDatabaseReadyHandler!(); // Simulate DB ready again
        expect(await p2).toBe(true);
    });
});
import { isAcceptedByIgnoreFilesFactory } from "./targetFilter";
import type { UXFileInfoStub } from "@lib/common/types";
describe("isAcceptedByIgnoreFiles", () => {
    const vaultFileMap = {
        "a.md": "", // ignored
        "b.md": "", // accepted
        ".gitignore": `/a.md\nc.md\nf/*.bin\nf/.gitkeep.md\n!f/.gitkeep.md\n**/c.*`, // ignorefile itself
        "f/a.md": "", // accepted
        "f/a.bin": "", // ignored
        "f/.gitkeep.md": "", // accepted due to negation
        "f2/.obsidianignore": `b.md\n`, // another ignore file in subfolder.
        "f2/b.md": "", // ignored by .obsidianignore
        "f2/e.md": "", // accepted
        "f2/c.md": "", // ignored by .gitignore with wildcard
    } as Record<string, string>;
    const acceptMap = {
        "a.md": false, // ignored
        "b.md": true, // accepted
        ".gitignore": true, // ignorefile itself should not be ignored
        "f/a.md": true, // accepted
        "f/a.bin": false, // ignored
        "f/.gitkeep.md": true, // accepted due to negation
        "f2/.obsidianignore": true, // ignore file itself should not be ignored
        "f2/b.md": false, // ignored by .obsidianignore
        "f2/e.md": true, // accepted
        "f2/c.md": false, // ignored by .gitignore with wildcard
    } as Record<string, boolean>;
    const acceptMap2 = {
        ...acceptMap,
        "f2/b.md": true,
    } as Record<string, boolean>;
    let logger: LogFunction;
    beforeAll(() => {
        logger = createLogger("TestLogger");
    });
    // Similar approach to test isAcceptedByIgnoreFilesFactory by mocking setting service, storage access and testing the acceptance logic based on ignore file state.
    let handler: (file: string | UXFileInfoStub) => Promise<boolean>;
    let readCountMap: Map<string, number>;
    let mockHost: any;
    let useIgnoreFiles = true;
    let onSettingRealisedHandler: (() => Promise<boolean>) | null = null;
    let ignoreFiles = ".gitignore, .obsidianignore,.notexistignore,.errorfile"; // default ignore files for testing
    beforeAll(async () => {
        readCountMap = new Map<string, number>();
        const mockStorageAccess = {
            getFileNames: () => Object.keys(vaultFileMap),
            isExistsIncludeHidden(pathX: string) {
                if (pathX.indexOf(".errorfile") !== -1) {
                    return true;
                }
                const path = pathX.startsWith("/") ? pathX.substring(1) : pathX;
                return Promise.resolve(path in vaultFileMap);
            },
            readHiddenFileText(pathX: string) {
                if (pathX.indexOf(".errorfile") !== -1) {
                    throw new Error("Failed to read file: " + pathX);
                }
                const path = pathX.startsWith("/") ? pathX.substring(1) : pathX;
                if (path in vaultFileMap) {
                    const count = readCountMap.get(path) || 0;
                    readCountMap.set(path, count + 1);
                    return Promise.resolve(vaultFileMap[path]);
                }
                return Promise.reject(new Error("File not found: " + path));
            },
        };

        const mockSetting = {
            currentSettings() {
                return {
                    useIgnoreFiles: useIgnoreFiles,
                    ignoreFiles: ignoreFiles,
                };
            },
            onSettingRealised: {
                addHandler: (handler: () => Promise<boolean>) => {
                    onSettingRealisedHandler = handler;
                },
            },
        };
        const mockAppLifecycle = {
            onLoaded: {
                addHandler: (handler: () => Promise<boolean>) => {
                    void handler();
                },
            },
        };

        mockHost = {
            services: {
                setting: mockSetting,
                appLifecycle: mockAppLifecycle,
            },
            serviceModules: {
                storageAccess: mockStorageAccess,
            },
        } as any;
        handler = isAcceptedByIgnoreFilesFactory(mockHost, logger);
        await onSettingRealisedHandler!(); // Simulate settings realised to load ignore files
    });
    describe("acceptance based on ignore file settings and state", () => {
        useIgnoreFiles = true;
        ignoreFiles = ".gitignore, .obsidianignore,.notexistignore,.errorfile";
        it.each(Object.keys(acceptMap))(
            "should accept or reject files based on ignore file settings and state: %s",
            async (file) => {
                expect(await handler(file)).toBe(acceptMap[file]);
            }
        );
        it.afterAll(async () => {
            // "should cache ignore file content and avoid redundant reads"
            expect(readCountMap.get(".gitignore")).toBe(2); // Initial read and explicit check of .gitignore
            expect(readCountMap.get("f2/.obsidianignore")).toBe(1); // .obsidianignore should be read once
            expect(readCountMap.get(".notexistignore")).toBe(undefined);
            expect(readCountMap.get(".errorfile")).toBe(undefined);
            // Check ignore file directly invalidate cache and reload when file is changed
            await handler("/.gitignore");
            expect(readCountMap.get(".gitignore")).toBe(3);
        });
    });
    describe("Changing ignore file settings", () => {
        it.beforeAll(async () => {
            useIgnoreFiles = true;
            ignoreFiles = ".gitignore,.notexistignore,.errorfile";
            await onSettingRealisedHandler!(); // Simulate settings change to update ignore files
        });
        it.each(Object.keys(acceptMap2))(
            "should accept or reject files based on ignore file settings and state: %s",
            async (file) => {
                expect(await handler(file)).toBe(acceptMap2[file]);
            }
        );
    });
    describe("disabling ignore files", () => {
        it("should accept all files when ignore files are disabled", async () => {
            useIgnoreFiles = false;
            await onSettingRealisedHandler!(); // Simulate settings change to disable ignore files
            for (const file of Object.keys(acceptMap)) {
                expect(await handler(file)).toBe(true);
            }
        });
    });
});

describe("Git ignore file settings", () => {
    function setup(files: Map<string, string>, names = ".gitignore, .dockerignore") {
        const readHiddenFileText = vi.fn(async (path: string) => files.get(path.replace(/^\//, ""))!);
        const host = {
            services: {
                setting: {
                    currentSettings: () => ({ useIgnoreFiles: true, ignoreFiles: names }),
                    onSettingRealised: { addHandler: vi.fn() },
                },
                appLifecycle: { onLoaded: { addHandler: vi.fn() } },
            },
            serviceModules: {
                storageAccess: {
                    isExistsIncludeHidden: async (path: string) => files.has(path.replace(/^\//, "")),
                    readHiddenFileText,
                },
            },
        } as unknown as Parameters<typeof isAcceptedByIgnoreFilesFactory>[0];
        return { handler: isAcceptedByIgnoreFilesFactory(host, vi.fn()), readHiddenFileText };
    }

    it("uses Git rules for both configured names and leaves excluded subdirectories unread", async () => {
        const files = new Map([
            [".gitignore", "!conflict.md\r\nbuild/\r\n"],
            [".dockerignore", "conflict.md\r\n*.log\r\n"],
            ["build/.dockerignore", "!keep.md\r\n"],
        ]);
        const { handler, readHiddenFileText } = setup(files);

        await expect(handler("conflict.md")).resolves.toBe(true);
        await expect(handler("notes/.trace.LOG")).resolves.toBe(false);
        await expect(handler("build/keep.md")).resolves.toBe(false);
        expect(readHiddenFileText).not.toHaveBeenCalledWith("build/.dockerignore");
        await expect(setup(files, ".dockerignore, .gitignore").handler("conflict.md")).resolves.toBe(false);
    });

    it("preserves spaces in patterns and reloads an edited root rule file", async () => {
        const files = new Map([[".gitignore", " note.md\r\nname\\ \r\n"]]);
        const { handler, readHiddenFileText } = setup(files);

        await expect(handler(" note.md")).resolves.toBe(false);
        await expect(handler("name ")).resolves.toBe(false);
        await expect(handler("note.md")).resolves.toBe(true);
        expect(readHiddenFileText).toHaveBeenCalledTimes(1);

        files.set(".gitignore", "note.md\r\n");
        await handler(".gitignore");
        await expect(handler("note.md")).resolves.toBe(false);
        await expect(handler(" note.md")).resolves.toBe(true);
        expect(readHiddenFileText).toHaveBeenCalledTimes(2);
    });

    it("caches rule files separately in directories whose names differ only by case", async () => {
        const files = new Map([
            ["Notes/.gitignore", "first.md"],
            ["notes/.gitignore", "second.md"],
        ]);
        const { handler } = setup(files);

        await expect(handler("Notes/first.md")).resolves.toBe(false);
        await expect(handler("notes/first.md")).resolves.toBe(true);
        await expect(handler("notes/second.md")).resolves.toBe(false);
    });
});
