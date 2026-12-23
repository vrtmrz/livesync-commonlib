# Self-hosted LiveSync Commonlib

Commonlib is the ESM package which provides shared data, storage, replication, and host-context primitives for Self-hosted LiveSync, its CLI, WebApp, WebPeer, and LiveSync Bridge.

This package is primarily for maintainers of those clients and for integrations which deliberately reuse a reviewed Commonlib contract. It is not yet a general-purpose LiveSync SDK: the package does not provide a stable end-to-end client factory or own host UI, permissions, credentials, process lifecycle, or application persistence.

> [!IMPORTANT]
> **Package migration in progress.** Commonlib is moving from a source-directory and Git-submodule dependency to a compiled npm package as part of Self-hosted LiveSync's Community directory review, reusable package boundary, and 1.0 preparation work.
>
> Existing contributions remain welcome and the normal contribution process has not changed. Pull requests which touch packaging, host lifecycle, or compatibility boundaries may need coordination or a rebase while this boundary settles; maintainers will identify affected work rather than asking contributors to adopt a new process pre-emptively.

> [!NOTE]
> The multilingual translation resources and application dialogues are now maintained in the main application repository, [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync). New pull requests for them are welcome there. Thank you to everyone who has contributed translations and dialogue improvements here.

## Status and versioning

