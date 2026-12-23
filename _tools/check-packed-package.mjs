#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { advisory, checkConsumerAudit, pouchOverrides } from "./consumer-audit.mjs";
import { assertIos15Compatible } from "./ios-compatibility.mjs";
import { loadOctagonalWheelsCandidate } from "./packed-dependency-candidate.mjs";

const octagonalWheelsCandidate = await loadOctagonalWheelsCandidate(process.argv.slice(2));

const root = resolve(new URL("..", import.meta.url).pathname);
const packageDirectory = resolve(root, ".package");
const artefactDirectory = resolve(root, "artifacts");
const consumerDirectory = resolve(root, ".package-consumer");
const packageName = "@vrtmrz/livesync-commonlib";
const inventory = JSON.parse(await readFile(resolve(root, "docs/migration/downstream-imports.json"), "utf8"));

function formatFileMode(mode) {
    return typeof mode === "number" ? mode.toString(8).padStart(4, "0") : String(mode);
}

function normalisePackagePath(path) {
    return path.replace(/^\.\//u, "");
}

function run(command, args, options = {}) {
    return execFileSync(command, args, {
        cwd: options.cwd ?? root,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1" },
        stdio: options.capture === false ? "inherit" : ["ignore", "pipe", "pipe"],
    });
}

async function runCapturedToFile(command, args, outputPath) {
    const output = await open(outputPath, "w");
    try {
        execFileSync(command, args, {
            cwd: root,
            env: { ...process.env, NO_COLOR: "1" },
            stdio: ["ignore", output.fd, "pipe"],
        });
    } finally {
        await output.close();
    }
    const captured = await readFile(outputPath, "utf8");
    await rm(outputPath, { force: true });
    return captured;
}

async function writeConsumerFile(relativePath, contents) {
    const path = resolve(consumerDirectory, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
}

await rm(consumerDirectory, { recursive: true, force: true });
await mkdir(consumerDirectory, { recursive: true });
await mkdir(artefactDirectory, { recursive: true });

const packResultPath = resolve(artefactDirectory, ".npm-pack-result.json");
const packed = JSON.parse(
    await runCapturedToFile(
        "npm",
        ["pack", packageDirectory, "--json", "--pack-destination", artefactDirectory],
        packResultPath
    )
)[0];
assert.equal(packed.name, packageName);
assert.ok(packed.size > 0, "The packed package must not be empty.");
const generatedManifest = JSON.parse(await readFile(resolve(packageDirectory, "package.json"), "utf8"));
const workerRoutes = generatedManifest.exports["./compat/worker/bgWorker"];
for (const condition of ["browser", "node", "default"]) {
    assert.equal(generatedManifest.imports["#worker"][condition], workerRoutes[condition]);
}
assert.ok(
    Object.hasOwn(generatedManifest.exports, "./hashing"),
    "Chunk hashing must be available through the focused hashing entry."
);
assert.ok(Object.hasOwn(generatedManifest.exports, "./storage"), "Path resolution requires a host-neutral entry.");
assert.ok(Object.hasOwn(generatedManifest.exports, "./diagnostics"), "Database diagnostics require a focused entry.");
assert.ok(packed.files.some(({ path }) => path === "docs/database-diagnostics.md"));
const declaredBinTargets = new Set(
    (typeof generatedManifest.bin === "string"
        ? [generatedManifest.bin]
        : Object.values(generatedManifest.bin ?? {})
    ).map(normalisePackagePath)
);
for (const file of packed.files) {
    const expectedMode = declaredBinTargets.has(normalisePackagePath(file.path)) ? 0o755 : 0o644;
    assert.equal(
        file.mode,
        expectedMode,
        `Packed file '${file.path}' has mode ${formatFileMode(file.mode)}; expected ${formatFileMode(expectedMode)}.`
    );
}
assert.equal(
    generatedManifest.types,
    "./dist/index.d.ts",
    "The generated package manifest must declare its root type entry for legacy TypeScript resolution."
);
assert.ok(
    generatedManifest.typesVersions?.["*"],
    "The generated package manifest must include typesVersions for legacy TypeScript resolution."
);
const exportedSubpaths = Object.keys(generatedManifest.exports)
    .filter((subpath) => subpath !== "." && subpath !== "./package.json")
    .map((subpath) => subpath.slice(2))
    .sort();
assert.deepEqual(
    Object.keys(generatedManifest.typesVersions["*"]).sort(),
    exportedSubpaths,
    "Every public subpath must have a declaration mapping."
);
assert.ok(
    packed.files.every(({ path }) => !path.startsWith("src/")),
    "Source files must not be published."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/platform-storage.md"),
    "The platform storage guide must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/development.md"),
    "The developer guide linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/service-feature-composition.md"),
    "The service feature composition guide linked from the developer guide must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/conflict-resolution.md"),
    "The conflict-resolution guide linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/proven-in-use.md"),
    "The maintained-host evidence linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/unicode-path-identity.md"),
    "The Unicode path identity guide linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/storage-events-and-reflection.md"),
    "The storage-event contract linked from the developer guide must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/offline-scanner.md"),
    "The stored-event contract linked from the storage-event guide must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/journal-receive-recovery.md"),
    "The Journal recovery contract linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/releasing.md"),
    "The release guide linked from the developer guide must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/settings-lifecycle.md"),
    "The settings lifecycle guide linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/remote-configurations.md"),
    "The remote configuration guide linked from the README must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/remote-feature-compatibility.md"),
    "The remote feature compatibility contract must be included in the package."
);
assert.ok(
    packed.files.some(({ path }) => path === "docs/p2p-transport-lifecycle.md"),
    "The P2P transport lifecycle guide linked from the developer guide must be included in the package."
);
assert.ok(
    packed.files.every(({ path }) => !path.includes(".svelte")),
    "Host-owned Svelte source and compiled components must not be published."
);
assert.ok(
    packed.files.every(
        ({ path }) =>
            path !== "dist/common/i18n.js" &&
            path !== "dist/common/i18n.d.ts" &&
            path !== "dist/common/rosetta.js" &&
            path !== "dist/common/rosetta.d.ts" &&
            !path.startsWith("dist/common/messages/") &&
            !path.startsWith("dist/common/messagesJson/")
    ),
    "The Commonlib package must not publish the LiveSync-owned translation runtime or catalogue."
);

