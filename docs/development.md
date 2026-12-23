# Commonlib development

This document is for Commonlib developers. Package consumers should begin with the root README and the focused platform guide.

## Repository and package boundary

The source tree is larger than the supported package surface. Consumers may import only paths in the generated package export map:

- `src/index.ts`, `src/context.ts`, `src/storage.ts`, `src/settings.ts`, `src/remoteConfigurations.ts`, `src/p2p/index.ts`, `src/platform/browser/index.ts`, and `src/platform/node/index.ts` define the focused entries;
- `src/conflicts.ts` defines the host-owned conflict-check queue contract; `src/concurrency/keyedPendingWork.ts` remains package-private;
- `src/replication/index.ts` defines the focused provider-capability and interaction contract for hosts which compose replication;
- `src/diagnostics/index.ts` defines read-only Usage and integrity inspection, report projection, and formatting; hosts own the run dialogue and output destination;
- `src/rpc/index.ts` defines a transitional entry for the existing LiveSync P2P composition, not a stable Commonlib 1.0 contract;
- `_tools/build-package.mjs` compiles those entries and creates the publishable manifest under `.package`;
- `docs/migration/downstream-imports.json` is the reviewed inventory from which explicit `compat/*` exports are generated;
- `docs/migration/compatibility-classification.json` assigns every inventoried compatibility path to one reviewed owner and migration policy, with a boundary test preventing omissions and duplicate classifications;
- colocated `*.unit.spec.ts` and `*.unit.test.ts` files exercise implementation and result contracts; and
- colocated `*.integration.spec.ts` files, `test/integration`, and the integration runner own checks against disposable CouchDB and S3-compatible services.

Files elsewhere under `src` are implementation details unless a focused entry re-exports them or the compatibility inventory names them. Do not use the source layout, TypeScript path aliases, or the presence of generated declarations as evidence of a supported consumer import.

## Storage path boundary