Stable Commonlib releases are available from [npm](https://www.npmjs.com/package/@vrtmrz/livesync-commonlib)
under `latest`. Release candidates are available under `next`.
See [GitHub Releases](https://github.com/vrtmrz/livesync-commonlib/releases) for
stable release notes.

Self-hosted LiveSync
[1.0.44](https://github.com/vrtmrz/obsidian-livesync/releases/tag/1.0.44)
uses Commonlib 0.2.3. The [0.2.3 release notes](updates.md#023) record its
handler-setter source compatibility change and positive-infinity formatting
exception.

Version 0.3.0 requires custom clients passed to
`LiveSyncJournalReplicator.ensureBucketIsCompatible` to implement
`hasRemoteJournals(): Promise<boolean>`. The standard Journal client already
provides this operation. See the [0.3.0 release notes](updates.md#030) for the
custom-client requirement and path identity migration conditions.

Commonlib is pre-1.0. The compatibility policy described here begins with 0.2.0 and does not retroactively apply to published 0.1.x versions. Within 0.2.x, Commonlib preserves published APIs, types, behaviour, supported persisted data, and exported `compat/*` paths; intentional breaking changes use 0.3.0. Consumers may declare ranges such as `^0.2.0`; retain a lockfile and use `npm ci` for reproducible installs. An entry in the package export map means that the import is deliberate and package-tested; it does not make every semantic detail of that entry a final 1.0 guarantee.

Treat every `compat/*` subpath as a migration-only interface. A source-directory import, Git submodule, or consumer-defined TypeScript alias is not a supported package boundary.

The package is ESM-only and declares Node 22 or later. Browser entry points are built with browser conditions, but the host remains responsible for checking the availability of browser capabilities such as the File System Access API.

Fast Fetch imports all current leaf revisions listed by CouchDB, including
deleted conflict leaves. A host may supply the optional
`initial-fetch-fast-forward` resource to hand a fresh, complete import to
ordinary replication before resuming local writers. Existing hosts can omit
this optimisation. Resume cursors retain their existing meaning; this resource
does not provide an arbitrary-time checkpoint jump or On Demand repair.

Commonlib 0.3.1 separates encrypted CouchDB HTTP responses by Security Seed
while retaining conditional revalidation within a Seed. See
[CouchDB response caching](docs/couchdb-http-cache.md) for the request,
replication-preparation, and host-adapter boundaries.

Journal receipt stops at a per-Journal decode, record, or write failure and
retries that Journal on the next receive attempt. A host can offer the explicit
'Skip stopped Journal and resume' operation for the current stopped failure;
it skips only that Journal, and a later failure stops receipt again. A skip can
leave content or history incomplete. Use the existing Reset journal received
history operation to replay entries after correcting the failure, while the
remote objects remain available and readable. See the
[Journal receive failures and recovery](docs/journal-receive-recovery.md) for
the receive, skip, and replay boundaries.

Commonlib 0.10.1 lets hosts [rescan local changes or remote Journals](docs/journal-receive-recovery.md#rescan-local-changes-or-remote-journals)
while keeping transfer history.

Commonlib 0.8.1 adds a host-backed result queue store to the `/replication` entry.
See [saving replication results in a CLI host](docs/storage-events-and-reflection.md#saving-replication-results-in-a-cli-host)
for SQLite integration, legacy queue migration, and reset handling.

## npm audit and PouchDB 9.0.0

If `npm audit` reports [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq),
run `npm explain uuid` to check which packages installed `uuid@8.3.2`.
Both `pouchdb-core@9.0.0` and `pouchdb-utils@9.0.0` request that version.
The advisory concerns the v3, v5, and v6 functions when given an output buffer.
These two PouchDB packages use v4.

npm applies overrides from the root project. To use the patched version for
these two dependencies, merge the following entries into your application's
root `package.json`. Keep any unrelated overrides.

```json
{
    "overrides": {
        "pouchdb-core@9.0.0": { "uuid": "11.1.1" },
        "pouchdb-utils@9.0.0": { "uuid": "11.1.1" }
    }
}
```

Run `npm install`, check `npm explain uuid` and `npm audit` again, and test your
application before committing the updated lockfile. These overrides change the
major version of `uuid`. After upgrading PouchDB, remove the entries when a
fresh install without them no longer reports this advisory through PouchDB.

## Package entry points

| Entry point                                        | Intended use                                                                      | Current contract status                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `@vrtmrz/livesync-commonlib`                       | `DirectFileManipulator` for integrations which access CouchDB directly            | Deliberately small, but its high-level lifecycle and file-operation semantics are not final |
| `@vrtmrz/livesync-commonlib/conflicts`             | Keyed conflict-check scheduling with bounded concurrency and explicit completion  | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/context`               | Instance-owned events, translation injection, and host-neutral standard-I/O types | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/diagnostics`           | Read-only Usage and integrity inspection, name projection, and reports            | Focused pre-1.0 diagnostic contract                                                         |
| `@vrtmrz/livesync-commonlib/storage`               | Path types, namespace and comparison helpers, and strict Unicode path resolution  | Available since 0.3.1. Host integration remains explicit.                                   |
| `@vrtmrz/livesync-commonlib/hashing`               | Chunk ID calculation and exact file-content hashing                               | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/browser`               | Rooted File System Access API storage                                             | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/node`                  | Rooted Node storage, Node standard I/O, and selected Node capabilities            | Supported platform façade; keeps Node-only dependencies behind an explicit boundary         |
| `@vrtmrz/livesync-commonlib/p2p`                   | Host-composed P2P service views and composition helpers                           | Focused, package-tested pre-1.0 contract with a temporary compatibility façade              |
| `@vrtmrz/livesync-commonlib/replication`           | Provider capabilities, interaction authority, and typed replication outcomes      | Focused, package-tested pre-1.0 host-composition contract                                   |
| `@vrtmrz/livesync-commonlib/rpc`                   | Existing LiveSync RPC and PouchDB bridge migration                                | Transitional only; not part of the stable Commonlib 1.0 contract                            |
| `@vrtmrz/livesync-commonlib/remote-configurations` | Multiple-remote profile creation, naming, and selection                           | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/settings`              | New-Vault defaults, stored-setting fallbacks, and settings migration results      | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/setup-uri`             | Encrypted Setup URI generation, availability, and import                          | Focused, package-tested pre-1.0 contract                                                    |
| `@vrtmrz/livesync-commonlib/ui-commands`           | Instance-owned typed UI command declarations and handlers                         | Focused, package-tested contract                                                            |
| `@vrtmrz/livesync-commonlib/compat/*`              | Exact legacy imports still required by existing clients                           | Migration-only; retained within 0.2.x, with removals treated as 0.3.0 breaking changes      |
| `@vrtmrz/livesync-commonlib/package.json`          | Package metadata for tooling                                                      | Metadata export, not a runtime API                                                          |

The existing `compat/services/lib` boundary retains `bindableFunction` and `lazyBindableFunction` for current clients. Their `setHandler()` methods return an `UnregisterFunction` which removes only its own current assignment; stale removers, including after an override with the same callback, and repeated removals are no-ops. Existing callers may ignore the return value. These helpers remain a migration boundary, not a general-purpose SDK integration surface.

The `compat/pouchdb/chunks` entry retains the obsolete `transferChunks`,
`balanceChunkPurgedDBs`, and `fetchAllUsedChunks` helpers for existing consumers.
Self-hosted LiveSync 1.0.44 uses the standard locked-remote recovery dialogue
in place of its purge-based cleanup recovery. Garbage
Collection V3 propagates ordinary deletion revisions and does not use these
helpers. Their compatibility exports and existing transfer behaviour remain
available; new integrations should not adopt this obsolete cleanup path.

Import only the entry point required by the current runtime. Browser code must not import the Node entry.

The Node and browser entries are platform façades. They keep platform-specific adapters and capabilities behind package-owned boundaries, so a consumer does not have to reproduce those imports or their build and review exceptions. The Node entry's selected built-in-module exports are deliberate parts of that façade. Package checks ensure that the root, context, and browser entries do not load the Node implementation.

Starting with [Commonlib 0.7.0](updates.md#070), the hosted P2P service uses
the published `@vrtmrz/rpc/p2p` room. The
transitional Commonlib `/rpc` entry retains the existing room and session
constructors and the PouchDB bridge. Hosted rooms and sessions pass
`instanceof` checks against those exports. New consumers can use the focused
`/p2p` entry to compose a LiveSync host or Fancy Kit for general RPC.

The P2P entry exposes eight focused views over one service owner, together with the maintained host-composition helpers. New consumers select only the lifecycle, peer-directory, peer-admission, targeted-transfer, change-relay, configuration-exchange, diagnostic, or connection-probe-admission view which they need. The composition result still carries a deprecated concrete Replicator façade while existing panes migrate; new consumers must not depend on that property or reach through it to a raw room or host.

## Blob helper migration

Commonlib 0.2.3 retains `createBlob`, `createTextBlob`, and
`createBinaryBlob` through the existing `compat/common/utils` entry. Existing
callers can keep those imports. `createBlob` preserves an existing Blob's
identity and MIME type; text and binary inputs produce new Blobs with
`text/plain` and `application/octet-stream` respectively.

New code which only needs Blob conversion or byte comparison should use the focused
`octagonal-wheels/binary/blob` entry in Octagonal Wheels 0.1.56 or later.
Its normalisation function is named `toBlob`; its creation functions retain
`createTextBlob` and `createBinaryBlob`. Its `isBlobContentEqual` function
compares two Blobs in bounded parts and accepts an optional synchronous or
asynchronous ArrayBuffer equality predicate. See the
[Octagonal Wheels Blob guide](https://github.com/vrtmrz/fancy-kit/blob/main/packages/octagonal-wheels/guides/imports-and-runtime.md#blob-creation-and-normalisation)
for input and runtime contracts. Commonlib 0.2.3 pins the published
Octagonal Wheels 0.1.56 dependency.

Commonlib continues to own document classification, decoding in `readAsBlob`,
and content-comparison policy. The legacy `isDocContentSame` retains its
IndexedDB selection and native receiver. Its fallback delegates bounded reads
to `isBlobContentEqual`, using the existing Commonlib Base64 encoder and host
Buffer fallback. The compatibility import retains its existing
environment initialisation; the focused Octagonal Wheels entry does not
initialise fetch or DOM services.

## Host context and initialisation

One service context belongs to one independently composed Commonlib client. It owns that client's event hub and translator. Creating a context without options creates a fresh event hub and renders Commonlib's typed canonical English messages. A host may inject a translator to provide another language:

```ts
import {
    createLiveSyncEventHub,
    createServiceContext,
    type MessageTranslator,
} from "@vrtmrz/livesync-commonlib/context";

const events = createLiveSyncEventHub();
declare const hostTranslations: { translate: MessageTranslator };
const translate: MessageTranslator = (key, parameters) => {
    return hostTranslations.translate(key, parameters);
};

const context = createServiceContext({ events, translate });
```

The host may instead extend `ServiceContext` with platform-specific capabilities. Pass the same context instance to every service in one composition so that they share the intended event channel and translator. Create a separate context for a client which must be isolated.

Context construction does not select storage, connect to a database, start replication, acquire browser permission, or install process-wide state. The host separately owns platform-resource acquisition, adapter construction, and the lifecycle order of its particular service composition.

After the Self-hosted LiveSync 1.0 work, the planned high-level composition is a narrow `createLiveSyncFileClient` factory for direct database integrations, not a general factory which exposes Commonlib's internal Service Hub. It will resolve only after its private context, services, database, and protocol settings are ready, and its returned file client will own its watches, reconnect work, and orderly disposal. Obsidian, CLI, Webapp, and other full hosts retain their host-specific compositions.

The factory is not implemented yet. Until it is available, service implementations exposed under `compat/*` retain their owning client's lifecycle rather than becoming a general public composition API.

### Host cleanup registration

Available from 0.4.0, `services.API.registerCleanup(callback)` registers synchronous
cleanup for the owning host's normal terminal unload. The default `APIService` implementation
uses the context-owned `EVENT_PLATFORM_UNLOADED` event once per registration.
CLI and browser hosts already deliver that event through `ControlService.onUnload()`
after their asynchronous lifecycle work and local database closure. An unload
interrupted before that event does not invoke these callbacks.

The Obsidian adapter delegates to native `Component.register()` and retains that
host's unload timing. This API therefore does not promise one shared shutdown
phase across hosts. Register callbacks before terminal unload, and use it for
presentation resources and subscriptions. Returned promises are not awaited;
resources which must retire before database closure belong to
`appLifecycle.onUnload` instead. The registration does not add process signals,
browser navigation handlers, or a new shutdown/recovery path.

## UI commands

Import `declareUICommand` and `UICommandRegistry` from `@vrtmrz/livesync-commonlib/ui-commands`. A declaration binds a stable command ID to its request and result types. Each `UIService` owns its own `commands` registry; declarations do not register global handlers.

```ts
import { declareUICommand } from "@vrtmrz/livesync-commonlib/ui-commands";

const showDevices = declareUICommand<void, "closed">("example:show-devices");
const unregister = services.UI.commands.register(showDevices, async () => {
    await openHostDeviceDialogue();
    return "closed";
});
const result = await services.UI.commands.invoke(showDevices, undefined);
// result is { status: 'handled', value: 'closed' } or { status: 'unavailable' }.
unregister();
```

A feature releases its handler when it unloads. The host dialogue owner remains responsible for active UI work. Duplicate handlers and conflicting declarations with the same ID are rejected; handler failures propagate. Calling an unavailable or disposed registry settles immediately. `UIService` disposes its registry on the context's plug-in-unloaded event.

## Joined device records

The `/replication` entry includes the `joined-devices` finite resource contract. A provider binds each resource to one settings snapshot; its owner calls `dispose()` in `finally`. `read()` returns recorded device IDs, chosen names, acceptance, versions, platform, and connection times where available. An absent milestone is explicit. Joined-device operations never initialise a missing CouchDB database. These records do not establish online presence.

A device records a name only after its host saves one under `SETTING_KEY_JOINED_DEVICE_NAME` through `setting.config`. The next successful compatibility check adds, updates, or removes it in that device's record on the remote. Use `normaliseJoinedDeviceName()` from `/replication` before saving or displaying a name. Names are stored as plain text, including when end-to-end encryption is enabled, and need not be unique; the device ID remains the identity. Vault names and Customisation Sync device names are not returned.

`forget(id)` removes one other device from all participation maps and the accepted list, while retaining the lock state, preferred tweaks, and unknown fields. The CouchDB implementation rereads the existing milestone before editing and verifies removal after saving. CouchDB local documents do not reject stale revisions, so concurrent changes to other device records can be overwritten. A failed verification is reported to the caller for manual refresh and retry. Object Storage checks ETags with conditional writes and retries conflicts a bounded number of times. Missing records, unsupported conditional writes, and exhausted conflicts have distinct results. Forgetting is not credential revocation: an unlocked remote permits a returning device to register again.

## Replication statistics

Hosts can read the latest `services.replicator.replicationStatics.value` and
subscribe to that reactive source. The focused `/replication` entry exports
`ReplicationStatics`, `CouchDBReplicationProgress`, and
`ReplicationCheckpointProgress`. Existing transfer counters and `syncStatus`
retain their meanings. Starting with [Commonlib 0.7.0](updates.md#070), the
initial snapshot has `syncStatus: 'NOT_CONNECTED'` and `statsUpdatedAt: null`.
When the provider publishes statistics,
`statsUpdatedAt` records the publication time in Unix epoch milliseconds.
Replacing the provider restores the initial snapshot until new statistics
are published.

The optional `couchDB` snapshot describes the ordinary CouchDB replication
attempt. Other providers omit it. Its `phase` distinguishes `one-shot`,
`catch-up` (the pull preceding each continuous start or reconnect),
`continuous`, and `idle`. Preparation can expose a phase before directional
progress is available. This is independent of activity, pause, or failure in
`syncStatus`; entering `continuous` does not establish that Vault reflection
has finished or that editing is safe.

Optional `pull` and `push` observations each contain:

- `checkedChanges`: changes-feed entries presented for revision comparison,
  including both existing and missing revisions. One entry with several
  revisions counts once; repeated entries during retries can count again.
  This is neither a Vault file count nor an exact count of skipped transfers.
- `completedBatches`: batches which reached PouchDB's checkpoint notification,
  including batches which transferred no documents.
- `lastSeq`: the last processed checkpoint position, preserved as a number or
  an opaque string. It is not a remaining-work estimate, percentage, or proof
  that a checkpoint was durably written.
- `checking`: observed revision comparison in the current batch, cleared by
  a transfer notification, pause, or termination. It does not establish that
  network transfer has not begun.

Counts and positions reset for each underlying PouchDB handler, including the
transition from catch-up to continuous replication and a replacement attempt.
Completion, failure, and cancellation retain final values with `phase: 'idle'`
and `checking: false`. Replacing the provider clears its previous snapshot.

Checkpoint events are accumulated internally and published periodically
(currently about 200 ms). Transfer, pause, and terminal boundaries flush
pending observations promptly. The interval is an implementation detail.
The observer releases its timer and listeners on termination; late callbacks
cannot publish into the next attempt. These observations do not modify the
replication options, received documents, or native checkpoints.

## Rooted storage

Both platform storage factories receive an existing root from the host. They never select a directory, request browser permission, infer a process directory, or persist a handle.

```ts
import { createFileSystemAccessStorage } from "@vrtmrz/livesync-commonlib/browser";

declare const authorisedRoot: FileSystemDirectoryHandle;
const storage = createFileSystemAccessStorage({ rootHandle: authorisedRoot });
await storage.write("notes/example.md", "# Example");
```

```ts
import { createNodeStorage } from "@vrtmrz/livesync-commonlib/node";

const storage = createNodeStorage({ rootPath: "/srv/livesync" });
await storage.write("notes/example.md", "# Example");
```

See [the platform storage contract](docs/platform-storage.md) for path, ownership, and permission details.

## Standard input and output

CLI hosts can inject the platform-neutral `StandardIo` contract from the context entry. The Node entry supplies the concrete stream adapter. This keeps command input and protocol output testable without treating logging or process lifecycle as standard I/O.

```ts
import type { StandardIo } from "@vrtmrz/livesync-commonlib/context";
import { createNodeStandardIo } from "@vrtmrz/livesync-commonlib/node";

const standardIo: StandardIo = createNodeStandardIo();
standardIo.writeStdout("ready\n");
```

See [the standard-I/O contract](docs/platform-standard-io.md) for host composition and test-double examples.

<a id="ordinary-deletion-recovery-unreleased"></a>

## Ordinary deletion recovery

Available in Commonlib 0.4.2. Hosts using the ordinary file handler can opt in to
recovery of retained logical deletions by supplying provenance key enumeration. Recovery preserves edited or
unproven files, uses existing Chunk delivery policy, and reports physical removal
and interrupted bookkeeping separately. Hosts which do not opt in retain their
existing scanner policy. See [the recovery contract](docs/deletion-recovery.md)
for capability composition, concurrency, runtime costs, and verification limits.

## Settings lifecycle

New-Vault recommendations are deliberately separate from the conservative values used to complete older stored settings. The focused settings entry also reports migrations and safety-review requirements without changing a user's synchronisation choices or persisting a device-local acknowledgement.

See [the settings lifecycle guide](docs/settings-lifecycle.md) before initialising, importing, resetting, or migrating settings.

## Setup URI sharing

The focused Setup URI entry offers an Ephemeral mode bound to the current fixed seven-day window and a Persistent mode compatible with existing readers. Both use the same URI structure. See [the Setup URI sharing guide](docs/setup-uri.md) for the availability boundary, import behaviour, and compatibility limits.

## Database diagnostics

The focused `/diagnostics` entry provides read-only Usage and integrity reports, with original names or temporary pseudonyms selected by the host for each run. Integrity inspection covers normal-file Metadata, current conflict branches, and content comparisons for suspect groups in the local database and, by default, CouchDB; the host can exclude the remote source for one run. See [Database diagnostics](docs/database-diagnostics.md) for coverage, progress, cancellation, pseudonym lookup, and privacy boundaries.

Integrity Markdown places a compact state summary and review index before all findings, while retaining each observation and its follow-up references. This formatting does not change the projected JSON data or schema; see [the Markdown field guide](docs/database-diagnostics.md#compact-integrity-markdown-report) for the meaning and limits of its review index.

```typescript
import {
    analyseDatabaseUsage,
    createDiagnosticNameMapper,
    createLocalDiagnosticSource,
    formatUsageTSV,
    parseDiagnosticPathToken,
    projectUsageReport,
} from "@vrtmrz/livesync-commonlib/diagnostics";

const result = await analyseDatabaseUsage({ source: createLocalDiagnosticSource(localPouchDB) });
const mapper = createDiagnosticNameMapper("pseudonym");
const report = projectUsageReport(result, mapper);
if (report.status === "complete") {
    const tsv = formatUsageTSV(report);
    // Present the report through the host's own UI or output stream.
}
```

Path pseudonyms include the report salt. A consumer can parse that token and supply its salt to a new mapper for a targeted follow-up against exact local Metadata paths:

```typescript
const pathToken = report.rows[0]?.path;
const parsed = pathToken === undefined ? undefined : parseDiagnosticPathToken(pathToken);
if (parsed) {
    const followUpMapper = createDiagnosticNameMapper("pseudonym", parsed.salt);
    const candidateToken = followUpMapper.path(storedVaultRelativePath);
    // Compare this token with the path pseudonym on this device.
}
```

The parser accepts only complete path tokens; it does not reverse them to recover a path. The salt is public, so a guessed path can be checked. Older ordinal pseudonyms have no corresponding lookup.

## Chunk ID calculation

The `/hashing` entry exports `HashManager` and its `HashManagerCoreOptions` type. It uses the same implementation as database writes, including legacy algorithms and independent ID keys. Hosts supply their settings service and await `initialise()` before calling `computeHash(piece)`.

`computeHash` returns the Chunk hash, including the `+` prefix when encryption is enabled; the database adds its `h:` namespace separately. Reuse a manager for repeated calculations with the same configuration, create a new manager when changing the legacy algorithm or passphrase, and call `clearCaches()` when retiring it. This releases retained key preparation; it does not erase existing settings or in-flight operations. The entry performs ID calculation and does not write Chunks to a database.

## File content hashing

`computeFileContentHash(content: Blob)` returns a `sha256:<lowercase hexadecimal>` digest of the exact bytes. It includes Blob reading and serialises concurrent hashes to limit whole-file buffer overlap. File-reflection provenance uses this helper to recognise unchanged content independently of retained revision history; it does not replace Chunk ID calculation.

## Remote connection profiles

New profile-management code can create or update a CouchDB, Object Storage, or P2P connection through the focused remote-configurations entry. Profile IDs provide identity, display names remain editable presentation, and the active selection is explicit. Older flat connection fields remain a runtime projection and an import-compatibility boundary rather than the preferred persistence model.

See [the remote configuration profile guide](docs/remote-configurations.md) for creation, activation, P2P selection, legacy import, persistence, and verification responsibilities.

## Remote database feature compatibility

CouchDB stores the representations already in use as feature identifiers in its version document. Assess that document before synchronisation or direct file operations, and retain unknown identifiers for host diagnostics. See [the remote feature compatibility contract](docs/remote-feature-compatibility.md) for the wire format, update rules, and recovery boundaries.

Commonlib 0.3.0 provides [Unicode NFC path identity](docs/unicode-path-identity.md) with CouchDB, Object Storage, and P2P for maintained CLI and Obsidian host integrations. Application adoption remains in [Self-hosted LiveSync #1309](https://github.com/vrtmrz/obsidian-livesync/pull/1309). Changing an existing database's path identity requires coordinated Rebuild and Fetch. P2P participants must all be updated and migrated.

## Direct database watches

Commonlib 0.3.1 lets direct CouchDB integrations select
`pathNormalizationVersion: 1` in `DirectFileManipulator` options. Omitted or
`0` retains Legacy identity. The configured mode must match the database;
NFC does not relabel a populated Legacy database. A confirmed empty database
can declare the selected feature before its first Metadata write. Hosts still
own physical path resolution and the coordinated migration of existing data.

Direct CouchDB reads use the same Chunk arrival waiting and bounded retry processing as application replication. They retrieve missing Chunks through the prepared source connection, including its decryption transforms, without writing fetched Chunks back to that source.

Existing integrations can use `DirectFileManipulator.beginWatch(callback, checkIsInterested?, onCheckpoint?)`. The file callback retains its `(doc: ReadyEntry, seq?: string | number)` signature. Resolving it acknowledges delivery. An incomplete read or rejected delivery remains pending and retries after delays from one second up to 30 seconds, while other documents continue. At most four file-processing operations run concurrently. A newer change for the same document supersedes its pending read, including deletion, rename, or exclusion by `checkIsInterested`.

The optional third callback, `(seq: string | number) => Promise<void> | void`, receives the completed feed position before the first unfinished change. Persist that checkpoint before resolving the callback. Commonlib retries rejected checkpoint notifications and advances `since` only after acknowledgement. A successful file callback can have a later sequence than this safe checkpoint; do not save its sequence independently. Sequence tokens are opaque. Without a checkpoint callback, `since` advances in memory.

Reconnects replay from `since`; a new process must restore the host's saved checkpoint before starting its watch. There is no persistent retry queue, so consumers must tolerate repeated delivery after reconnect or restart. `endWatch()` cancels watch retry and reconnect timers and prevents pending reads from delivering into a stopped or replacement watch. `close()` also retires the Chunk fetcher. Already-invoked host callbacks finish their own work, and callbacks for the same document remain serialised across stop and restart. Outstanding transport reads occupy a processing slot until they settle. A disconnected watch still owns its scheduled reconnect and rejects a duplicate `beginWatch()` call.

Logical deletions and note-shaped tombstones are delivered with empty `data` without loading deleted Chunks. A bare tombstone can reuse pending note metadata; without known metadata it remains ignored because an obfuscated document ID does not supply a file path.

## Contract scope

The package is currently an infrastructure and compatibility boundary. The context, rooted-storage, standard-I/O, and revision-tree safety contracts have focused cross-platform, instance-isolation, or real-PouchDB tests. Platform details which cannot be shared, such as file timestamp fidelity and browser permission handling, remain host concerns and are documented separately.

`DirectFileManipulator` is useful for existing integrations, but its enumeration, watch ownership, failure, conflict, concurrency, readiness, and disposal semantics are not a stable high-level SDK contract. It is the migration source for the planned file client, not the shape to preserve as the new API.

The accepted replacement direction is an asynchronously created file client with stable `list`, `get`, `put`, `delete`, `watch`, and `close` operations. The operation result, conflict, concurrency, watch checkpoint, retry, and error contracts still require focused decisions and tests before that client can be published.

Package developers should read [the developer guide](docs/development.md). The focused contracts are described in [the storage guide](docs/platform-storage.md), [the standard-I/O guide](docs/platform-standard-io.md), [the settings lifecycle guide](docs/settings-lifecycle.md), [the remote configuration profile guide](docs/remote-configurations.md), [the remote feature compatibility contract](docs/remote-feature-compatibility.md), [the conflict-resolution guide](docs/conflict-resolution.md), and [the P2P transport lifecycle guide](docs/p2p-transport-lifecycle.md).

## Maintained-host examples and evidence

The package boundary is exercised by Self-hosted LiveSync's Obsidian plug-in, CLI, WebApp, and WebPeer compositions. Their validation is not uniform: the Obsidian plug-in and CLI have the strongest device and long-running synchronisation evidence, while WebApp and WebPeer have focused adapter and runtime tests, browser smoke tests, a cross-application P2P scenario ending at the production CLI, and public Pages smoke validation.

See [Maintained-host examples and evidence](docs/proven-in-use.md) for composition points, downstream tests, and remaining limits. This optional page records examples and evidence; it does not define package support or create a release or adoption requirement. The examples deliberately separate focused public entries which a new consumer may copy from `compat/*` imports which exist to migrate the current application.

## Licence

MIT

## Shared value helper migration

The shared formatter displays positive infinity as `∞y`, including through the existing `timeDeltaToHumanReadable` entry. Other duration formatting cases retain their previous behaviour.

Commonlib 0.2.3 keeps `timeDeltaToHumanReadable`,
`splitCustomRegExpList`, and `constructCustomRegExpList` at the existing
`compat/common/utils` entry. They delegate to `formatDuration` in
`octagonal-wheels/notation/duration` and the delimiter helpers in
`octagonal-wheels/string`. Commonlib's internal `asCopy` helper delegates to
`cloneViaJSON` in `octagonal-wheels/encoding/json`; it does not add a Commonlib
public entry. New general-purpose callers can use the focused Octagonal Wheels
entries in Octagonal Wheels 0.1.56 or later.

Duration units and rounding remain unchanged. The delimiter adapters retain
their tagged types and string coercion; splitting removes empty parts and
does not interpret escapes. `asCopy<T>` retains its existing type signature
for compatibility. The typed `cloneViaJSON` entry instead constrains its input
to JSON-compatible types and defaults its output type to that input shape.
Explicit output types are caller assertions, not runtime validation. The legacy
adapter still follows native JSON behaviour for Dates, undefined fields, and
toJSON hooks; neither entry preserves prototypes or shared object identity.