const tarballPath = resolve(artefactDirectory, packed.filename);
await writeConsumerFile(
    "package.json",
    `${JSON.stringify(
        {
            name: "commonlib-package-consumer",
            private: true,
            type: "module",
            dependencies: {
                [packageName]: pathToFileURL(tarballPath).href,
                ...(octagonalWheelsCandidate ? { "octagonal-wheels": octagonalWheelsCandidate.url } : {}),
            },
            ...(octagonalWheelsCandidate ? { overrides: { "octagonal-wheels": "$octagonal-wheels" } } : {}),
        },
        null,
        2
    )}\n`
);
await writeConsumerFile(
    "tsconfig.json",
    `${JSON.stringify(
        {
            compilerOptions: {
                target: "ES2022",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                lib: ["ES2022", "DOM", "DOM.Iterable"],
                strict: true,
                noEmit: true,
                // The PouchDB 9 ecosystem still ships legacy DefinitelyTyped declarations
                // which conflict with current Node Buffer generics. Consumer source remains
                // strictly checked while those third-party declarations are skipped.
                skipLibCheck: true,
                types: [],
            },
            include: [
                "type-smoke.ts",
                "handler-outcome-types.ts",
                "blob-compatibility-types.ts",
                "rpc-compatibility-types.ts",
                "runtime-tools-types.ts",
                "service-feature-types.ts",
                "storage-path-types.ts",
            ],
        },
        null,
        2
    )}\n`
);
await writeConsumerFile(
    "type-smoke.ts",
    `import {
    createServiceContext,
    passthroughMessageTranslator,
    type ServiceContextContract,
    type ServiceContextOptions,
} from "${packageName}/context";
import {
    DirectFileManipulator,
    type DirectFileManipulatorOptions,
    type DirectFileManipulatorRuntimeOptions,
} from "${packageName}";
import { declareUICommand, UICommandRegistry } from "${packageName}/ui-commands";
import { createConflictCheckQueue, type ConflictCheckQueue, type FilePathWithPrefix } from "${packageName}/conflicts";
import {
    createFileSystemAccessStorage,
    type CreateFileSystemAccessStorageOptions,
} from "${packageName}/browser";
import { cancelSplitTask, removeTask, splitPieces2Worker, splitPieces2WorkerV2, splitPieces2WorkerRabinKarp, startWorker, tasks } from "${packageName}/compat/worker/bgWorker";
import { HashManager, computeFileContentHash, type HashManagerCoreOptions } from "${packageName}/hashing";
import {
    analyseDatabaseUsage, type DatabaseUsageSource,
    type DatabaseIntegrityOptions, type DatabaseIntegrityProgress, type DatabaseIntegrityLog,
    type DiagnosticDatabaseSource, type DiagnosticDocumentReadResult,
} from "${packageName}/diagnostics";
const integrityCallbacks: Pick<DatabaseIntegrityOptions, "includeRemote" | "concurrency" | "onProgress" | "onLog"> = {
    includeRemote: false,
    concurrency: 4,
    onProgress: (value: DatabaseIntegrityProgress) => { void value.total; },
    onLog: (value: DatabaseIntegrityLog) => { void value.peakActiveReads; },
};
void integrityCallbacks;
const readMany: NonNullable<DiagnosticDatabaseSource["getMany"]> = async (ids, options) => {
    void options?.conflicts;
    return ids.map((id): DiagnosticDocumentReadResult => ({ id, error: new Error("Unavailable") }));
};
void readMany;
const diagnosticSource: DatabaseUsageSource = {
    info: async () => ({ update_seq: 0 }),
    enumerateIds: async function* () {},
    get: async () => ({}),
};
void analyseDatabaseUsage({ source: diagnosticSource });
import {
    NEW_VAULT_SETTINGS,
    SETTINGS_SCHEMA_DEFAULTS,
    assessTweakCompatibility,
    createNewVaultSettings,
    prepareSettingsForLoad,
    type SettingsMigrationState,
    type TweakAssessment,
} from "${packageName}/settings";
import {
    upsertRemoteConfigurationInPlace,
    type UpsertRemoteConfigurationOptions,
} from "${packageName}/remote-configurations";
import {
    NO_REMOTE_RESOURCE_CAPABILITIES,
    NO_INTERACTION,
    CENTRAL_COMPATIBILITY_REJECTION_REASONS,
    CENTRAL_REMOTE_ADMINISTRATION_ACTIONS,
    CENTRAL_REMOTE_ADMINISTRATION_FAILURE_REASONS,
    REMOTE_RESOURCE_KINDS,
    isReplicationCompleted,
    isReplicationResultQueueKey,
    type ReplicatorInstance,
    type ReplicatorConfigurationIdentity,
    type CentralRemoteAdministrationRequest,
    type CentralRemoteAdministrationResult,
    type RemoteResourceCapabilities,
    type JoinedDevicesResource,
    type JoinedDevicesSnapshot,
    type ForgetJoinedDeviceResult,
    type ReplicationOutcome,
    type ReplicationStatics,
    type CouchDBReplicationProgress,
    type ReplicationCheckpointProgress,
} from "${packageName}/replication";
import type {
    P2PConnectionProbeAdmission,
    P2PDiagnostics,
    P2PDiagnosticEvent,
    P2PDiagnosticSnapshot,
    P2PReplicationProgress,
    ReplicationStatistics,
    P2PPeerConnectionMetrics,
    P2PServiceViews,
    UseP2PReplicatorResult,
} from "${packageName}/p2p";
import { ACTIVE_P2P_RELAY_BINDING_CONFLICT, EVENT_P2P_DIAGNOSTIC } from "${packageName}/p2p";
import type { IAPIService } from "${packageName}/compat/services/base/IService";
const registerHostCleanup = (API: Pick<IAPIService, "registerCleanup">): void => API.registerCleanup(() => undefined);
void registerHostCleanup;

import type {
    CouchDBReplicationConnection,
    LiveSyncCouchDBReplicator,
    OwnedCouchDBConnection,
    RemoteConnectionOpenOptions,
} from "${packageName}/compat/replication/couchdb/LiveSyncReplicator";

const options: ServiceContextOptions = { translate: (key) => \`translated:\${key}\` };
const context = createServiceContext(options);
const contextContract: ServiceContextContract = context;
const untranslated: string = passthroughMessageTranslator("moduleLocalDatabase.logWaitingForReady");
for (const split of [splitPieces2Worker, splitPieces2WorkerV2, splitPieces2WorkerRabinKarp]) {
    const splitFactory = split(new Blob(["content"], { type: "text/plain" }), 4, false, 1);
    const directIterator: AsyncGenerator<string, void, unknown> = splitFactory();
    void directIterator;
}
const directTask = startWorker({ type: "encrypt", input: "example", passphrase: "example", autoCalculateIterations: false });
const directResult: Promise<string> = directTask.task.promise;
const currentTask: typeof directTask | undefined = tasks.get(directTask.key)?.type === "encrypt" ? directTask : undefined;
removeTask(directTask.key);
cancelSplitTask(directTask.key);
void [directResult, currentTask];
const directOptions = {} as DirectFileManipulatorOptions;
const directRuntimeOptions: DirectFileManipulatorRuntimeOptions = { fetch: globalThis.fetch };
const directType: typeof DirectFileManipulator = DirectFileManipulator;
const createDirect = (options: DirectFileManipulatorOptions): DirectFileManipulator =>
    new DirectFileManipulator(options, directRuntimeOptions);
const fileSystemAccessOptions = {} as CreateFileSystemAccessStorageOptions;
const fileSystemAccessFactory: typeof createFileSystemAccessStorage = createFileSystemAccessStorage;
const prepared = prepareSettingsForLoad(undefined);
const migrationState: SettingsMigrationState = prepared;
const newVaultSetting = NEW_VAULT_SETTINGS.usePluginSyncV2;
const schemaFallback = SETTINGS_SCHEMA_DEFAULTS.usePluginSyncV2;
const mutableNewVaultSettings = createNewVaultSettings();
const tweakAssessment: TweakAssessment = assessTweakCompatibility(
    { handleFilenameCaseSensitive: true },
    {}
);
const remoteConfigurationOptions: UpsertRemoteConfigurationOptions = { activate: true };
const remoteConfigurationUpsert: typeof upsertRemoteConfigurationInPlace = upsertRemoteConfigurationInPlace;
const remoteConnectionOptions: RemoteConnectionOpenOptions = { allowNativeFallback: false };
const closeRemoteConnection = (connection: OwnedCouchDBConnection<Record<string, unknown>>): Promise<void> =>
    connection.close();
const replicationConnection = {} as CouchDBReplicationConnection;
type LegacyRemoteDatabase = Awaited<ReturnType<LiveSyncCouchDBReplicator["_ensureConnection"]>>;
const readLegacyRemoteDatabase = (database: LegacyRemoteDatabase) => database.get("document-id");
const completedOutcome: ReplicationOutcome = { status: "completed" };
const checkpointProgress: ReplicationCheckpointProgress = {
    checkedChanges: 30, completedBatches: 2, lastSeq: "opaque-position", checking: true,
};
const couchDBProgress: CouchDBReplicationProgress = { phase: "catch-up", pull: checkpointProgress };
const replicationStatics: ReplicationStatics = {
    sent: 0, arrived: 0, maxPullSeq: 0, maxPushSeq: 0,
    lastSyncPullSeq: 0, lastSyncPushSeq: 0, syncStatus: "CONNECTED", couchDB: couchDBProgress,
};
void replicationStatics;
const configurationIdentity: ReplicatorConfigurationIdentity = "profile-a";
const activeReplicatorLifecycle = (replicator: ReplicatorInstance): Promise<void> =>
    Promise.resolve(replicator.closeReplication());
const remoteResourceCapabilities: RemoteResourceCapabilities = NO_REMOTE_RESOURCE_CAPABILITIES;
const joinedDevicesResourceKind: "joined-devices" = REMOTE_RESOURCE_KINDS.JOINED_DEVICES;
const readJoinedDevices = (resource: JoinedDevicesResource): Promise<JoinedDevicesSnapshot> => resource.read();
const forgetJoinedDevice = (resource: JoinedDevicesResource): Promise<ForgetJoinedDeviceResult> => resource.forget("old-device");
async function checkConflictQueueTypes() {
    const queue: ConflictCheckQueue = createConflictCheckQueue({
        concurrency: 2,
        process(path, scope) {
            const typedPath: FilePathWithPrefix = path;
            scope.defer(() => undefined);
            void typedPath;
        },
        onProgress(remaining) {
            const count: number = remaining;
            void count;
        },
    });
    queue.enqueue("conflicted.md" as FilePathWithPrefix);
    const complete: boolean = await queue.waitForIdle();
    const pending: readonly FilePathWithPrefix[] = await queue.abort();
    // @ts-expect-error Conflict input requires a branded file path.
    queue.enqueue(12);
    // @ts-expect-error The returned snapshot is read-only.
    pending.push("another.md" as FilePathWithPrefix);
    void complete;
}
void checkConflictQueueTypes;
async function checkUICommandTypes() {
    const command = declareUICommand<{ deviceId: string }, { accepted: boolean }>("consumer:join-device");
    const registry = new UICommandRegistry();
    const unregister: () => void = registry.register(command, async (request) => ({ accepted: request.deviceId.length > 0 }));
    const result = await registry.invoke(command, { deviceId: "device-1" });
    if (result.status === "handled") {
        const accepted: boolean = result.value.accepted;
        void accepted;
        // @ts-expect-error The published result retains the declared property type.
        const invalidResult: string = result.value.accepted;
        void invalidResult;
    }
    // @ts-expect-error A command requires its declared request shape.
    registry.invoke(command, { deviceId: 1 });
    // @ts-expect-error A handler cannot replace the declared request type.
    registry.register(command, (request: { unrelated: string }) => ({ accepted: true }));
    // @ts-expect-error A handler must return the declared result type.
    registry.register(command, () => ({ accepted: "yes" }));
    unregister();
    registry.dispose();
}
void joinedDevicesResourceKind;
void readJoinedDevices;
void forgetJoinedDevice;
void checkUICommandTypes;
const centralRemoteAdministrationRequest: CentralRemoteAdministrationRequest = {
    action: CENTRAL_REMOTE_ADMINISTRATION_ACTIONS.LOCK,
};
const centralRemoteAdministrationFailure: CentralRemoteAdministrationResult = {
    status: "verification-failed",
    reason: CENTRAL_REMOTE_ADMINISTRATION_FAILURE_REASONS.POSTCONDITION_MISMATCH,
};
const securitySeedResourceKind: string = REMOTE_RESOURCE_KINDS.SECURITY_SEED;
const noInteractionKind: string = NO_INTERACTION.kind;
const completedCheck: boolean = isReplicationCompleted(completedOutcome);
const queueKeyCheck: boolean = isReplicationResultQueueKey("replicationResultProcessorSnapshot");
const readP2PDiagnostics = (views: P2PServiceViews): P2PDiagnostics => views.diagnostics;
const readP2PReplicationProgress = (diagnostics: P2PDiagnostics): readonly P2PReplicationProgress[] =>
    diagnostics.getReplicationProgress?.() ?? [];
const observeP2PReplicationProgress = (
    diagnostics: P2PDiagnostics,
    listener: (snapshot: readonly P2PReplicationProgress[]) => void
): (() => void) | undefined => diagnostics.onReplicationProgress?.(listener);
const legacyP2PDiagnostics: P2PDiagnostics = {
    requestStatus: () => undefined,
    getPeerConnectionMetrics: async () => undefined,
};
const readP2PDiagnosticSnapshot = (diagnostics: P2PDiagnostics): P2PDiagnosticSnapshot | undefined => diagnostics.getDiagnosticSnapshot?.();
const observeP2PDiagnosticEvents = (diagnostics: P2PDiagnostics, listener: (event: P2PDiagnosticEvent) => void): (() => void) | undefined => diagnostics.onDiagnosticEvent?.(listener);
context.events.onEvent(EVENT_P2P_DIAGNOSTIC, (event) => { const category: string = event.category; void category; });
void readP2PDiagnosticSnapshot;
void observeP2PDiagnosticEvents;
const replicationStatistics: ReplicationStatistics = { documents: 0, checkedChanges: 0 };
void readP2PReplicationProgress;
void observeP2PReplicationProgress;
void legacyP2PDiagnostics;
void replicationStatistics;
const readP2PConnectionProbe = (views: P2PServiceViews): P2PConnectionProbeAdmission => views.connectionProbe;
const p2pRelayBindingConflict: string = ACTIVE_P2P_RELAY_BINDING_CONFLICT;
const readP2PPeerConnectionMetrics = (
    diagnostics: P2PDiagnostics,
    peerId: string
): Promise<P2PPeerConnectionMetrics | undefined> => diagnostics.getPeerConnectionMetrics(peerId);
const readP2PCompatibilityReplicator = (result: UseP2PReplicatorResult) => result.replicator;
const createHashManager = (options: HashManagerCoreOptions): HashManager => new HashManager(options);
const computeChunkHash = (manager: HashManager, value: string): Promise<string> => manager.computeHash(value);
void createHashManager;
void computeChunkHash;
const fileHash: Promise<\`sha256:\${string}\`> = computeFileContentHash(new Blob(["abc"]));
void fileHash;
void context;
void contextContract;
void untranslated;
void directOptions;
void directRuntimeOptions;
void directType;
void createDirect;
void fileSystemAccessOptions;
void fileSystemAccessFactory;
void migrationState;
void newVaultSetting;
void schemaFallback;
void mutableNewVaultSettings;
void tweakAssessment;
void remoteConfigurationOptions;
void remoteConfigurationUpsert;
void remoteConnectionOptions;
void closeRemoteConnection;
void replicationConnection;
void readLegacyRemoteDatabase;
void configurationIdentity;
void activeReplicatorLifecycle;
void remoteResourceCapabilities;
void centralRemoteAdministrationRequest;
void centralRemoteAdministrationFailure;
void securitySeedResourceKind;
void noInteractionKind;
void completedCheck;
void queueKeyCheck;
void readP2PDiagnostics;
void readP2PConnectionProbe;
void p2pRelayBindingConflict;
void readP2PPeerConnectionMetrics;
void readP2PCompatibilityReplicator;
`
);
await writeConsumerFile(
    "node-smoke.mjs",
    `import assert from "node:assert/strict";

class FakeHTMLElement {}
class FakeSVGElement {}
globalThis.HTMLElement = FakeHTMLElement;
globalThis.SVGElement = FakeSVGElement;

const before = {
    htmlStyles: Object.hasOwn(FakeHTMLElement.prototype, "setCssStyles"),
    htmlProps: Object.hasOwn(FakeHTMLElement.prototype, "setCssProps"),
    svgStyles: Object.hasOwn(FakeSVGElement.prototype, "setCssStyles"),
    svgProps: Object.hasOwn(FakeSVGElement.prototype, "setCssProps"),
};

const contextApi = await import("${packageName}/context");
const rootApi = await import("${packageName}");
const settingsApi = await import("${packageName}/settings");
const hashingApi = await import("${packageName}/hashing");
const diagnosticsApi = await import("${packageName}/diagnostics");
const usage = await diagnosticsApi.analyseDatabaseUsage({ source: {
    info: async () => ({ update_seq: 0 }),
    enumerateIds: async function* () {},
    get: async () => { throw new Error("Unexpected read"); },
} });
assert.equal(usage.status, "complete");
assert.equal(usage.rows.length, 1);
assert.equal(usage.rows[0].id, "__orphan");
const names = diagnosticsApi.createDiagnosticNameMapper("pseudonym");
const pathToken = names.path("private.md");
const parsedPathToken = diagnosticsApi.parseDiagnosticPathToken(pathToken);
assert.ok(parsedPathToken);
assert.equal(parsedPathToken.salt, names.salt);
assert.equal(names.path("private.md"), pathToken);
assert.equal(diagnosticsApi.createDiagnosticNameMapper("pseudonym", parsedPathToken.salt).path("private.md"), pathToken);
assert.match(names.revision("7-private-revision"), /^7-psu[0-9a-f]{32}$/);
const integrityProgress = [];
const integrityLogs = [];
const localIntegrity = await diagnosticsApi.analyseDatabaseIntegrity({
    includeRemote: false,
    remote: async () => { throw new Error("Excluded remote opened"); },
    local: {
        info: async () => ({ update_seq: 0, doc_count: 0 }),
        enumerateIds: async function* () {},
        get: async () => { throw new Error("Unexpected read"); },
    },
    path: { getPath: () => "", path2id: async () => "" },
    settings: { encrypt: false, usePathObfuscation: false, handleFilenameCaseSensitive: true,
        idDerivationVersion: 0, pathNormalizationVersion: 0 },
    readStorage: async () => ({ status: "not-checked" }),
    isConfigurationCurrent: () => true,
    onProgress: (value) => integrityProgress.push(value),
    onLog: (value) => integrityLogs.push(value),
});
assert.equal(integrityProgress[0].total, 0);
assert.equal(localIntegrity.status, "complete");
assert.equal(localIntegrity.scope.remote, "excluded");
assert.equal(localIntegrity.coverage.remote.status, "not-checked");
assert.equal(integrityProgress[0].source, "local");
assert.ok(integrityLogs.some((value) => value.event === "completed" && value.concurrency === 4));
const setupUriApi = await import("${packageName}/setup-uri");
const remoteConfigurationsApi = await import("${packageName}/remote-configurations");
const p2pApi = await import("${packageName}/p2p");
const replicationApi = await import("${packageName}/replication");
const workerApi = await import("${packageName}/compat/worker/bgWorker");
const runtimeCompat = await import("${packageName}/compat/common/coreEnvFunctions");
const nodeRuntime = await import("${packageName}/node");
const p2pFeatureApi = await import(
    "${packageName}/compat/replication/trystero/useP2PReplicatorFeature"
);

assert.equal(
    contextApi.createServiceContext().translate("moduleCheckRemoteSize.optionIncreaseLimit", { newMax: "800" }),
    "increase to 800MB"
);
assert.equal(typeof rootApi.DirectFileManipulator, "function");
assert.deepEqual(Object.keys(hashingApi).sort(), ["HashManager", "computeFileContentHash"]);
assert.equal(await hashingApi.computeFileContentHash(new Blob(["abc"])),
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
const hashSettings = {
    ...settingsApi.DEFAULT_SETTINGS,
    encrypt: true,
    passphrase: "test",
    hashAlg: "xxhash64",
    idDerivationVersion: 1,
    idDerivationKey: "ab".repeat(32),
};
const hashManager = new hashingApi.HashManager({ settingService: { currentSettings: () => hashSettings } });
assert.equal(await hashManager.initialise(), true);
assert.equal(
    await hashManager.computeHash("r".repeat(256)),
    "+9223e53d99e80c29effee9e95e38ed168d13c14f717054f9e996a1cd0a597000"
);
hashManager.clearCaches();
assert.equal(typeof setupUriApi.encodeTimeBoundSetupURI, "function");
assert.equal(typeof setupUriApi.getTimeBoundSetupURIUsableUntil, "function");
assert.equal(typeof setupUriApi.isTimeBoundSetupURIUsableNow, "function");
assert.equal(settingsApi.NEW_VAULT_SETTINGS.usePluginSyncV2, true);
assert.equal(settingsApi.SETTINGS_SCHEMA_DEFAULTS.usePluginSyncV2, false);
assert.equal(settingsApi.prepareSettingsForLoad(undefined).isNewVault, true);
assert.notEqual(settingsApi.createNewVaultSettings(), settingsApi.NEW_VAULT_SETTINGS);
assert.equal(
    settingsApi.assessTweakCompatibility({ handleFilenameCaseSensitive: true }, {}).alignment,
    "mismatched"
);
assert.equal(typeof remoteConfigurationsApi.upsertRemoteConfigurationInPlace, "function");
assert.equal(typeof p2pApi.useP2PReplicatorFeature, "function");
assert.equal(typeof p2pApi.useP2PReplicatorCommands, "function");
assert.equal(p2pApi.ACTIVE_P2P_RELAY_BINDING_CONFLICT, "active-p2p-relay-binding-conflict");
assert.equal(replicationApi.NO_INTERACTION.kind, "forbidden");
assert.equal(replicationApi.CENTRAL_COMPATIBILITY_REJECTION_REASONS.NODE_LOCKED, "node-locked");
assert.equal(replicationApi.REMOTE_RESOURCE_KINDS.SECURITY_SEED, "security-seed");
assert.equal(replicationApi.REMOTE_RESOURCE_KINDS.JOINED_DEVICES, "joined-devices");
const { createConflictCheckQueue } = await import("${packageName}/conflicts");
const checkedPaths = [];
let requeued = false;
const conflictQueue = createConflictCheckQueue({
    concurrency: 1,
    process(path, scope) {
        checkedPaths.push(path);
        scope.defer(() => { checkedPaths.push("cleaned:" + path); });
        if (!requeued) {
            requeued = true;
            conflictQueue.enqueue(path);
        }
    },
});
conflictQueue.enqueue("first.md");
conflictQueue.enqueue("second.md");
conflictQueue.enqueue("first.md");
assert.equal(await conflictQueue.waitForIdle(), true);
assert.deepEqual(checkedPaths, [
    "second.md", "cleaned:second.md", "first.md", "cleaned:first.md", "second.md", "cleaned:second.md",
]);
assert.equal(conflictQueue.remaining, 0);
assert.equal(await conflictQueue.close(), true);
assert.throws(() => conflictQueue.enqueue("closed.md"), /closed/);
const { declareUICommand, UICommandRegistry } = await import("${packageName}/ui-commands");
const uiCommand = declareUICommand("package-test");
const uiCommands = new UICommandRegistry();
assert.deepEqual(await uiCommands.invoke(uiCommand, 2), { status: "unavailable" });
const unregisterUICommand = uiCommands.register(uiCommand, (value) => value + 1);
assert.deepEqual(await uiCommands.invoke(uiCommand, 2), { status: "handled", value: 3 });
unregisterUICommand();
uiCommands.dispose();
assert.equal(replicationApi.CENTRAL_REMOTE_ADMINISTRATION_ACTIONS.LOCK, "lock");
assert.equal(replicationApi.CENTRAL_REMOTE_ADMINISTRATION_FAILURE_REASONS.POSTCONDITION_MISMATCH, "postcondition-mismatch");
assert.equal(typeof replicationApi.isReplicationCompleted, "function");
assert.equal(typeof replicationApi.createReplicationResultQueueStore, "function");
assert.equal(replicationApi.isReplicationResultQueueKey("replicationResultProcessorSnapshot"), true);
assert.equal(runtimeCompat.compatGlobal, globalThis);
assert.equal(typeof nodeRuntime.fs.readFileSync, "function");
assert.equal(typeof nodeRuntime.fsPromises.readFile, "function");
assert.equal(typeof nodeRuntime.path.join, "function");
assert.equal(typeof nodeRuntime.readline.createInterface, "function");
assert.equal(typeof nodeRuntime.createNodeStandardIo, "function");
assert.equal(nodeRuntime.getNodeFileCreationTime({ birthtimeMs: 1000.9, ctimeMs: 2000.8 }), 1000);
assert.equal(nodeRuntime.getNodeFileCreationTime({ birthtimeMs: 0, ctimeMs: 2000.8 }), 2000);
assert.equal(typeof nodeRuntime.fileURLToPath, "function");
assert.ok(nodeRuntime.builtinModules.includes("fs"));
assert.equal(nodeRuntime.isBuiltin("stream"), true);
assert.equal(nodeRuntime.isBuiltin("node:stream"), true);
assert.equal(typeof p2pFeatureApi.useP2PReplicatorFeature, "function");

assert.ok(import.meta.resolve("${packageName}/compat/worker/bgWorker").endsWith("/dist/worker/bgWorker.direct.js"));
for (const split of [workerApi.splitPieces2Worker, workerApi.splitPieces2WorkerV2, workerApi.splitPieces2WorkerRabinKarp]) {
    const piecesFactory = split(new Blob(["abcdef"], { type: "text/plain" }), 3, false, 1);
    const pieces = [];
    for await (const piece of piecesFactory()) pieces.push(piece);
    assert.equal(pieces.join(""), "abcdef");
}
const stub = workerApi.startWorker({ type: "encrypt", input: "fixture", passphrase: "fixture", autoCalculateIterations: false });
assert.equal(await stub.task.promise, "");
stub.finalize();
workerApi.removeTask(stub.key);
workerApi.cancelSplitTask(stub.key);
assert.equal(workerApi.tasks.size, 0);
const encrypted = await workerApi.encryptWorker("fixture", "example passphrase", false);
assert.equal(await workerApi.decryptWorker(encrypted, "example passphrase", false), "fixture");

assert.deepEqual(
    {
        htmlStyles: Object.hasOwn(FakeHTMLElement.prototype, "setCssStyles"),
        htmlProps: Object.hasOwn(FakeHTMLElement.prototype, "setCssProps"),
        svgStyles: Object.hasOwn(FakeSVGElement.prototype, "setCssStyles"),
        svgProps: Object.hasOwn(FakeSVGElement.prototype, "setCssProps"),
    },
    before,
    "Importing the package, including the compatibility module used by the CLI, must not patch host DOM prototypes."
);
`
);
await writeConsumerFile(
    "browser-context.ts",
    `import { createServiceContext, type StandardIo } from "${packageName}/context";

document.body.dataset.translation = createServiceContext().translate("moduleLocalDatabase.logWaitingForReady");

const memoryIo: StandardIo = {
    readStdin: async () => "input",
    prompt: async () => "answer",
    writeStdout: () => undefined,
    writeStderr: () => undefined,
};
void memoryIo;
`
);
await writeConsumerFile(
    "dialogue-compat.ts",
    `import { SvelteDialogMixIn } from "${packageName}/compat/services/implements/base/SvelteDialog";

void SvelteDialogMixIn;
`
);
await writeConsumerFile(
    "browser-storage.ts",
    `import { createFileSystemAccessStorage, UnicodeResolvingFileSystemAccessStorageAdapter } from "${packageName}/browser";

declare const rootHandle: FileSystemDirectoryHandle;
const storage = createFileSystemAccessStorage({ rootHandle });
void storage;
export const resolvingStorage = new UnicodeResolvingFileSystemAccessStorageAdapter(rootHandle, () => 1);
`
);
await writeConsumerFile(
    "browser-hashing.ts",
    `export { HashManager, computeFileContentHash } from "${packageName}/hashing";
`
);
await writeConsumerFile(
    "browser-diagnostics.ts",
    `export { analyseDatabaseUsage, analyseDatabaseIntegrity, createCouchDBDiagnosticSource, projectIntegrityReport } from "${packageName}/diagnostics";\n`
);
await writeConsumerFile(
    "browser-worker.ts",
    `export { initialiseWorkerModule, splitPieces2Worker, splitPieces2WorkerV2, splitPieces2WorkerRabinKarp } from "${packageName}/compat/worker/bgWorker";
export { encryptHKDF } from "./node_modules/${packageName}/dist/encryption/encryptHKDF.js";
`
);

