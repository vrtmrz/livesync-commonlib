---
date: 2026-09-16
commonlib-version: "0.1.25-dev.turn-credentials.6"
self-hosted-livesync-version: "1.0.28"
status: published
published-in: "0.4.0"
publication-date: 2026-11-07
---

# P2P service and transport lifecycle

This design document records the implemented Commonlib Trystero P2P service. It defines the current resource owners, demand and automation lifecycles, replacement fences, and shutdown semantics. It is not a migration plan or a general Trystero API reference.

The per-peer transfer statistics and latest diagnostic observations described
here are available in [Commonlib 0.4.0](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.4.0).
The [release notes](../updates.md#040) describe the transport compatibility change.
Hosts choose when to adopt the package and expose these capabilities.

## Ownership layers

The P2P composition deliberately separates stable host policy from one replaceable room membership:

- `useP2PReplicatorFeature` creates one P2P service composition for the host lifetime and registers non-owning active-provider adapters over it;
- the service composition holds focused stable contract views and one host lifecycle view over a private context;
- the private context owns explicit-connect and explicit-disconnect intent, the disconnect veto, host lifecycle closure, application lifecycle generation, delayed AutoStart work, and the resource references shared by those views;
- `P2PRoomSessionOwner` owns persistent and finite room demands, serialised room construction and retirement, effective-binding comparison, publication of the current session, and the stable `P2PAutomationCoordinator`;
- `P2PAutomationCoordinator` owns baseline-transfer de-duplication across room replacement, including in-flight work until settlement and completed peer baselines for the current automation generation and logical database identity;
- each `P2PRoomSession` owns one Trystero room binding, its LiveSync RPC surface, advertisements, client proxies, diagnostics, its session-lifetime controller, and the finite replication operations admitted through that room; and
- Trystero owns the underlying shared WebRTC peers and Nostr relay clients.

The implemented ownership topology is:

```text
host composition
└── useP2PReplicatorFeature()
    └── P2P service composition                    stable projection identity
        ├── host lifecycle view                    host-only application lifecycle operations
        ├── focused views                          stable, non-owning capability projections
        ├── compatibility Replicator               deprecated, non-owning façade
        └── private P2P service context            stable policy and shared references
            └── P2PRoomSessionOwner                stable session owner and lifecycle queue
                ├── P2PAutomationCoordinator       stable across room replacement
                └── current P2PRoomSession         replaceable room-membership owner
                    ├── P2PHost and TrysteroReplicator
                    │                               session-bound RPC and transfer state
                    └── Trystero room              membership and action namespace
                        └── Trystero runtime       shared relay clients and physical peers
```

Only `P2PRoomSessionOwner` constructs, publishes, replaces, and retires the current `P2PRoomSession`. Module-level service operations change its demand set through the private context. Views, active-provider adapters, the host lifecycle projection, and the compatibility Replicator do not acquire session ownership.

| Owner                       | State which survives room replacement                                                            | State retired with one room session                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| P2P service composition     | stable lifecycle and contract-view identity                                                      | none                                                                                                                               |
| private P2P service context | explicit-disconnect veto, host lifecycle closure, and lifecycle generation                       | delayed AutoStart callback is cancelled or invalidated before lifecycle retirement                                                 |
| `P2PRoomSessionOwner`       | persistent and finite room-demand bookkeeping, lifecycle queue, and automation coordinator       | published session and its effective binding                                                                                        |
| `P2PAutomationCoordinator`  | completed baseline peer names for the current generation and in-flight promises until settlement | none merely because a room session retires; a lifecycle or identity change clears completed records and prevents stale publication |
| `P2PRoomSession`            | none                                                                                             | room, host, Replicator, advertisements, clients, callbacks, feeds, and admitted finite-operation controllers                       |
| Trystero                    | implementation-owned relay clients and potentially shared physical peers                         | the departed LiveSync room's membership, action namespace, and callbacks are detached through the Trystero room API                |

Ordinary consumers use the focused views returned by the service feature. They do not receive the room session, raw host, raw peer connection, or concrete Replicator. `ReplicatorService` receives a fresh non-owning active adapter when it selects P2P as the main remote. Disposing or replacing that adapter neither leaves the service-owned room nor cancels work owned by another service consumer. The explicit stop capability cancels current finite transfers without retiring the room.

The stable view objects close over the same private context, but do not expose that context or one another. They are capability boundaries for consumers, not separately allocated owners. A consumer receives only the views it needs.

| View                          | Implemented responsibility                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `P2PTransportLifecycle`       | observe the current connection and accept explicit connect or disconnect intent                                                |
| `P2PConnectionProbeAdmission` | arbitrate a complete Setup signalling check against the current relay binding                                                  |
| `P2PPeerDirectory`            | supply a current peer advertisement snapshot                                                                                   |
| `P2PPeerAdmission`            | apply or revoke temporary and persisted acceptance decisions                                                                   |
| `P2PTargetedTransfer`         | pull, request push, synchronise one peer, or execute the persisted configured-target set without peer-selection dialogue       |
| `P2PChangeRelay`              | watch or unwatch a peer and enable or disable local-change broadcast                                                           |
| `P2PConfigurationExchange`    | retrieve configuration from one explicitly selected peer                                                                       |
| `P2PDiagnostics`              | observe diagnostic events and replication progress, request status, and project RTC metrics without exposing transport handles |

The optional host UI factory is an explicit compatibility boundary. Commonlib supplies both the deprecated compatibility Replicator and the stable views. Maintained modal transport and status controls use the views; legacy interactive execution and rebuild-specific setup markers may still use the compatibility Replicator. Receiving that façade does not transfer ownership of the room. `UseP2PReplicatorResult.replicator` remains deprecated for the same bounded migration work.

## Per-peer replication progress

`P2PDiagnostics.getReplicationProgress?()` supplies a read-only snapshot sorted by
peer ID. `onReplicationProgress?(listener)` observes subsequent snapshots and
returns a subscription disposer. Hosts should check that these optional methods
exist when composing an older implementation. The service owns a `P2PLogCollector`
for these views, and releases its event registrations on platform unload. Peer
departure removes that peer, and room disconnect or replacement clears the snapshot.
Repeated advertisements update the peer name and retain its structured progress;
the legacy map and text keep their existing advertisement reset behaviour.

Each direction retains the established `current` and `max` numeric source sequence
values and `isActive` flag. `P2PLogCollector.p2pReplicationResult` and
`p2pReplicationLine` keep those sequence units and the existing text format.
Sequence subtraction does not measure transferred documents.

A direction may additionally supply `statistics: { documents, checkedChanges }`:

- `documents` counts successfully transferred database document revisions, including
  Metadata and Chunks. It excludes already-held revisions and refresh reads. Two
  missing conflict revisions of one document count as two transfers.
- `checkedChanges` counts changes-feed entries processed for revision comparison,
  including entries which require no transfer and repeated entries checked again.

Both counters start at zero for each finite pull attempt, accumulate across its
batches, and retain their final values when the direction becomes inactive. The
sending direction observes the receiver's acknowledgements. An absent
`statistics` field means the peer has not supplied these counts; it differs from
an observed zero. A completed all-known batch updates statistics without invoking
the legacy document-processing callback. That callback still receives the
refreshed documents only when the batch has missing revisions.

The shim's optional `onStatistics` observer also reports accepted writes when a
later write, refresh, or checkpoint step fails. These counts do not establish a
committed checkpoint or a completed replication attempt. The observer's sequence
retains the latest successfully processed batch boundary when a later batch fails
or is cancelled before writing; the document callback keeps its original batch
sequence values. Observer failures do not change document processing or checkpoint
safety.

Progress uses the existing `onProgressAcknowledged` RPC. An optional third argument
carries a transient attempt number, allocated monotonically across room sessions
within the receiver's module lifetime. Trystero's default peer ID is also generated
for that module lifetime. The sending observer ignores older attempts, reordered
batch counts, and updates received after the same attempt's terminal marker. The
terminal acknowledgement keeps the legacy absent progress argument and adds the
final progress in its optional metadata, so a terminal marker which overtakes a
batch still supplies final sequences and counts. Older peers can ignore the extra
argument and continue using sequence progress. No handshake, retry, heartbeat, or
persistent replication state is added.

## Best-effort change notifications

This notification path is available in [Commonlib 0.5.0](../updates.md#050).
The original review used Commonlib 0.4.3 and Self-hosted LiveSync 1.0.49.

P2P change notifications ask a following peer to fetch database changes; they do
not carry Vault data or confirm that a transfer has succeeded. The sender uses
`RpcSession.notify()` through the peer client, so it waits only for transport
sending and does not register a pending RPC invocation or a response timeout.
A notification rejected before admission therefore cannot block later change
notifications, and a long-running pull does not delay the sender's next notification.

The `change-notification-sent` observation records transport sending, not peer
admission, completed replication, or Vault reflection. Pull outcomes remain
separate observations. A missed final notification is not retried automatically;
a later notification or explicit synchronisation can initiate a fresh comparison.

The optional request field `expectsResponse: false` suppresses both successful
and failed RPC responses on updated receivers. An older receiver may still reply;
the sender ignores that response because it has no pending invocation. Existing
request admission, handler execution, cancellation, and room ownership remain in
force. This change does not make not-ready or busy replication succeed.

## Latest diagnostic observations

The optional `P2PDiagnostics.getDiagnosticSnapshot()` and
`onDiagnosticEvent(listener)` methods expose the latest `relay`, `peer`, and
`sync` observations. A missing category is unobserved, rather than a successful
result or a measured zero. Each immutable event contains a source timestamp in
milliseconds since the Unix epoch, a fixed code, an optional fixed reason, and an
optional peer ID. Events do not include device names, settings, room IDs, keys,
SDP, IP addresses, or arbitrary error text.

The stable service owns only one latest event per category. Peer departure and
room closure retain the latest peer and sync evidence after the peer row has
disappeared. Room replacement fences the previous session's reporting port before
retirement, so a late authentication result, notification, or transport callback
cannot overwrite the current session's evidence. Platform unload detaches the
store and its subscribers. Older diagnostics implementations may omit both methods.

Accepted observations are also published once through the context-owned
`EVENT_P2P_DIAGNOSTIC` channel exported from `/p2p`. Hosts can format that same
stream for their summary and diagnostic log. Identical events with the same source
timestamp are coalesced; repeated advertisements of an already-known peer and
unchanged watch decisions do not produce another diagnostic transition. No
server-snapshot, document, or batch progress subscription is used for this stream.
Diagnostic subscribers and source reporting callbacks cannot change authentication,
replication outcomes, or room lifecycle control flow. Hosts using the general
EventHub channel should contain exceptions in their own listener, as with their
other EventHub listeners.

Owned observations include room opening, opening completion or failure, closure,
join-error callbacks, validated first peer advertisements, peer departure,
authentication acceptance or refusal, classified RPC failures, finite pull
outcomes, and watch or change-notification boundaries. Authentication refusal,
RPC timeout, cancellation, and other RPC errors have distinct fixed codes while
retaining the existing boolean and replication result contracts. Only an explicit
`false` authentication response indicates refusal. Missing or non-boolean responses
use `auth-error` with `authentication-unobserved`, while keeping the existing return
value and admission policy. An unavailable
remote broadcast status remains unobserved rather than being reported as an
explicit false result. Broadcast enablement is observed only after feed creation,
and an unexpected feed error supplies a fixed failure reason when broadcasting
stops. No diagnostic operation retries, reconnects, or alters a checkpoint.

A room-opened observation means that the owned Trystero room is active. It does
not establish that a Nostr relay accepted its advertisement. In
`@trystero-p2p/nostr` 0.27.0, `room.onError` reports `relay-failed` only when
every configured relay fails its initial connection or subscription; Commonlib
maps that callback to the `room-join-error` diagnostic above. Individual relay
`NOTICE`, rejected `OK`, and `CLOSED` messages are still written internally to
the console without an owned callback. The public socket getter is shared
across rooms and replaces sockets during reconnection. This diagnostic stream
therefore uses `relay-details-unobserved` for per-relay detail and does not
intercept console output or WebSocket globals, attach to shared sockets, or
poll. Relay rejection text remains unavailable through this API.

The existing detailed RTC failure subscription is also process-wide and supplies
no peer or room attribution. Its typed failure reasons remain in the existing
Diag logging path. They are not presented as a failure of an arbitrary owned room
or peer in the new stream.

## Room demands and automation generations

`P2PRoomSessionOwner` opens a room while at least one room demand exists. Persistent demands are currently `explicit`, `automatic`, and `rebuild-continuation`. A finite target operation receives an unexported symbol demand for its own lifetime. Removing one demand cannot close a room retained by another persistent or finite demand.

Acquiring a finite room demand opens or reuses a session and then supplies that session to the operation. `P2PRoomSession.runFiniteOperation()` has a different responsibility: it admits one abortable transfer into an already owned session. It does not acquire or release a room demand. Configured-target discovery and execution are admitted as one such session operation, so retirement cancels and awaits the outer orchestration as well as any peer transfer which it has started. This separation prevents the settlement of one transfer from closing a room retained by AutoStart or another operation.

The private service state owns the explicit-disconnect veto. A finite demand or AutoStart cannot reopen the room while that veto is set. A later explicit connect clears it. A completed Rebuild may acquire the distinct `rebuild-continuation` demand because that action continues an already authorised workflow; it does not clear the veto for later AutoStart work.

Host lifecycle closure also sets a separate private reversible state before it invalidates delayed automation and closes the room. Settings reconciliation and finite stable-view operations cannot add a room demand while that state is set. Explicit connect, a separately authorised Rebuild continuation, or AutoStart scheduling after host resume clears it; settings reconciliation alone does not. Clearing this lifecycle state does not clear the explicit-disconnect veto: resumed AutoStart still observes the veto, while Rebuild retains its separate authority.

AutoStart is scheduled against the current application lifecycle generation. Suspension, unload, explicit disconnect, and other lifecycle closes invalidate the generation and clear the delayed callback. The host's resumed-lifecycle scheduling establishes the next generation in which AutoStart may clear host lifecycle closure, and the callback then re-reads current settings before it asks the owner to add the `automatic` demand. WebPeer and other maintained hosts dispatch the shared resumed-lifecycle hook rather than scheduling a second raw room open.

The stable `P2PAutomationCoordinator` de-duplicates the initial baseline for one normalised peer name across AutoSync and configured-target synchronisation. A transport-only room replacement does not repeat a completed baseline when the peer namespace and local database identity remain unchanged. Profile selection and policy changes do not replace the room. A new application lifecycle, a changed effective P2P peer namespace, or a different local database object clears completed baselines. The persisted profile identifier is not part of that namespace. In-flight operations are neither cancelled nor cleared by the coordinator: a request for the same normalised peer name may continue to share the existing promise until it settles. Work admitted under an older generation may settle, but cannot publish completion into the current generation. AutoWatch is not another baseline transfer: after an accepted peer advertises that it is broadcasting, it subscribes to later changes.

## Unattended target orchestration

Configured `P2P_SyncOnReplication` targets use `P2PTargetedTransfer.synchroniseConfiguredTargets()`. The generic unattended OneShot provider delegates to the same operation without peer-selection or peer-acceptance dialogues. The operation:

1. acquires a finite room demand;
2. waits for configured peer advertisements for a bounded period;
3. evaluates each advertised peer against persisted and automatic admission policy without prompting;
4. shares an accepted peer's baseline with AutoSync through `P2PAutomationCoordinator`; and
5. returns an explicit completed, partial, blocked, cancelled, or failed provider outcome.

Missing, rejected, and undecided targets remain visible in the target result rather than being reported as a successful headless operation. Denial takes precedence over acceptance. A headless undecided peer is not prompted and is not synchronised.

Peer replication uses the ordinary common readiness gates, but declares central-remote preparation as not applicable. It therefore retains online, version, pending-file, clean-up, and host policy checks without trying to retrieve or initialise a CouchDB Security Seed. CouchDB and Object Storage providers declare central-remote preparation as required.

## Setup connection-probe admission

The current P2P Setup check establishes only whether its signalling transport can be opened. It does not validate peer discovery, room credentials against another device, or a TURN or WebRTC data path. Self-hosted LiveSync injects the service's `P2PConnectionProbeAdmission` view into every maintained opening of that Setup dialogue.

The view delegates one complete decision to `P2PRoomSessionOwner`'s existing lifecycle queue. It receives the requested relay settings and a continuation which owns any short-lived raw Replicator and temporary database:

- a serving room whose active relay set covers every requested relay settles as `observed-active` without entering the continuation;
- a serving room which does not cover the requested relay set settles as `blocked` with `active-p2p-relay-binding-conflict`, again without entering the continuation; and
- an idle owner runs the continuation and does not settle admission until that caller-owned trial has released its resources.

Relay admission shares the transport's split-and-trim projection and compares de-duplicated sets. Ordering, duplicates, and surrounding whitespace therefore do not require another relay for this admission decision. It deliberately does not infer URI canonicalisation which Trystero's relay key does not implement.

The continuation runs while the lifecycle queue owns serialisation. It must not await another lifecycle transition on the same service. A rejected continuation leaves the queue usable for a later request.

This boundary adds no second room owner, process-global relay lease, or reference count. It does not change raw `TrysteroReplicator.dispose()` semantics. Observation and blocking never construct the raw trial, while idle admission keeps construction, probe execution, disposal, and temporary-database destruction inside one awaited continuation.

## Active transfer cancellation

The provider's active-transfer stop capability asks the current `P2PRoomSession` to cancel every finite replication operation which it has admitted. The request returns after cancellation has been delivered; the operations then settle cooperatively. The session keeps the room, peer discovery, and RPC service available for later work. Stopping an active transfer is therefore distinct from disconnecting or replacing the P2P transport.

Each finite operation receives an effective abort signal derived from the session lifetime, its operation controller, and any caller or incoming RPC request signal. Cancellation is cooperative: an atomic database write which has already begun may settle, and its matching checkpoint may be recorded, before the operation reports cancellation. It is not a rollback promise.

Retiring the session first rejects new finite work, then aborts and awaits all admitted operations before releasing the room. Code admitted into the session must observe its effective signal and must not detach unowned work.

Configuration exchange and diagnostic reads are session-scoped requests, but are not finite replication operations. A request admitted before retirement may therefore settle against its originating session. Peer-admission decisions are persisted policy changes and intentionally settle independently of room replacement. None of these operations is included in active-transfer cancellation; peer callback and status fencing remains part of session retirement.

## Normal close

The transport lifecycle view delegates an explicit disconnect to its module-level service operation. That operation sets the private disconnect veto, invalidates delayed automation, and asks `P2PRoomSessionOwner.close()` to clear every current demand and serialise retirement with any in-flight open operation. Retirement stops LiveSync-owned work, closes the RPC room, calls `room.leave()`, clears instance references, pauses relay reconnection, and closes the current Nostr relay WebSockets.

Normal close deliberately does not call `close()` on the peer connections returned in the `connection` field by `room.getPeers()`. Trystero 0.25 may share a physical peer across rooms. Leaving a room detaches its callbacks and action namespace, while Trystero may retain the idle physical peer for approximately 123 seconds for reuse. The retained peer cannot carry traffic for the departed room.

A host which constructs a raw `TrysteroReplicator` inside an admitted idle trial must call `dispose()` when it discards that object. `close()` releases the current transport while preserving host-lifetime subscriptions for a possible later open; `dispose()` performs that close and then releases those subscriptions permanently.

Likewise, an incoming peer-leave notification removes LiveSync advertisement and client state without directly closing the underlying peer. Trystero decides whether that peer is shared, stale, or ready for destruction.

The host command named 'Disconnect from the Signalling Server' means:

- the LiveSync P2P and RPC service stops immediately;
- room membership and room-scoped actions are removed;
- relay WebSockets close and automatic reconnection is paused; and
- an idle WebRTC object may remain under Trystero ownership until its reuse interval ends.

It is therefore a logical LiveSync disconnection and a physical signalling-server disconnection, not a synchronous destruction promise for every browser-owned WebRTC object.

## Reconnection and replacement

An explicit connect resumes Trystero relay reconnection before joining the configured room. Active-provider adapter acquisition is independent of that room lifecycle and cannot replace or close the service context.

The room-session owner compares an explicit effective-transport identity, device identity, and the local database object on every open. The transport identity contains the effective App ID, room ID, passphrase, normalised signalling relay and TURN configuration, effective connection path, RPC message-size bound, and diagnostic RTC mode. Persisted profile identifiers, P2P enablement, and automation or admission policy are not transport identity. An equivalent representation, such as surrounding whitespace in a relay list, therefore keeps the serving room. A changed binding serialises retirement of the complete session before opening and publishing its replacement.

Each room session captures one immutable settings snapshot for room join options, RPC framing, device identity, and the database object. A separate `currentSettings()` host port supplies policy evaluated on the open room. AutoSync and AutoWatch read it when a peer advertises, configured-target synchronisation reads it when the operation starts, and admission and headless policy are read when a peer is evaluated. A settings save does not replay an existing advertisement or infer whether an existing watch was manual or automatic. AutoBroadcast is reconciled explicitly on the current Replicator, without replacing the room. Configuration exchange continues to use the immutable session snapshot.

After a candidate room opens, the owner rechecks current enablement, demand, database identity, device identity, and effective transport identity before publication. This prevents changed credentials, transport, or database state from being applied partly to the former room or exposed through a stale candidate. No fixed close-to-open delay is required: lifecycle operations are serialised, and peer readiness is observed through discovery.

The stable service also participates directly in the local database lifecycle. Reset preparation and explicit database close await room retirement before the database managers are torn down and the physical PouchDB handle is destroyed or closed. The later database-initialisation hook remains a defensive retirement boundary before a replacement session is opened. The non-owning active adapter does not provide this fencing.

Saving settings reconciles the demand owned by AutoStart and applies AutoBroadcast to the current room, but cannot clear host lifecycle closure. Disabling AutoStart removes the `automatic` demand but leaves a room retained by explicit connect, a Rebuild continuation, or finite work. Disabling P2P clears every demand and retires the room through the lifecycle queue, including an in-flight open. An explicit disconnect establishes a service-lifetime veto which a later automatic-start event cannot clear; a later explicit connect clears it.

A successful rebuild notification is a separately authorised continuation of the owning rebuild workflow, rather than an automatic-start request. It may therefore reopen the room independently of that automatic-start veto after the replacement database is ready.

Peer arrival and departure callbacks are bound directly to the `P2PRoomSession` which created the host. The global peer events remain available for status, logs, and legacy observation, but maintained service composition does not route them back into whichever session happens to be current. Retiring a session detaches its peer callbacks before closing the room, so a late advertisement from the former host cannot start work in its replacement. Once the host is disposed, delayed callbacks can no longer publish peer or status events which might overwrite the replacement's UI state. Host-lifetime subscriptions are released when that session is disposed, rather than during the temporary transport shutdown used before a room join.

Do not replace a relay socket's `onclose` handler. Trystero 0.25 shares relay clients by URL and uses its own handler to retire and recreate them. Use the exported pause and resume functions around explicit disconnection instead.

## First-device and additional-device setup

P2P has no central remote database. A first-device rebuild initialises the local database, then returns without attempting to lock, reset, or seed a remote database.

An additional-device Fetch uses one explicit peer-selection pass. The selected peer supplies the complete finite replication from the beginning, after which the rebuild service resumes database and Vault reflection. The generic second convergence pass remains appropriate for central remote types, but must not be applied to P2P: an injected Obsidian rebuild UI would otherwise ask the user to select the same peer twice and leave reflection suspended while the second dialogue waits.

## Unsupported forced close

Do not close the raw peer connections returned by `room.getPeers()`. Both closing them before room departure and closing captured values after departure have prevented the same peer from being rediscovered within 60 seconds in the real-transport replacement test.

Commonlib consequently does not expose a forced physical-disconnection command. Such an operation requires a future Trystero API which removes and destroys peers through its shared-peer manager, followed by proof that immediate reconnection remains possible.

## Optional host preparation

The `/p2p` entry exposes the optional `prepareP2PSettings(settings, signal)`
hook through `P2PReplicatorFeatureOptions` and `P2PServiceOptions`. The hook
receives the requested settings snapshot before a new room is created. It may
return `P2P_iceServers` and `P2P_iceServersExpiresAt`; the latter is an absolute
Unix time in milliseconds. Commonlib copies only those two runtime values onto
its own connection snapshot, so changes to room identity or other static
settings in the returned object cannot rewrite the requested binding.

```ts
useP2PReplicatorFeature(core, openReplicationUiFactory, openRebuildUiFactory, {
    prepareP2PSettings: async (settings, signal) => ({
        ...settings,
        ...(await prepareHostIceSettings(settings, signal)),
    }),
});
```

The hook is called for every new room when supplied, including manual profiles;
a manual host branch can return the settings unchanged. A consumer which omits
the hook retains existing manual TURN behaviour. A non-empty
`P2P_managedType` explicitly requests host preparation and fails safely when
the hook is absent or does not return usable TURN settings. Provider choice,
HTTP requests, response validation, timeouts within the provider call, and
credential-safe error detail belong to the host. Commonlib checks only that a
managed result has a TURN route and a finite expiry beyond the 30-second room
establishment margin.

A host can also return a non-empty ICE override without selecting a managed
provider. This supports ordinary STUN-only or TURN settings, and does not
require an expiry. When the host supplies an expiry, Commonlib applies the same
30-second establishment margin. A runtime override used with relay-only routing
must contain a TURN route; Commonlib rejects it rather than silently changing
the route policy. The host remains responsible for validating the individual
ICE server values.

`P2PRoomSessionOwner` retains prepared settings only in the active room's
immutable connection snapshot. Matching requested settings and usable runtime
credentials retain that room. An expiry inside the margin causes the next
reconciliation to retire the room, prepare another snapshot, and open its
replacement. Explicit reconnect always prepares again. Disconnect, settings
changes, and suspension abort or invalidate pending preparation; a late result
cannot publish an obsolete room. Preparation and room opening both have bounded
owner waits.

There is no periodic renewal, per-peer preparation, provider retry engine, or
update of a live `RTCPeerConnection`. Internal Trystero reconnection within an
existing room does not recheck expiry. A host can use the existing
disconnect/connect flow when a long-lived room needs fresh credentials.
Trystero retains ownership of physical peers and its offer pool.

Room retirement may cancel a transfer. The next replication attempt uses the
existing database checkpoint and revision comparison, retaining saved Metadata
and Chunks. This is document-level continuation; a partial network message may
be resent. An unfinished automatic baseline remains eligible under the existing
peer policy, while an interrupted manual operation requires another request.

Managed profiles use the ordinary `sls+p2p://` URI query fields
`managedType`, `managedId`, and `token`. Commonlib preserves the corresponding
`P2P_managedType`, `P2P_managedId`, and `P2P_managedToken` scalar projections
when it parses, serialises, or activates a profile. Provider names and the
meaning of identifiers and tokens remain host-defined.

The token is persisted only inside the selected P2P profile URI, using the
existing whole-profile encryption. General settings saves omit the three
duplicate top-level projections and never synthesise a profile from flat
fields. Explicit profile operations own URI updates. Flat-settings migration
creates and selects `legacy-p2p` once, including when CouchDB remains the main
remote. An encryption failure refuses to replace a managed profile with
plaintext data.

Encrypted Setup sharing and plain QR sharing already include
`remoteConfigurations`, so they carry managed settings through the profile
without new compact fields. Storage, Setup, QR, configuration exchange, and
external-import boundaries omit `P2P_iceServers` and
`P2P_iceServersExpiresAt`. Setup, QR, and configuration exchange also omit the
duplicate top-level provider projections. Runtime credentials therefore do not
become a later connection override. Hosts must redact tokens, issued
credentials, and provider responses from logs and reports.

## Verification

Maintain all five boundaries when this lifecycle changes:

- Commonlib unit tests must prove that normal close leaves the room without directly closing Trystero-owned peers, that database close handlers all settle before physical close, that disabling P2P cancels a pending open, that host lifecycle closure blocks settings reconciliation and finite room demand until a declared resume boundary, that removing one policy demand retains a room held by another demand, that concurrent replacement requests leave one current owner, that a changed effective binding replaces a serving transport while an equivalent representation, profile-only change, or policy-only change retains it, that AutoBroadcast is reconciled on that retained room, that a rebuild-owned continuation can reopen independently of an automatic-start veto, and that retired peer callbacks and host subscriptions cannot reach a replacement;
- connection-probe admission tests must prove compatible active observation, typed blocking before an additional relay is opened, complete idle-trial serialisation and clean-up, representation-insensitive relay coverage, and lifecycle-queue recovery after a rejected trial;
- target-aware automation tests must prove bounded delayed advertisement discovery, non-interactive acceptance outcomes, explicit partial and blocked results, baseline de-duplication across AutoSync and configured targets, cancellation of delayed AutoStart after suspension, and a finite demand beside an AutoStart-held room;
- Commonlib rebuild tests must prove that first-device P2P initialisation does not reset a remote database and that an additional-device P2P Fetch performs one explicit peer-selection pass before resuming reflection;
- the Self-hosted LiveSync Compose P2P lifecycle test must replace a current replicator, rediscover the same real peer, perform bidirectional RPC, and verify transferred content from a separate process;
- the Self-hosted LiveSync real-Obsidian P2P Setup URI workflow must generate the second-device URI on the first device, accept both peer directions visibly, and verify a two-way note round-trip;
- prepared-settings tests must prove managed TURN and expiry requirements, an unmanaged STUN-only override without expiry, relay-only rejection without TURN, immutable requested values, cancellation, expiry replacement, and late-result fencing; and
- the relay-disconnect test must observe the original WebSocket reach `CLOSED`, remain closed while reconnection is paused, and be replaced after reconnection resumes.

The corresponding product decision and rejected alternatives are recorded in Self-hosted LiveSync's P2P room and transport lifecycle ADR.