The `/storage` entry, published in Commonlib 0.3.1, owns namespace helpers,
comparison keys, and strict component resolution. The [design](design_docs/storage_path_resolution.md)
and [decision record](adr/2026_11_shared_storage_path_resolution.md) separate
that contract from host handles, caches, watchers, and migration. See the
[platform guide](platform-storage.md#unicode-path-resolution) for composition.
The [Unicode identity contract](unicode-path-identity.md) retains its existing
Metadata, remote-admission, and database-migration rules.

## Module filenames

For new or renamed TypeScript and JavaScript source modules, start the filename
with an upper-case letter when the file contains a class with the same name,
such as `ServiceHub.ts`. Use a lower-case initial when the module primarily
exports functions, such as `fastForward.ts`. Follow the surrounding filename
style for the rest of the basename. Corresponding test files use the same
basename, such as `fastForward.unit.spec.ts`. Retain established names for
unrelated files and separate conventions for components or other file types.

## Ordinary file handler implementation

`src/serviceModules/ServiceFileHandlerBase.ts` retains the public file-handler
class and its existing import path. Its implementation lives in the sibling
`ServiceFileHandlerBase/` directory. These modules are package-private; they do
not add consumer entry points.

| Modules                          | Responsibility                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `context.ts`, `storage.ts`       | Capture injected services, own per-instance state, retain host method dispatch, and resolve file paths, stubs, and bodies. |
| `locking.ts`                     | Acquire sorted document locks and run deferred conflict hooks after releasing them.                                        |
| `provenance.ts`, `scanning.ts`   | Track the displayed revision and content evidence, classify storage, revalidate snapshots, and inspect scan hints.         |
| `saving.ts`                      | Save ordinary or reconciled storage content and handle explicit base-revision selection.                                   |
| `deletion.ts`, `renaming.ts`     | Apply deletion, revision removal, and source-preserving rename operations.                                                 |
| `deletionRecovery.ts`            | Recover retained logical deletions and interrupted cleanup under opt-in provenance and shared file admission.              |
| `reflection.ts`, `protection.ts` | Reflect database revisions while protecting unsynchronised storage content.                                                |
| `events.ts`, `selection.ts`      | Interpret ordinary, restored, retried, and replicated events against current selection and storage.                        |
| `chunks.ts`                      | Repair chunks through the host's save method with bounded concurrency.                                                     |

The facade acquires document locks at public operation boundaries. Internal
operations reuse the caller's locks; routing them back through a public wrapper
would acquire the same lock again. The context captures the injected service
references at construction and resolves existing overridable getters and methods
when used. Its hash cache and deferred conflict checks belong to one handler
instance. It contains no additional persistent state.

Keep the final snapshot validation and the destructive storage operation in the
same reflection stage. A candidate snapshot is evidence to recheck, rather than
permission to write later. The [provenance contract](conflict-resolution.md#file-reflection-provenance)
owns branch selection and recovery policy. Function TSDoc records inputs, lock
ownership, effects, completion, and refusal conditions, including private helpers.

`src/managers/StorageEventManager.ts` likewise keeps its existing host-facing
class. Its extracted functions and their focused tests live in
`src/managers/StorageEventManager/`. These organise the event lifecycle separately
from the file handler's database and storage effects.

## P2P and RPC implementation

`src/replication/trystero/TrysteroReplicator.ts` retains the existing replicator
interface, wire command assembly, peer-arrival policy, and host lifecycle. Its
internal modules use narrow capabilities rather than the complete replicator:

| Module under `TrysteroReplicator/` | Responsibility                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `changeRelay.ts`                   | Own the changes feed, broadcast state, followed peers, and last sequence; schedule notifications and request pulls.                 |
| `peerAgreement.ts`                 | Request authentication and compare tweak, path-identity, and ID-derivation agreement without exposing the ID key.                   |
| `configurationExchange.ts`         | Prepare shared settings, obtain passphrases, encrypt or decrypt configuration, and validate imported ID settings.                   |
| `progress.ts`                      | Own acknowledged-attempt state and module-realm attempt numbering, project progress events, and report progress to the peer.        |
| `configuredTargets.ts`             | Resolve configured peer names, wait for discovery with listener cleanup, and aggregate sequential baseline synchronisation results. |
| `transfers.ts`                     | Own available and active peer sets, apply transfer gates, run the shared replication engine, and finalise progress.                 |
| `relayControl.ts`                  | Adapt shared Trystero relay controls and disconnect a captured socket set without changing host-stop ordering.                      |

The facade's existing relay accessors refer to the relay's single state object.
Agreement and configuration operations obtain snapshot settings and current
policy at their documented stages. The host retains peer acceptance, database
validation, transport binding, and finite-transfer ownership. Public method
dispatch remains dynamic so host overrides continue to apply. The operations
use `octagonal-wheels/context` to bind named, standalone functions. Each function
declares only the dependencies and state it uses, or accepts a composed operation
instead of that operation's dependencies. Factories allocate state and connect
these functions; construction starts no database or RPC work. State-bearing
bindings retain the owner object so existing facade setters remain effective.

Shared result, progress, acknowledgement, and peer-admission data contracts live
in `src/replication/trystero/replicationTypes.ts`, independently of their operation
owners. The facade, projection, diagnostic, and wire adapters import that leaf
rather than importing types back from the implementations they support. Local
failures retain their original error values; the separate wire result uses
JSON-safe RPC error data. Existing type export paths remain available as
re-exports. Transfer methods borrow the session owner's
signal and retain dynamic public dispatch for pull and reverse-sync requests.
Progress attempts remain ordered across room replacement within one module
realm; peer departure removes one acknowledgement history, and close clears all
histories and active transfer sets. Configured-target discovery releases event,
abort, and timeout hooks before continuing into per-target processing.

`TrysteroReplicatorP2PClient` accepts the neutral `rpcSessionProvider.ts`
capabilities and retains the supplied provider type through its generic parameter.
Each operation resolves the provider's current room, including calls made through
a cached database facade. Closing clears the provider and cached facade; `remoteDB`
then returns `undefined`, while `getRemoteDB()` throws
`Error('Not connected to any room')`. Calls through an earlier facade also reject.
Existing call timeouts, notification semantics, and method namespaces remain unchanged.

`TrysteroReplicatorP2PServer/peerAdmission.ts` contains the named decision,
prompt, policy, and admission functions. The Server retains its persisted store,
temporary decisions, advertisements, and pattern caches; getter capabilities
keep replacements and public method overrides visible. Policy tests require no
database, room, or complete host environment. Decision types remain available
through their previous Server exports.

The Server's optional third constructor argument accepts `createRoom`, defaulting
to Trystero's `joinRoom`. The server subscribes to diagnostics before joining.
Starting with [Commonlib 0.7.0](../updates.md#070), it creates a Fancy Kit
room over the `rpc2` action through `TrysteroRpcRoom`.
The adapter uses a native `AbortController` by default and converts handler
cancellation reasons to Commonlib `RpcError` instances before aborting.
The RPC room owns its message and peer-event subscriptions. Commonlib supplies peer admission,
method binding, and room shutdown. The adapter uses the decoded request to
retain the full method name in notification warnings and redacts callback
errors from those warnings. Response-bearing calls carry the original
structured errors when they can be normalised. The public
Commonlib `RpcRoom` retains the standalone room constructor. An
`instanceof RpcRoom` check recognises standalone Commonlib rooms and hosted
`TrysteroRpcRoom` instances. Both rooms use Fancy Kit's `RpcSession`.
Registration and the synchronous `beforeAdvertisement` hook precede
advertisement sending. The boundary spec uses real RPC rooms and paired fake
Trystero rooms to verify calls, notifications, cancellation, errors, and close.
It also verifies the PouchDB helpers against an in-memory database over those rooms.
The packed-consumer check composes the hosted room and session with the
Commonlib PouchDB helpers.
The replicator facade's optional fourth constructor argument supplies relay
controls, preserving its third finite-operation-owner argument. Disconnection
reads sockets, pauses reconnection, closes the captured set, and starts the public
host-stop operation in the original order. Default controls use the shared
Trystero registry.

The standalone `src/rpc/RpcRoom.ts` retains registrations, inbound request
routing, transport, and chunk state. `RpcRoom/pendingInvocations.ts` owns outbound response waits,
deadlines, abort subscriptions, settlement, and request-before-cancel ordering.
The room supplies transport, request IDs, timing, and warning callbacks, and
forwards peer departure and close events. Notifications bypass this coordinator.

The internal modules have focused unit tests beside their implementations.
Direct function tests supply only the capabilities used by that operation;
factory tests retain coverage of state sharing and lifetime integration.
Configured-target discovery returns a Promise to adapt advertisement, abort,
and timeout callbacks. Registration and the initial predicate run inside its
executor so setup exceptions remain rejections, while cleanup remains synchronous.
Their lifetime boundaries retain the existing feed stop boundaries and synchronous
invocation-wait cleanup. They add no consumer entry points, persistent state,
retry policy, or new queue policy. Function comments record settings provenance,
secret exclusions, completion meaning, error boundaries, and cancellation order.

## File-name lookup implementation

`ServiceFileAccessBase.ts` forwards name queries to the host adapter or its
package-private `ServiceFileAccessBase/fileNames.ts` fallback. The fallback
retains one typed request for the active storage-event count and comparison
policy, shares its pending listing, and uses `FilePathIndex` to select candidates.
A fresh read retires that request before listing again. Older completions remain
visible to their original callers without replacing a newer retained request.
`StorageAccess` inherits the name-query methods from the shared `FileNameLookup`
contract. The host adapter's indexed capability remains optional; the facade's
fallback keeps both methods available without redeclaring their signatures.

The fallback factory owns only its active-request state. Index creation, request
reuse, candidate selection, and rejection retirement are named module-level
operations with explicit state and dependency parameters. Listing-only operations
accept just `getFileNames`; observation counting is required only by candidate
selection. Direct operation tests cover promise sharing, re-entrant invalidation,
older request rejection, and policy snapshots alongside the factory contract tests.

## Service composition and state ownership

Commonlib uses four related forms of composition. Choose between them by ownership and dependency direction, not merely by whether an implementation has mutable state.

- A **Service** is a long-lived contract in the Service Hub. Add a handler to an existing Service when the behaviour is a simple extension of that contract.
- A **serviceFeature** is a typed composition function. It accepts only the Services and ServiceModules named by `NecessaryServices`, then registers handlers, commands, lifecycle bindings, or other host glue. It is not added to a runtime registry. A serviceFeature may return a focused view or controller, and may retain bounded private state when that state belongs only to the composed feature.
- A **ServiceModule** is a long-lived stateful or resource-owning object constructed by the host and shared through the typed `ServiceModules` record. Use one when several consumers need the same operational capability or lifecycle, such as storage access, file handling, or database rebuilding. State alone does not make a ServiceModule necessary.
- An **AbstractModule** is the legacy application module layer. Existing modules may continue to own application behaviour, but new composition should not acquire the broad core merely to gain lifecycle access or shared dependencies.

`NecessaryServices<T, U, THub>` selects dependencies from a chosen Service Hub source, defaulting to `ServiceHub`, and retains `context` only when that source exposes it. Declare additional collaborators in the feature's own dependency type. `createServiceFeature()` preserves the supplied function's complete signature and result, but does not infer dependency keys from its body; annotate the host parameter when a narrow dependency contract is intended. Unannotated legacy callbacks retain the default `ServiceHub` contract for compatibility.

Keep operation host types focused on the dependencies the operation uses, and let the composer add the Services required for logging, lifecycle access, or handler registration. Where an exported compatibility host must remain broad, use narrower private host types for the implementation. The examples in [Service feature composition](service-feature-composition.md) show these separate boundaries.

When a feature needs state, separate the component which owns that state, its transitions, and its invariants from the code which connects it to application lifecycle events and downstream effects. Give the stateful component narrow collaborators or callbacks rather than the complete Service Hub or application core. Keep application-level handler registration and host-specific presentation in the surrounding serviceFeature. A handler or effect which is part of the state contract, such as querying unresolved errors or reporting their first occurrence, may remain inside the stateful component when its input and output ports are explicit and bounded.

Settings storage follows the same ownership boundary. Each host selects one exact-key asynchronous `ValueStore & ValueDeleter` at its composition root and supplies it as the setting service's required `deviceValues` dependency. `setting.deviceValues` is that root; `setting.config` wraps it with the existing Vault and database-suffix scope, and the Service Hub `config` property aliases the same view. Commonlib does not discover browser globals or provide a module-global fallback. Keep existing local keys on the exact-key root, preserve configuration key names, and await Value Store operations. See [Settings lifecycle](settings-lifecycle.md#host-storage-for-device-values-and-configuration) for the key mapping and host example.

Existing features illustrate this direction:

- `targetFilter.ts` keeps each cache or readiness gate inside the factory which owns the corresponding predicate. `useTargetFilters` composes those predicates and registers them in the required order.
- `prepareDatabaseForUse.ts` keeps the initialisation sequence independently testable. `usePrepareDatabaseForUse` constructs its error manager and binds the operation to the database lifecycle.
- the P2P composition keeps durable policy and room-session transitions in focused state owners, while `useP2PReplicatorFeature` connects those owners to Services and exposes narrow consumer views.

Older code does not apply this boundary consistently. Improve it when changing the affected ownership or lifecycle; do not perform an unrelated mechanical conversion merely to change the abstraction name.

Use interaction-based, London School unit tests at a serviceFeature boundary. Verify which collaborator is called, in which order, what is not called after a failure, and which handler receives the composed operation. Test the focused state owner separately for its transitions and invariants. If a unit test requires a broad core fixture, a deep chain of mocks, import-order substitution, or knowledge of unrelated services, stop and review the responsibility and dependency boundary before adding more test machinery. Difficulty writing a clean interaction test is a design-review signal, not a reason to expose more internals.

See [Service feature composition](service-feature-composition.md) for the decision table, current examples, state-ownership rules, legacy Module boundary, and London School testing guidance.

## Local validation

For a complete local package gate, run:

```bash
npm ci
npm run verify:package
```

`verify:package` type-checks the source, runs the unit suite and package-boundary tests, validates release selection, builds the compiled package, and checks the exact packed consumer boundary.

Run the managed integration suite as a separate gate when CouchDB streaming fetches, S3-compatible storage, or their dependencies could be affected:

```bash
npm run test:integration:managed
```

During focused work, the component scripts remain available independently:

```bash
npm run check:types
npm test
npm run test:contracts
npm run test:boundary
npm run test:package
```

`test:package` builds the compiled package, packs it, installs the tarball into a clean consumer fixture, exercises Node imports, type-checks public entry points, and creates representative browser bundles. It also verifies that browser and context entry points do not pull in Node-only code, Svelte, or the complete language catalogue unintentionally.

The package check needs access to an npm registry with audit support. It audits
the ordinary consumer lockfile and checks the affected copies with `npm explain uuid`.
Only [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)
at moderate severity through the two PouchDB 9.0.0 dependencies documented in
the README is allowed. A separate lockfile with the README overrides must have
no findings. When the ordinary audit is clean, review the exception and the
README together. Registry errors fail verification.

The iOS 15 syntax check covers the six representative browser bundles and the
Worker script before it is embedded as a string. It checks class static blocks,
regular expression lookbehind, and the `v` flag in literals and direct
`RegExp` calls with literal arguments. Hosts still need to check their final
bundles, dynamically constructed patterns, and runtime API availability.

The browser Worker bundle uses one RPC pool for chunking, encryption, and decryption. The Self-hosted LiveSync plug-in initialises it with the event hub for its own lifecycle. The package check exercises the existing compatibility entry and verifies that it and Commonlib's internal alias resolve to the same implementation for each runtime. Both runtimes return a synchronous factory for each Worker splitter. Node consumers can still `await` the factory and should use `await` when migrating a call that chained `.then()` on the former direct V1 or V2 result.

Browser splitters send ordered arrays of whole chunks over a dedicated `MessagePort` transferred by RPC. The consumer returns byte credit when it advances past each array. A chunk larger than the initial grant travels alone once all earlier batches have been refunded. The public split iterator still yields individual chunks.

The browser pool permits as many active splits as it has Worker slots, and encryption and decryption RPCs bypass this limit.

`test:contracts` runs the host-neutral result contracts which are intended to be reusable while implementations move:

- `test:contract:context` verifies event delivery, default instance isolation, translation results, and host extension of `ServiceContextContract`;
- `test:contract:platform-storage` runs one result table against Node storage and browser File System Access storage, including missing paths, text and binary round trips, append, listing, removal, root handling, and traversal rejection; and
- `test:contract:standard-io` verifies the injectable contract, UTF-8 decoding across chunks, text and binary output, and line-oriented prompting through injected Node streams.

These scripts are deliberately available independently of CI. Add a focused result contract before moving another platform API; do not infer compatibility from matching TypeScript shapes alone. Platform-specific behaviour, such as timestamp fidelity, must remain documented outside the shared result set.

The settings lifecycle has an additional focused unit table in `src/common/models/setting.lifecycle.unit.spec.ts`. Extend it whenever a schema migration, a new-Vault recommendation, or downgrade handling changes. A stored setting must keep its explicit value unless the migration itself documents a deliberate transformation.

The multiple-remote profile contract has focused unit coverage in `src/serviceFeatures/remoteConfig.unit.spec.ts`. Extend it whenever profile identity, generated display names, activation, P2P selection, URI serialisation, or legacy migration changes. New hosts should import the reviewed primitives through `/remote-configurations`; `compat/serviceFeatures/remoteConfig` remains the wider migration surface used by existing clients.

The full offline scanner applies both the host's target-file policy and Commonlib's built-in `shouldBeIgnored` policy before constructing storage/database pairs. This keeps legacy LiveSync log files and flag files outside ordinary create, restore, and delete decisions even when a host accepts their file extension. Lower-level write guards remain a defence for direct calls; they are not the normal full-scan filter. The complete pair-state decision matrix and database-to-storage reflection result contract are documented in [Full offline scan](offline-scanner.md). Extend that document, the Cartesian action test, and both collection-side tests whenever the policy changes.

The watcher deletion checks and the separate database-to-storage reflection path are documented in [Storage events and database-to-storage reflection](storage-events-and-reflection.md).

File-path parsing recognises only the leading `i:`, `ix:`, and `ps:` namespaces. Colons elsewhere belong to the path, including the complete remainder after one namespace. Document-ID parsing additionally recognises `h:` and `f:`; those document IDs are not ordinary storage paths. Keep normalisation, selection patterns, and database lookup on the complete path. `pathPrefixes.unit.spec.ts`, `typeUtils.unit.spec.ts`, and `PathService.unit.spec.ts` cover these conversions, and `ServiceFileHandlerBase.colonPaths.unit.spec.ts` exercises storage and reflection with real PouchDB Metadata and Chunks. Host filename restrictions remain a separate contract: a host must not interpret an unsupported name as permission to write a shortened one.

Before HKDF decryption, an obfuscated Metadata document's `path` field contains an encrypted payload beginning `/\:` rather than a logical file path or a document ID. Read that field directly for decryption; apply path and ID conversion only after obtaining the decoded path. `encryption.unit.spec.ts` covers this round trip, the legacy V1 path fallback, and decoded PouchDB replication events. `StreamingFetch.unit.spec.ts` covers decryption before the initial fetch writes and checkpoints a document.

The revision-tree safety rules are documented in [Conflict resolution and file provenance](conflict-resolution.md). `ConflictManager.unit.spec.ts` owns common-ancestor and conservative merge behaviour, deterministic pair selection for multiple live leaves, and reconstruction from the committed tree between stages. `EntryManagerImpls.unit.spec.ts` owns the distinction between force-writing below an exact revision and conditionally advancing a current live leaf through PouchDB's ordinary revision check. `ServiceDatabaseFileAccessBase.unit.spec.ts` owns all-branch content discovery, short-circuiting history existence checks after an exact match, exact-revision logical deletion, and the public live-base result and event boundary. `ServiceFileHandlerBase.unit.spec.ts` owns the injected provenance policy for edit, deletion, and rename operations, together with user-selected reflection, child creation, strict matching, matching-provenance cleanup after exact branch deletion, and stale-revision refusal. `LiveSyncLocalDB.unit.spec.ts` owns chunk reachability across current winners, shared chunks, live conflicts, available merge ancestry, conflict resolution, and PouchDB replication of collection and recreation. Extend the relevant sides when changing conflict resolution, compaction handling, provenance, chunk collection, or database-to-storage overwrite protection.

`LiveSyncReplicator.unit.spec.ts` owns the CouchDB remote-chunk batch contract: a mixed `_all_docs` result must return each available document even when another keyed row reports an error. `ChunkFetcher.unit.spec.ts` owns the consumer behaviour: it writes valid returned chunks and emits `missingChunkRemote` only for requested IDs which are absent from the returned set. Extend both sides when changing remote chunk acquisition or missing-chunk delivery.

Direct CouchDB hosts supply a database-bound `ChunkFetchSource` through the optional `LiveSyncLocalDB` runtime factory. `LiveSyncManagers` passes it to the shared `ChunkFetcher`; application hosts omit it and retain active-replicator retrieval and local persistence. The direct source reads the prepared database and accepts results without writing them back. Recreate it with each database instance so reopening cannot retain a closed connection. `ChunkFetcher.source.unit.spec.ts` covers direct retrieval, delayed availability without change notifications, bounded failure, and teardown. `DirectFileManipulatorV2.integration.spec.ts` covers encrypted arrival before and during an outstanding read, with assertions that the reader does not write Chunks back.

`DirectFileWatchOwner` owns the direct watch lifecycle. Its per-client state retains unfinished reads, same-document delivery ownership, and pending checkpoint persistence across stop and restart. Each watch session separately owns its pending documents, connection generation, and timers. Named operations receive explicit contexts through Octagonal Wheels `bindContext`; per-file and per-delivery scopes release their bookkeeping after the operation settles. Feed cancellation and timer cancellation remain synchronous in `endWatch()`, independently of unfinished reads or host callbacks. The owner tests cover retries, safe checkpoint positions, replacement sessions, and failure handling; `DirectFileManipulatorV2.unit.spec.ts` retains the public state, database binding, and close-order checks.

`RemoteService.connect()` returns an owned CouchDB connection as the existing flat `{ db, info }` result with an idempotent `close()` method. `close()` first aborts outstanding abort-capable requests in that connection, then closes the PouchDB handle. The owner must transfer or close the complete connection; passing only `db` loses the cancellation boundary. A skipped information request retains the established placeholder in `info` for compatibility. `OwnedCouchDBConnection`, its opening options, and the checked `CouchDBReplicationConnection` are Commonlib-owned types exported by the existing CouchDB replicator module. The legacy `_ensureConnection()` helper continues to return a raw PouchDB handle for source compatibility; new Commonlib code must retain and close the complete owned connection instead.

The one-shot CouchDB connectivity preflight is the first bounded consumer. It applies an internal 60-second safety fuse to the complete preflight on the web-compatible fetch path, disables fallback into the non-abortable native request adapter, and clears the fuse before transferring the connection to replication. The fuse is a last-resort wall-clock bound on an owner which would otherwise remain pending indefinitely; it is not the expected completion time, a per-request inactivity timeout, a user setting, or the `useTimeouts` changes-feed setting. The explicitly selected native Request API retains its previous unbounded behaviour because its current host adapter cannot honour `AbortSignal`. Extend `RemoteService.unit.spec.ts` and the one-shot ownership table in `LiveSyncReplicator.unit.spec.ts` when changing this boundary. Do not use `Promise.race()` to report a mutating native request as cancelled while it can still complete remotely.

`openSimpleStore()` may create an inert namespace handle during composition, before the backing key-value database has opened. Maintained hosts must complete their sequential settings lifecycle before scans, watchers, or replication invoke the handle. Operations fail on a lifecycle violation rather than waiting for readiness; do not introduce an implicit wait which can hang after failed initialisation or become self-referential from an initialisation handler. Treat database reset as a transient unavailable boundary and reconstruct derived local state after reopening.

The active local database identity, settings-selected reset sequence, and lifecycle event phases are specified in [Local database lifecycle](database-lifecycle.md). Extend that document and the focused service and rebuild tests whenever database selection, reset ownership, event ordering, or failure propagation changes.

### Replication control boundaries

`ReplicationService` remains the host-facing façade for handler registration, legacy entry points, mutable counters, event rate limiting, full transfers, and rebuild maintenance. It delegates ordered readiness evaluation and typed provider dispatch to focused collaborators without moving the handler objects, changing their priority semantics, or taking active Replicator ownership from `ReplicatorService`.

`evaluateReadiness` is a domain-neutral, ordered evaluator. Its input states the diagnostic purpose and supplies named conditions; applicable conditions run sequentially, the first rejection short-circuits later work, condition-specific rejection reporting completes before return, and callback exceptions propagate unchanged. `createReplicationReadinessEvaluator` supplies the Replication-specific condition list, including the conditional central-remote preparation gate. Add a new readiness requirement as a named condition with focused ordering and short-circuit tests rather than extending one compound boolean expression.

`TypedReplicationCoordinator` keeps user-initiated, unattended, continuous, and stop roles as explicit control flows. Their interaction authority, readiness position, activity accounting, and failure handling differ, so these roles must not be collapsed into a flag-driven capability table. Share only mechanics whose lifecycle meaning is identical, such as atomic context acquisition and finite activity accounting, and retain a focused sequencing test for each role.

Starting with [Commonlib 0.7.0](../updates.md#070), a host may supply
`ContinuousReplicationRequest.onStartSettled` to observe the result of one
continuous start. The ordinary `startContinuous()` result
still reports admission. CouchDB settles the observer when it hands off a
live PouchDB handle, when preparation or the initial finite pull fails, or
when the start is cancelled. Requests that join the same CouchDB start
observe the same handoff or failure. A later transport interruption belongs
to the live handle's reconnect behaviour.

An attributed failure carries the host's online state and the timestamp
observed at the failing gate or request. The `networkFailure` field is
present for an offline readiness refusal or a confirmed transport failure
which prevents handoff after any internal fallback. Preparation handlers return
`true` to continue, `false` to refuse, or the network failure observed by
the rejecting operation. Legacy callers of the preparation hooks still receive
a boolean. The readiness evaluator carries the first rejection to the start
request. Hosts own the decision and lifecycle for requesting another start.

An explicit call to `stopActiveTransfer()` emits
`EVENT_REPLICATION_ABORT_REQUESTED` on the service context when the request
arrives, including when the provider has no active transfer. A host can then
withdraw a pending automatic start before the current transfer finishes
stopping.

### P2P composition ownership

`useP2PReplicatorFeature` composes one stable P2P service owner, one room-session owner, and their lifecycle bindings. The service exposes focused views, including owner-arbitrated connection-probe admission, over that same state. When `ReplicatorService` requests a P2P Replicator, the provider returns a fresh non-owning adapter. Replacing or disposing that active adapter does not cancel service-owned work or retire the room; the explicit stop capability and transport lifecycle view own those distinct operations. Database reset and explicit close reach the stable service through their pre-destruction lifecycle hooks, so non-ownership by the active adapter cannot leave a room using an unavailable local database.

Every composed provider projects its effective connection settings to an opaque configuration identity. A changed identity replaces the active Replicator; there is no same-instance rebind branch. The projection follows provider-owned resource binding rather than the stored Setup URI grammar, and it remains private because it can contain credentials. `ReplicatorService` serialises those transitions, clears the old context before retirement, rechecks the candidate identity after asynchronous initialisation, and publishes the provider and Replicator together. Typed consumers use `acquireActiveReplicatorContext()` when they only need to wait for a queued transition, and `runWithActiveReplicatorContext()` when work must reserve the exact publication against later retirement.

Consumers must request only the focused view which they need. Commands which connect or disconnect consume `transportLifecycle`; P2P Setup consumes `connectionProbe`; peer lists consume `peerDirectory`; RTC inspection consumes `diagnostics`. Ordinary consumers must not receive a raw room, raw host, or concrete Replicator. The result's `replicator` property is a deprecated compatibility façade for panes which have not yet migrated, not the active provider adapter.

The similarly named compositions have narrower roles:

- `useP2PReplicatorCommands` adds host commands against the transport lifecycle view;
- host UI features add views, status presentation, and injected peer-selection callbacks without owning the replicator lifecycle.

The compatibility event bridge delegates lifecycle and status requests to the stable service while remaining panes migrate. Peer arrival and departure are handled inside their originating room session; the global peer events remain observational and are not routed into the current session. Do not add another consumer to the compatibility bridge. Extend the focused feature, command, session-fencing, and event-hub tests whenever this ownership boundary changes.

The physical room, WebRTC peer, and relay-socket boundaries are documented in [P2P transport lifecycle](p2p-transport-lifecycle.md). In particular, normal shutdown leaves the Trystero room without closing raw peer connections directly.

Self-hosted LiveSync remains a principal maintained consumer. Commonlib's normal publication gate is its own type, unit, integration, and packed-boundary checks, as described in [the release runbook](releasing.md). Run targeted downstream or real-runtime checks against the exact packed artefact when a named host-specific risk is not established by those owner tests; consumer adoption and downstream test completion are not general release prerequisites.

Commonlib owner tests exercise the real implementation behind each focused result and lifecycle contract. A consumer-owned unit test may inject the smallest structural capability it uses and provide its own fake or spy when that current test needs isolation. Do not publish Vitest-specific mocks, expose private service constructors, or refactor a production boundary merely to create possible future test infrastructure. Mock and spy helpers are not a prerequisite for the LiveSync 1.0 package-boundary work; add them only with the consumer test which requires them, or after that release work.

Prefer an object or callback injected at the host composition boundary over replacing an ESM module namespace. If a proposed focused API would require global mutation, import-order coupling, hidden construction, or private nominal types to substitute later, stop and review the production design before stabilising it. Use exact-package downstream checks and focused real-runtime E2E for named host-specific risks which the owner tests cannot establish.

Commonlib publishes the typed English messages which it owns and uses them when a host does not provide a translator. A host may inject a translator through `ServiceContext`; the full multilingual catalogue and language-selection state belong to that host and are not part of the Commonlib package.

The [maintained-host examples and evidence](proven-in-use.md) are optional context, not a support entitlement or release or adoption gate. When that page is updated, distinguish current use, historical use, Commonlib-owned results, downstream tests, and real-runtime observations, and keep each claim within the evidence.

### Testing an unpublished Octagonal Wheels dependency

The current integration pins the published Octagonal Wheels 0.1.57 release and
uses the ordinary package gate. The override below is for future unpublished
dependency changes.

Keep the repository dependency declaration and lockfile separate from a local
candidate check. After building and packing Octagonal Wheels, install that
exact tarball for source checks without saving it to either manifest:

```bash
npm ci
npm install --no-save --ignore-scripts /path/to/octagonal-wheels-candidate.tgz
npm run check:types
npm test -- --maxWorkers=1 --fileParallelism=false
npm run test:package -- --octagonal-wheels-tarball /path/to/octagonal-wheels-candidate.tgz
```

The package checker adds the selected tarball and an explicit npm override
only to its disposable consumer fixture. It reports the tarball's SHA-256 and
checks that Commonlib resolves that same installed package. The generated
Commonlib package retains its original dependency declaration. The option
does not publish a package or select a future release version.

The Blob migration's source tests cover legacy construction and Commonlib's
document interpretation. Its packed fixtures compile the old imports and
exercise the generated runtime. A passing candidate check qualifies that
combination of artefacts; before publication, update the declared dependency
to a released version containing the new entry, regenerate the lockfile, and
run the ordinary package gate without the candidate override.

## Integration tests

The integration suite owns Commonlib's direct CouchDB and S3-compatible storage checks. Run it with managed, disposable CouchDB and RustFS containers:

```bash
npm run test:integration:managed
```

This command requires Docker Compose, creates only test credentials and data, and removes the containers and their volumes after the run. It is the same entry point used by package CI. The RustFS server and client images are pinned by digest; the Compose services retain the names `minio` and `minio-init`.

To test services that are already running, use `npm run test:integration`. The runner accepts `hostname`, `username`, and `password` for CouchDB, and `minioEndpoint`, `accessKey`, `secretKey`, and `bucketName` for S3-compatible storage. Without overrides, it uses the endpoints and test credentials from the managed Compose environment. The selected S3-compatible bucket must already exist when services are not managed by the runner.

## Messages and translation

`src/services/base/CommonlibMessages.ts` is the canonical English definition and key type for messages requested by Commonlib. Keep a meaningful English value for every symbolic key. Hosts may translate that typed key set, but translation is optional and omission must remain safe for users.

Application language catalogues and their generation tools belong to the application repository. Do not add a process-global language selection or a complete application catalogue to Commonlib.

## Public API documentation

New reviewed public entry points require TSDoc describing ownership, lifecycle, platform constraints, errors, and disposal. Hand-written guides explain cross-entry composition and operational constraints.

Generated API reference is deferred until the compatibility export surface has been narrowed. Generating documentation for every current `compat/*` path would make migration-only implementation paths look like stable public API.

The proposed generated-reference allow-list is deliberately entry-based:

- include `/context`, `/browser`, `/node`, `/remote-configurations`, and `/settings`;
- exclude the root entry until `createLiveSyncFileClient` replaces `DirectFileManipulator` after the LiveSync 1.0 work;
- leave possible `/setup-uri` and `/database-version` entries for later review rather than creating them to clean up imports before LiveSync 1.0; and
- exclude `/rpc`, every `compat/*` path, and the metadata-only `package.json` export.

Generate reference only for this reviewed current allow-list. Future entries require their own accepted result and lifecycle contracts before joining it.

## Open 1.0 documentation decisions

Resolve these questions before describing the corresponding behaviour as stable:

- classify compatibility paths whose owner or migration destination is still unclear, and remove obsolete paths rather than preserving the source layout; and
- introduce generated API reference only for the reviewed public allow-list, with TSDoc coverage for ownership, lifecycle, errors, platform constraints, and disposal.

The platform and RPC ownership decisions are accepted:

- `/node` and `/browser` are supported platform façades. They deliberately hide platform-specific imports, adapters, and review exceptions behind package-owned boundaries. The selected Node built-in re-exports are part of that boundary; package tests must continue to prove that browser-capable entries do not reach Node-only code.
- `/rpc` is transitional and is not part of the stable Commonlib 1.0 contract. Keep it only while the maintained LiveSync P2P composition requires it. The hosted P2P composition uses the Fancy Kit RPC core through the adapter described above. New consumers should use the supported Commonlib entry points.
- The high-level composition target is a narrow asynchronous `createLiveSyncFileClient` factory, not a general Service Hub factory. It must keep the context, service graph, database implementation, protocol setup, watches, reconnect work, and shutdown order private. It resolves only after readiness and returns a small file façade with `list`, `get`, `put`, `delete`, `watch`, and `close`. Full Obsidian, CLI, and browser applications retain host-specific composition because they own UI, persistence, permissions, storage events, and process policy.
- `DirectFileManipulator` is a migration source for that file client rather than the stable target contract. Do not carry its fire-and-forget constructor initialisation, exposed service graph and database documents, incomplete enumeration, implicit watch retry, or deprecated settings options into the new public API. Define the exact result, conflict, concurrency, watch checkpoint, retry, and error semantics only after the LiveSync 1.0 work rather than making that future client a release gate.

## Compatibility exports

The package build records each compatibility path explicitly. Do not add a wildcard export. A new compatibility path requires a real downstream import, a packed-consumer or downstream test, and a migration plan towards a focused public entry or the owning package.

For the reflection integration introduced in Commonlib 0.6.0, service composition uses
`handlers<T>().firstApplicable()` to select the first non-`undefined` result and
`handlers<T>().allOrThrow()` to run boolean callbacks until one returns `false`.
Both propagate callback exceptions unchanged and retain the existing registration,
priority, and invocation-snapshot semantics. Reflection and snapshot failures can
therefore reach their owner without a service-specific dispatcher. The existing
`firstResult`, `all`, and other handler contracts retain their error handling.

The existing `compat/services/lib` helpers `bindableFunction` and `lazyBindableFunction` return an `UnregisterFunction` from `setHandler()`. It removes only the assignment made by that registration while it remains current; a stale remover, including after an override with the same callback, and repeated removals are no-ops. Existing callers may ignore the return value, but implementations and test doubles of the handler interfaces must return a remover. Keep this contract within the existing compatibility boundary rather than presenting it as a general SDK pattern.

After the reviewed Self-hosted LiveSync revision changes, inspect its current compatibility imports with:

```bash
npm run update:downstream-import-inventory -- --downstream /path/to/obsidian-livesync
```

The command recognises both the former `@lib/*` source aliases and current `@vrtmrz/livesync-commonlib/compat/*` package imports. It ignores focused package entries. Review the resulting paths and recorded downstream commit before accepting them. Regenerate the export map only for a new package version: do not change the contents represented by an immutable published version.

The classification in `docs/migration/compatibility-classification.json` is accepted for LiveSync 1.0 planning. A destination still requires its own result and lifecycle contract before it becomes a stable public entry. Remove obsolete paths rather than documenting accidental layout as API.

Release preparation and staged-publication checks are documented in [the maintainer runbook](releasing.md).

The shared value extraction uses the declared Octagonal Wheels dependency. Its
`utils.runtime-tools.unit.spec.ts` tests preserve the legacy adapter contracts;
`runtime-tools-types.ts` and `runtime-tools-runtime.mjs` check the installed
package's public duration and delimiter helpers; source tests cover the
internal JSON copy adapter. When testing a future unpublished dependency, keep
these checks tied to the same Octagonal Wheels tarball used by the downstream consumer.

The opt-in ordinary deletion recovery contract, runtime budgets, and restart
cleanup ownership are recorded in [Deletion recovery](deletion-recovery.md).