await writeConsumerFile(
    "handler-outcome-types.ts",
    await readFile(resolve(root, "_tools/fixtures/handler-outcome-types.ts"), "utf8")
);

for (const filename of [
    "blob-compatibility-types.ts",
    "blob-compatibility-runtime.mjs",
    "rpc-compatibility-types.ts",
    "runtime-tools-types.ts",
    "runtime-tools-runtime.mjs",
    "service-feature-types.ts",
    "storage-path-types.ts",
    "storage-path-runtime.mjs",
]) {
    await writeConsumerFile(filename, await readFile(resolve(root, "_tools/fixtures", filename), "utf8"));
}
if (octagonalWheelsCandidate) {
    console.log(
        "Checking a local Octagonal Wheels candidate (SHA-256 " +
            octagonalWheelsCandidate.sha256 +
            "); the packed dependency declaration is unchanged."
    );
}

const installArgs = [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--package-lock=true",
    "--prefer-offline",
    "--loglevel=error",
];
run("npm", installArgs, { cwd: consumerDirectory, capture: false });

// Keep the ordinary runtime checks on the default dependency tree. The second
// fixture only needs a lockfile to verify the documented root overrides.
function auditConsumer(cwd, explainUuid) {
    const report = JSON.parse(run("npm", ["audit", "--json", "--audit-level=none", "--package-lock-only"], { cwd }));
    checkConsumerAudit(report, explainUuid);
    return report.metadata.vulnerabilities.total;
}

const affected = auditConsumer(consumerDirectory, () =>
    JSON.parse(run("npm", ["explain", "uuid", "--json"], { cwd: consumerDirectory }))
);
if (affected) {
    console.warn(`Known PouchDB 9.0.0 dependency on uuid 8.3.2 (${advisory}).`);
} else {
    console.warn("The ordinary consumer audit is clean. Review whether the README overrides can be removed.");
}

const overrideDirectory = resolve(consumerDirectory, "with-overrides");
const consumer = JSON.parse(await readFile(resolve(consumerDirectory, "package.json"), "utf8"));
await writeConsumerFile(
    "with-overrides/package.json",
    JSON.stringify({ ...consumer, overrides: { ...consumer.overrides, ...pouchOverrides } })
);
run("npm", [...installArgs, "--package-lock-only"], { cwd: overrideDirectory, capture: false });
auditConsumer(overrideDirectory);
console.log("The consumer audit with the README overrides passed.");

if (octagonalWheelsCandidate) {
    const consumerRequire = createRequire(resolve(consumerDirectory, "package.json"));
    const commonlibRequire = createRequire(consumerRequire.resolve(packageName + "/compat/common/utils"));
    const selectedManifest = consumerRequire.resolve("octagonal-wheels/package.json");
    assert.equal(
        commonlibRequire.resolve("octagonal-wheels/package.json"),
        selectedManifest,
        "Commonlib must resolve the explicitly installed Octagonal Wheels candidate."
    );
    assert.equal(JSON.parse(await readFile(selectedManifest, "utf8")).name, "octagonal-wheels");
}
run(process.execPath, [resolve(consumerDirectory, "storage-path-runtime.mjs")], {
    cwd: consumerDirectory,
    capture: false,
});
run(process.execPath, [resolve(consumerDirectory, "runtime-tools-runtime.mjs")], { cwd: consumerDirectory });
run(process.execPath, [resolve(consumerDirectory, "blob-compatibility-runtime.mjs")], {
    cwd: consumerDirectory,
    capture: false,
});
run(process.execPath, [resolve(consumerDirectory, "node-smoke.mjs")], {
    cwd: consumerDirectory,
    capture: false,
});
run(
    process.execPath,
    [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(consumerDirectory, "tsconfig.json")],
    { cwd: consumerDirectory, capture: false }
);

await writeConsumerFile(
    "settings-policy-types.ts",
    await readFile(resolve(root, "_tools/fixtures/settings-policy-types.ts"), "utf8")
);
await writeConsumerFile(
    "tsconfig.settings-policy.json",
    `${JSON.stringify(
        {
            extends: "./tsconfig.json",
            compilerOptions: {
                target: "ES2018",
                module: "ESNext",
                moduleResolution: "Bundler",
                exactOptionalPropertyTypes: true,
                lib: [
                    "es2018",
                    "DOM",
                    "ES5",
                    "ES6",
                    "ES7",
                    "es2019.array",
                    "ES2021.WeakRef",
                    "ES2020.BigInt",
                    "ESNext.Intl",
                ],
            },
            include: ["settings-policy-types.ts"],
        },
        null,
        2
    )}\n`
);
run(
    process.execPath,
    [
        resolve(root, "node_modules/typescript/bin/tsc"),
        "-p",
        resolve(consumerDirectory, "tsconfig.settings-policy.json"),
    ],
    { cwd: consumerDirectory, capture: false }
);

const contextBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "browser-context.ts")],
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "browser",
    write: false,
});
const contextInputs = Object.keys(contextBundle.metafile.inputs);
assert.ok(
    contextInputs.every(
        (path) => !path.includes("svelte") && !path.includes("messagesJson") && !path.includes("/dist/node/")
    ),
    "The context entry point must not load Svelte, the language catalogue, or Node-only host APIs."
);
assert.ok(
    contextBundle.outputFiles[0].contents.length < 50_000,
    "The context bundle, including the canonical English fallback, has grown unexpectedly."
);

await writeConsumerFile("storage-path-browser.ts", `export * from "${packageName}/storage";`);
const pathBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "storage-path-browser.ts")],
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "browser",
    write: false,
});
assert.ok(
    Object.keys(pathBundle.metafile.inputs).every(
        (path) => !/\/(?:platform\/(?:node|browser)|services|serviceModules|pouchdb|databases)\//u.test(path)
    ),
    "The storage path entry must not import host, database, or Service Hub runtimes."
);

const browserStorageBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "browser-storage.ts")],
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "browser",
    write: false,
});
const browserStorageInputs = Object.keys(browserStorageBundle.metafile.inputs);
assert.ok(
    browserStorageInputs.every((path) => !path.includes("/dist/platform/node/")),
    "The File System Access storage entry must not load Node-only host APIs."
);

const hashingBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "browser-hashing.ts")],
    external: ["crypto"],
    format: "esm",
    logLevel: "silent",
    platform: "browser",
    write: false,
});

const diagnosticsBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "browser-diagnostics.ts")],
    external: ["crypto"],
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "browser",
    write: false,
});
assert.ok(
    Object.keys(diagnosticsBundle.metafile.inputs).every((path) => !path.includes("/dist/platform/node/")),
    "Diagnostics must not require Node-only host APIs."
);

const workerBundle = await build({
    absWorkingDir: consumerDirectory,
    bundle: true,
    conditions: ["browser"],
    entryPoints: [resolve(consumerDirectory, "browser-worker.ts")],
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "browser",
    write: false,
});
const workerInputs = Object.keys(workerBundle.metafile.inputs);
const workerSource = workerBundle.outputFiles[0].text;
assert.ok(
    workerInputs.every((path) => !path.includes("bgWorker.direct")),
    "Browser builds must not use the direct worker."
);
assert.equal(workerInputs.filter((path) => path.endsWith("/dist/worker/bgWorker.js")).length, 1);
assert.ok(workerInputs.some((path) => path.endsWith("/@vrtmrz/rpc/dist/worker.js")));
assert.match(workerSource, /new Blob\(/u);
assert.match(workerSource, /new Worker\(/u);

for (const [name, bundle] of Object.entries({
    contextBundle,
    pathBundle,
    browserStorageBundle,
    hashingBundle,
    diagnosticsBundle,
    workerBundle,
})) {
    assertIos15Compatible(bundle.outputFiles[0].text, name);
}
console.log("iOS 15 syntax checks passed for six browser bundles.");

const manifest = JSON.parse(
    await readFile(resolve(consumerDirectory, "node_modules", "@vrtmrz", "livesync-commonlib", "package.json"), "utf8")
);
const installedPackageDirectory = resolve(consumerDirectory, "node_modules", "@vrtmrz", "livesync-commonlib");
const { default: ts } = await import("typescript");
const compilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
};
const containingFile = resolve(consumerDirectory, "type-smoke.ts");
const rootResolution = ts.resolveModuleName(packageName, containingFile, compilerOptions, ts.sys);
assert.equal(
    relative(installedPackageDirectory, rootResolution.resolvedModule?.resolvedFileName ?? "")
        .split("\\")
        .join("/"),
    manifest.types.replace(/^\.\//u, ""),
    "Node10 resolution selected an unexpected root declaration."
);
for (const [subpath, targets] of Object.entries(manifest.typesVersions["*"])) {
    assert.equal(targets.length, 1, `Expected one declaration target for '${subpath}'.`);
    const resolution = ts.resolveModuleName(`${packageName}/${subpath}`, containingFile, compilerOptions, ts.sys);
    const resolved = resolution.resolvedModule?.resolvedFileName;
    assert.ok(resolved, `Node10 resolution could not resolve '${packageName}/${subpath}'.`);
    assert.equal(
        relative(installedPackageDirectory, resolved).split("\\").join("/"),
        targets[0],
        `Node10 resolution selected an unexpected declaration for '${packageName}/${subpath}'.`
    );
}
assert.equal(manifest.name, packageName);
assert.notEqual(manifest.private, true, "The generated package must be publishable.");
assert.deepEqual(
    manifest.publishConfig,
    { access: "public", tag: "next" },
    "The generated package must default to public staged publication on the next dist-tag."
);
assert.ok(Object.hasOwn(manifest.exports, "./browser"));
assert.ok(Object.hasOwn(manifest.exports, "./node"));
assert.deepEqual(
    Object.keys(manifest.exports)
        .filter((path) => !path.startsWith("./compat/"))
        .sort(),
    [
        ".",
        "./browser",
        "./conflicts",
        "./context",
        "./diagnostics",
        "./hashing",
        "./node",
        "./p2p",
        "./package.json",
        "./remote-configurations",
        "./replication",
        "./rpc",
        "./settings",
        "./setup-uri",
        "./storage",
        "./ui-commands",
    ],
    "The focused package surface must remain explicit."
);
assert.equal(Object.keys(manifest.exports).length, inventory.compatibility.length + 16);

console.log(
    JSON.stringify(
        {
            package: `${manifest.name}@${manifest.version}`,
            integrity: packed.integrity,
            packedBytes: packed.size,
            unpackedBytes: packed.unpackedSize,
            contextBundleBytes: contextBundle.outputFiles[0].contents.length,
            browserStorageBundleBytes: browserStorageBundle.outputFiles[0].contents.length,
            hashingBundleBytes: hashingBundle.outputFiles[0].contents.length,
            workerBundleBytes: workerBundle.outputFiles[0].contents.length,
        },
        null,
        2
    )
);
