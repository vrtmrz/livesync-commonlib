---
date: 2026-10-26
commonlib-version: "0.2.1"
self-hosted-livesync-version: "1.0.40"
status: published
---

# Storage events and database-to-storage reflection

This note separates storage-to-database event handling from
database-to-storage reflection. It documents the current guard against a stale
`DELETE` notification logically deleting Metadata while the same file is still
present in storage, and the accepted local completion contract for queued file
operations. The version fields identify the original reviewed source versions.

> Publication note (9th November, 2026): This implementation, including the
> [ordinary-file retry extension](#retrying-ordinary-file-operations), is included
> in published [Commonlib 0.4.1](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.4.1).
> The original review date and version baseline are retained above. Host
> applications adopt this package through their own dependency updates.

## Event-manager terminology

Hosts normally supply an adapter and, where necessary, override protected
`StorageEventManagerBase` hooks. The responsibility modules implement the shared
pipeline; hosts do not need to call every helper directly. Their TSDoc describes
inputs, completion boundaries, state changes, and persistence preconditions for
maintainers who extend or reuse them.

| Term                | Meaning in this implementation                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Facade              | The host-facing class which connects adapters and overridable hooks to the shared functions.                                         |
| Watcher             | The host integration which receives file or editor change notifications.                                                             |
| Admission           | Filtering a received event and registering its operation. Its completion does not await the file handler.                            |
| Operation           | The accepted event intent whose identity survives failed attempts until completion is durably acknowledged.                          |
| Attempt             | One execution of an operation, with its own result and completion promise.                                                           |
| Ownership           | The identity relationships which determine which operation and attempt may acknowledge retained work.                                |
| Batching            | Delaying eligible content events so related updates can be processed together.                                                       |
| Gate                | A promise deciding whether a waiting operation may proceed or has been covered by a successor. Opening it is not handler completion. |
| Coalescing          | Combining pending intents by making an earlier operation depend on the result of a successor which covers it.                        |
| Prerequisite        | A related operation whose captured attempt must succeed before the dependent handler can run.                                        |
| Ordered predecessor | An earlier operation which must settle before an ordered event proceeds, even if the earlier result is a failure.                    |
| Boundary            | The finite selection of operations, admissions, or observed failures relevant to one request.                                        |
| Sentinel            | A queue marker before deletion or rename which waits only for earlier operations.                                                    |
| Dispatch            | Taking buffered events and starting their processing; it does not itself establish durable completion.                               |
| Flush               | Releasing delays and waiting for the captured local completion boundary. It does not establish remote replication.                   |
| Snapshot            | The saved pending event intents. It is not a backup of every intermediate file body.                                                 |
| Reconciliation      | Re-evaluating intent against current storage, database state, and provenance before choosing an effect.                              |
| Retry               | Starting a new eligible attempt while preserving the result already observed by an earlier caller.                                   |
| Effects             | Explicit callbacks for stateful work or I/O, separated from functions which only construct a plan.                                   |
| Type guard          | A runtime predicate which also narrows the value's TypeScript type before it is used.                                                |

## File-event structure and ownership

The pipeline uses several related types. Their declarations are the source of
truth; the following map explains which layer owns each value.

```text
Host FileEvent
  -> admission and selection -> FileEventItem
  -> PendingFileEvent -> FileEventAttempt (one result per attempt)
  -> handler(original event or transient ReconcileFileEvent)

Snapshot: original FileEventItem | FileEventItemSentinel
```

### Host notification: `FileEvent`

[`FileEvent`](../src/interfaces/StorageEventManager.ts) is the input to
`appendQueue()`. It contains `type`, `file`, and optional `oldPath`,
`cachedData`, `skipBatchWait`, and `cancelled` fields. Admission filters the
notification before creating a queue item; completion of `appendQueue()` means
admission has finished, not that its file effect has completed.

The event types are `CREATE`, `CHANGED`, `DELETE`, `RENAME`, and `INTERNAL`.
The ordinary file stub has `path`, `name`, and `stat` (`ctime`, `mtime`, `size`,
and `type`). An internal-file stub instead has `isInternal: true` and
`stat: undefined`; a path does not imply that storage statistics are available.
Neither stub contains the file body. A `UXFileInfo` additionally carries a
`Blob` body when content has actually been read.

### Retained intent: `FileEventItem`

[`FileEventItem` and `FileEventArgs`](../src/common/models/fileaccess.type.ts)
are the queue and snapshot shapes:

| Field                          | Meaning                                                                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                         | The selected operation type, which can differ from the host notification after rename filtering.                                                                       |
| `args.file`                    | The ordinary or internal-file observation. A rename uses the destination observation; a source-only selected rename becomes a deletion with a source-path observation. |
| `args.oldPath?`                | The source path for a retained `RENAME`.                                                                                                                               |
| `args.renameTarget?`           | The destination of a rename converted into source-only `DELETE`, retained for exclusion and preservation checks.                                                       |
| `args.cache?`                  | Optional cached text or `ArrayBuffer`; host `cachedData` is mapped here. It is not an authoritative historical file version.                                           |
| `args.ctx?`                    | Opaque host context passed to `appendQueue()`, forwarded to the handler. Its durable representation depends on the host snapshot adapter.                              |
| `key`                          | A generated event label. Operation ownership and acknowledgement use event/attempt identity, not equality of this string or path.                                      |
| `restoredFromPreviousRuntime?` | `true` on a replayed event; selects current-state revalidation. Restoration adds this marker and `skipBatchWait` to loaded file events.                                |
| `skipBatchWait?`               | Bypass the intentional batch delay; processing and snapshot acknowledgement must still complete.                                                                       |
| `cancelled?`                   | A queue-item cancellation marker. The handler rejects it rather than confirming an unperformed effect. It is not a successful completion result.                       |
| `batched?`                     | An optional field retained in the shared type for compatibility. The current manager owns batching through gates and attempt dependencies.                             |

Admission copies the selected type, file arguments, host context, cache, and
batch-wait policy. It does not copy the host `cancelled` field into the new
item. The declared host and queue shapes therefore must not be treated as
interchangeable objects.

For example, an ordinary rename retains these path relationships:

```ts
{
    type: 'RENAME',
    key: 'generated-event-label',
    args: {
        file: { path: 'new.md', name: 'new.md', stat: currentStat },
        oldPath: 'old.md',
    },
}
```

If only `old.md` is selected, admission emits `DELETE` with
`args.file.path: 'old.md'` and `args.renameTarget: 'new.md'` instead. This
preserves the relationship without treating the excluded destination as an
ordinary synchronisation target.

### In-memory operation and attempts

[`PendingFileEvent` and `FileEventAttempt`](../src/managers/StorageEventManager/operations.ts)
are manager-local state. The operation retains its original `event`, insertion
`sequence`, admission time and failure boundary, path predecessors, related
prerequisites, ordering barrier, and current `attempt`. It survives a failed
attempt. The attempt owns its completion promise, result, start state, captured
dependency attempts, retry cutoff, and any admission failure. A retry replaces
the current attempt, leaving earlier callers attached to their original
result. These maps, promises, and counters are not the persisted event schema.

[`PendingSnapshotEntry`](../src/managers/StorageEventManager/state.ts) links an
event to its operation and provisional completion state. Its exact entry and
attempt identities must still match before acknowledgement. A
`FileEventItemSentinel` contains only `{ type: 'SENTINEL_FLUSH' }`; it has no
file body or operation and orders only preceding work. Snapshots contain the
original events and sentinels, with insertion and attempt state reconstructed
when a new manager restores them.

### Transient reconciliation request

[`ReconcileFileEvent`](../src/common/models/fileaccess.definition.ts) is a
shallow copy of a valid `FileEventItem` branded by a private symbol. Construct
it with `createReconcileEvent()` and inspect it with `isReconcileEvent()`.
Its arguments are shared with the original event. It selects current-state
reconciliation for a running-session retry, while the manager continues to
persist the original event. The symbol is not a persisted format or a new
operation. Restart replay uses `restoredFromPreviousRuntime` separately.

An event records intent. Current storage, database effects, and revision
provenance determine what is still necessary when its handler executes; the
saved stub, cache, and event label cannot establish completion by themselves.

## Processing directions

`StorageEventManager.appendQueue` receives watcher events, applies target and
ignore policies, and queues `CREATE`, `CHANGED`, `DELETE`, or `RENAME` work.
Starting with [Commonlib 0.7.0](../updates.md#070), a host can provide
`isTargetInternalFile` in `StorageEventManagerBaseDependencies` to admit
`INTERNAL` events separately from the ordinary `syncOnlyRegEx` allow-list
and `syncInternalFiles` gate. The host callback determines internal-file
eligibility within the manager's protected-path checks. For example, it can use
`vaultService.isTargetFile(path, { internalFileEvent: true })`. Hosts without the
callback use the ordinary admission path. A rename from a selected path to a
rejected path becomes a `DELETE` with an old-path deleted stub and the destination
in `FileEventArgs.renameTarget`.
A rename from an excluded path to a selected path becomes a `CREATE`.

`renameTarget` is recorded only when one incoming `RENAME` is converted in
this way. It is not inferred by pairing independent `CREATE` and `DELETE`
notifications. A `DELETE` without it cannot establish that a current same-ID
file is the deliberately excluded destination of a rename. The ordinary
current-storage check therefore suppresses that deletion, even when the
current file's path would itself be excluded from synchronisation.

`StorageAccessManager.isFileReading` distinguishes reads from writes under
the existing file lock. The watcher accepts creates, changes and deletions
during reads. It still suppresses notifications during writes. A matching
timestamp and size cannot rule out an external edit during a read.

Before asynchronous filtering, the manager checks earlier admissions on
the affected paths, including both sides of a rename. If either admission
includes a deletion or rename, the later one waits for the earlier one to
finish registering. Unrelated paths can proceed independently.

A recent write at the destination cannot establish that a rename has
already been applied. For a rename within one document, the handler
checks the spelling stored on the revision under the document lock.
If the name already matches, it checks the current content for edits.

`ServiceFileHandlerBase` serialises this work by the canonical document ID
derived from each path. Before a watcher `DELETE` reaches the database deletion core,
the handler rechecks current storage under that lock. Rename-derived deletions
lock both source and destination document IDs. This direction updates database
Metadata; it does not remove the physical file from storage.

An event marked `restoredFromPreviousRuntime` is separately revalidated against
current storage and selection before the full offline scan. An ordinary
restored deletion requires current absence; one retaining `renameTarget` uses
the rename-exclusion checks below as well as current source selection. Older
snapshots without that field keep their conservative absence-only rule.

Database-to-storage work follows the opposite direction. Replicated Metadata
reaches `_anyProcessReplicatedDoc`, which applies target and size checks,
obtains a storage stub, and enters the reflection core under the same lock. Logical deletion, conflicts,
and unsynchronised storage content retain their existing reflection rules.
The watcher guard does not intercept this path or general explicit database
deletion operations.

The public `ServiceFileHandlerBase` import and operation signatures remain the
host integration boundary. Its responsibility functions live in the sibling
`ServiceFileHandlerBase/` implementation directory. Internal event processing
reuses already-held locks, so it does not call the public wrappers which acquire
those locks. The [developer guide](development.md#ordinary-file-handler-implementation)
records the module responsibilities and existing override boundaries.

## Startup scans and pending operations

The full scanner's optional `strictContentCheck: false` path is gated by the host's file-operation state. Any related queued, running, or failed operation blocks the `canSkipUnchangedFile` hint. The host must provide an available query before the scanner can establish that no related work exists; without that query or other required evidence, strict content comparison remains active. The hint is considered only after normal freshness comparison reaches `EVEN`, and requires the raw mtime to exactly match the recorded provenance value; a match within the platform comparison bucket is insufficient. `BASE_IS_NEW` and `TARGET_IS_NEW` retain their timestamp-directed reflection and last-seen bookkeeping. A pair returned as `SKIPPED` by this hint does not acknowledge or remove a saved event. Event work continues to follow the snapshot and handler-completion contract below. This option affects only the full-scan same-stat check; ordinary watcher `CREATE` and `CHANGED` handling, replicated writes, and logical-deletion protection retain their existing rules. See [Full offline scan](offline-scanner.md#startup-content-checking) for the full option and eligibility conditions.

## Pending operations and local completion

Once admitted, a file operation remains pending while buffered, waiting for its
batch boundary, or running in a handler. The manager includes all three states
in its existing event snapshot. It saves snapshots in order, so an older write
cannot replace a newer view of pending work. The manager acknowledges an
ordinary file operation only after its effect is durable locally, current state proves the
effect is already represented or safely covered by a successful successor, or
the handler returns a skip explicitly allowed by policy. A handler
failure or exception leaves the saved operation pending. A failed initial
snapshot prevents the handler from starting; a later snapshot failure is
reported and cannot be treated as completion. Completion of an older operation
cannot remove a newer operation for the same path.

The event snapshot records operation intent, not authoritative current file
content. Admission does not read a file body merely to wait. When a `CREATE` or
`CHANGED` operation becomes eligible, the handler rechecks the current path and
obtains its current content for processing. Restored events are revalidated
against current storage and selection before they can affect the database. The
saved stub and any optional cache are not used as a historical file version.
The current-storage deletion checks and rename-exclusion rules below continue to
apply.

A restored deletion whose file remains absent and whose database entry is
already absent or deleted completes without another revision. If a selected
file has been recreated at that exact path, the handler reconciles its current
bytes through an ordinary save. It leaves folders and aliases alone.
A restored rename whose source deletion is already
represented reconciles the current target through the ordinary non-forced
handler. The same applies to a case-only rename when Metadata already records
the target spelling. Replaying either completed operation preserves later local
edits. When the source has an unseen edit alongside the deletion, the handler
checks that the deletion is a direct child of the revision recorded on this
device. Without that evidence, a live source and an existing target leave the
rename pending. The target alone cannot prove that this move created it.

The manager keeps that source revision record until the rename can no longer
replay. For a snapshot this means saving the snapshot without the rename.
For an ordered buffer it means removing the whole buffer, even if another
entry finishes last. After acknowledgement the handler takes the source
document lock again and clears the record only if the path is still absent
and the record is unchanged. A failed check leaves the record in place.

`commitPendingFileEvents()` requests immediate processing of the finite set of
operations accepted before the call, including work which is buffered,
waiting, or already in a handler. It waits for each actual handler result and
for the ordered snapshot update which records that result; releasing a timer is
not completion. Later events do not extend that captured boundary. A newer
coalesced operation satisfies an earlier one only when its successful result
covers the earlier intent. A failed handler or acknowledgement is reported to
the caller and leaves the saved work pending. This boundary covers
local completion under the selected handler contract only; it does not prove replication or receipt by another
Vault.

A `DELETE` or `RENAME` ordering sentinel waits for its predecessors only. It
must not wait for itself or events which follow it in the dispatch queue. Batch
timers make work eligible to run; they do not perform it. The quiet period
follows the latest eligible content update, while the maximum intentional delay
is measured from the first uncommitted update, starting when the queue call is
accepted and before asynchronous filtering or the touched-file check. Waiting
timers do not occupy a processing slot, and time spent waiting for a slot does
not restart the maximum delay. Once due, the operation acquires a slot and reads
current content for processing.

### Ordered pending buffers

This option is available in Commonlib 0.8.0.

A host can supply `pendingEventStore` on its storage-event manager adapter to
store ordered arrays of new event intents. The store returns buffers in replay
order, including any legacy snapshot as the first buffer. `append()` returns a
distinct key after commit. The manager groups requests for the next buffer and
waits for the append before handling its events. If the append fails, the
manager reports the failure once, discards that unsaved array, and lets later
arrays proceed. Calls already waiting for that array receive the failure.
Previously saved buffers remain available for replay.

The next full Vault scan compares selected paths with the local database. It
can recover the current contents of a renamed file. If the rename was never
saved, the scan evaluates the old and new paths independently. Without
sufficient evidence of an offline deletion, it may restore a live database
entry at the old path.

A saved array remains intact until every entry in it has completed. Each
successful operation releases its in-process dependants as soon as its own
local effect completes. The final successful operation deletes the whole
buffer. If an operation fails, other work can proceed where its dependencies
allow, and the failed buffer remains recoverable. A later application instance
loads that whole array and revalidates ordinary file events against current
storage and database state. Hosts must surface store failures to the manager
and resolve deletion only once the supplied key has been durably removed.

## Retrying ordinary file operations

The following extension is available in Commonlib 0.4.1. A failed ordinary
`CREATE`, `CHANGED`, `DELETE`, or `RENAME` remains pending, while its attempt has
a completed failure result. A later finite `commitPendingFileEvents()` request
can start a new attempt. A subsequent event for the same path or related rename
paths can also re-evaluate failed predecessors before proceeding. These paths
share the event manager's ownership and use the existing current-state
reconciliation rules.

Each request captures a finite set of operations and attempts. It may retry an
existing failure once, shares an attempt already running, and reports failures
from its captured attempts without looping until success. Later edits do not
extend that boundary indefinitely. Independent paths can continue, and a new
file event only recovers its related dependency chain.

An earlier caller retains its failed result. Completion removes only the
operation which owns that result, after its ordered snapshot update succeeds;
it cannot remove a newer event. Reconciliation checks current file content,
database effects, and provenance instead of resending a saved body. An absent
temporary file can make its old content save unnecessary, but following
rename, deletion, and final-path save operations retain their own effects.

Already represented deletions and completed renames retain their replay rules.
Recreated files and later edits remain protected. A target's existence alone
does not prove ownership of a partially completed rename. If the displayed
source branch cannot be established, the handler preserves the source and
requests a conflict check if a conflict exists. The requested deletion may
remain unmet.

The database and provenance writes remain separate. Their known interruption
window may produce additional revisions or a preserved conflict under the
[provenance contract](conflict-resolution.md). An empty pending set is not proof
of preserved content or ancestry.

Start-up continues to restore the existing saved snapshot before watching.
Runtime retries reuse its file-reconciliation rules without replacing the
running manager through `restoreState()`. The saved format, handler return
contracts, and optional-provider retry policy remain unchanged. Hosts can use
their existing flush and lifecycle calls; no retry timer or new callback is
required. See the [reviewed retry decision](https://github.com/vrtmrz/obsidian-livesync/blob/09c17e90dde3b1a2000c8a2e13301245107b915b/docs/adr/2026_11_local_file_operation_retry.md)
for the operation matrix and considered alternatives.

## Optional file handlers

`INTERNAL` events and files marked `isInternal` use their owning feature's
contract. Hosts can register `processOptionalFileEventWithResult` handlers with
`firstHandled`. `HandlerOutcome<TValue = void, TVetoReason = void>` carries a
success value and a veto reason independently; a non-void payload is required
in its branch. Dispatch follows priority and registration order:

| Outcome                | Dispatch and completion                                                         |
| ---------------------- | ------------------------------------------------------------------------------- |
| `not-applicable`       | Try the next provider. If none applies, complete the policy-approved skip.      |
| `completed`            | Stop and complete the event after the provider's actual save or verified no-op. |
| `veto`                 | Stop and retain the event with a reported refusal reason.                       |
| Exception or rejection | Propagate the original error and retain the event.                              |

A completed result stops dispatch immediately; a later provider cannot veto
it. Empty registration returns `not-applicable`. False or zero payloads remain
valid values. Providers must resolve their promise only after the operation
finishes. Snapshot acknowledgement still follows the handler result, and a
snapshot failure keeps the event recoverable.

The optional `whenFlushRequested` promise resolves when a finite completion
boundary includes this event. A provider which debounces saves uses it to
release that event's captured delay. It must wait for the corresponding save,
settle all notifications coalesced into that save, and keep later groups outside
the captured boundary. This signal is runtime state; it does not change the
persisted snapshot format.

Migrate all optional providers in a host together. Once the first typed provider
is registered, the manager uses the typed chain exclusively, even when every
provider returns `not-applicable`. A host without a registered typed provider
retains `processOptionalFileEvent` as a legacy notification contract. Its
boolean does not confirm persistence: a resolved notification completes only
that dispatch, while a rejection which reaches the manager is still retained.
The existing boolean aggregators and ordinary file contract are unchanged.

During start-up replay and settings or unload flushes, providers use actual
database readiness and initialise their required local state before saving.
They must not wait for an application-ready or resume event which occurs only
after that same flush. An unavailable prerequisite returns a veto; the manager
does not introduce an automatic retry loop for a failed operation.

## Event intent and current storage state

| Event intent                             | Current storage observation                                                                                             | Admitted operation                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Watcher `CREATE` or `CHANGED`            | A selected regular file is present                                                                                      | Keep the existing storage-to-database write.                           |
| Watcher `DELETE` without `renameTarget`  | A current file resolves to the same canonical document ID, including at an excluded path, or a folder occupies the path | Suppress the database deletion; no rename destination is known.        |
| Watcher `DELETE` without `renameTarget`  | The host lookup reports no current item, or a file belonging to a distinct document ID                                  | Use the existing deletion operation.                                   |
| Watcher `DELETE` without `renameTarget`  | Lookup fails                                                                                                            | Leave the database unchanged; failure is unknown, not absence.         |
| `RENAME` converted to `DELETE`           | The destination is still selected when case-collision rejection is omitted                                              | Suppress the database deletion.                                        |
| `RENAME` converted to `DELETE`           | The destination is deliberately excluded, and the source is absent                                                      | Apply the old document's deletion.                                     |
| Case-only `RENAME` converted to `DELETE` | Source lookup resolves to the exact deliberately excluded destination, not the original path                            | Apply the old document's deletion despite the shared ID.               |
| Restored `DELETE` without `renameTarget` | A current item occupies the saved path                                                                                  | Protect it and reconcile a selected file at the exact path.            |
| Replicated logical deletion              | Storage contains a file                                                                                                 | Keep the existing database-to-storage conflict and preservation rules. |

## Rename exclusion and preservation

The retained destination distinguishes deliberate exclusion from temporary
rejection by the filename collision check, which counts the host's indexed
paths. The handler queries `isTargetFile` with `skipCaseCollisionCheck` only
for that classification; other target policies, built-in exclusions, and the
current file-size limit still apply. This option does not authorise storing a
duplicate file.

A target lookup which resolves to another spelling or a folder is ambiguous
and preserves the database entry. A file recreated at the exact original path
also prevents deletion. The same-ID exception in the table applies only when
source lookup resolves to the exact excluded destination instead.

Suppression leaves storage and Metadata unchanged and records a notice. It
does not automatically write content, schedule a retry, or converge path
spelling. A later scan or event may reconcile the state, subject to its own
policy. The storage lookup may be a host index rather than an operating-system
existence check: the observation is made under the application lock, not in
an atomic filesystem transaction.

## Saving replication results in a CLI host

The `createReplicationResultQueueStore()` API, introduced in Commonlib 0.8.1, is available from
`@vrtmrz/livesync-commonlib/replication`. It stores each queued or processing item
under its own key. It also stores retained reflection failures and retry
reservations as individual records. Commonlib owns the versioned row format,
ordered reads, the legacy queue migration, and atomic delta submission. The
host owns the database connection, the value codec, and the processor's events
and recovery policy.

### Convert an existing CLI JSON file

When a scoped `keyvalue-db.json` needs importing, run the conversion on its
own for that database and Vault. Preserve the existing tagged JSON encoding,
including `Set`, `Uint8Array`, and `ArrayBuffer`. Use the file whose owner is
known to match the selected scope. Preserve older files of unknown ownership
for inspection.

Commit the imported KV values and the import receipt in one SQLite transaction.
Rename the source JSON after that commit. If a prior invocation committed the
receipt, finish the rename without copying the values again. If the commit
result is uncertain, close the connection, report failure, and check the
receipt on the next conversion attempt. Close the connection and exit when
conversion completes. On the next normal invocation, Commonlib can migrate
the legacy queue key from SQLite to individual rows.

### Connect the CLI-owned SQLite database

In LiveSync's `NodeKeyValueDBService`, open the SQLite database selected for the
current database and Vault. Use the same Fancy-kit 0.2.0 SQLite namespace and
prefix for the existing `replicationResultProcessorSnapshot` key and the new
queue prefix.

The following bridge uses the CLI's existing tagged JSON encoding for both the
imported legacy value and new rows. Each `setValue` writes one row.

```ts
import {
    createReplicationResultQueueStore,
    type ReplicationResultQueueBacking,
} from '@vrtmrz/livesync-commonlib/replication';
import { createSqliteValueStore } from '@vrtmrz/value-store/node-sqlite';
import type { DatabaseSync } from 'node:sqlite';

declare const connection: DatabaseSync;
declare const cliKvScope: { namespace: string; prefix: string };
declare function encodeCliValue(value: unknown): string;
declare function decodeCliValue(value: string): unknown;

const kv = createSqliteValueStore(connection, cliKvScope);
const backing: ReplicationResultQueueBacking = {
    async read(key) {
        const value = await kv.getValue(key);
        return value === null ? undefined : decodeCliValue(value);
    },
    listKeys: (prefix) => kv.listKeys({ prefix }),
    writeBatch: (operations) =>
        kv.writeBatch(
            operations.map((operation) =>
                operation.kind === 'delete'
                    ? { type: 'delete', key: operation.key }
                    : { type: 'setValue', key: operation.key, value: encodeCliValue(operation.value) }
            )
        ),
};
const results = createReplicationResultQueueStore(backing);
```

Use one writer for the scope. Exclude other writers while `load()` or
`discard()` reads and changes that scope, and serialise those operations with
`commit()`. The backing `writeBatch()` must apply the whole batch atomically and
resolve after commit. The borrowed SQLite adapter starts its own transaction.
Call it outside any CLI-managed SQL transaction. Settle the submitted writes
and dispose the value store before closing. Put native connection closure in
a `finally` block that covers both steps. The CLI selects the SQLite durability
settings. See the
[Fancy-kit SQLite contract](https://github.com/vrtmrz/fancy-kit/blob/7bf325dddd6c7000d0ae2990146a538594a67f3b/docs/design/value-store-sqlite.md).

### Connect the result processor

1. Pass a getter for the current scoped store into `ReplicateResultProcessor`
   from `createReplicationFeature` when the CLI opts in. Use `load()` at the
   existing restore point. It commits any legacy rows and removes the old key in
   the same transaction. The store validates the rows' storage format and returns
   their payloads as `unknown`. Interpret them using the processor's existing
   document and recovery validation. Restore recovery records and reservations
   first. Then pass processing items followed by queued items through the current
   recovery filter and replay rules, ahead of arrivals held during restore. If
   loading fails, keep saves blocked until a load or explicit reset succeeds.
2. Give every queue occurrence a stable ID and store its order explicitly. Keep
   the ID when a row moves from `queued` to `processing` and use it to delete the
   row on completion. Preserve separate IDs for multiple occurrences even when
   `_id` and `_rev` match. Reserve `legacy:` for migrated IDs. Track changed
   rows at each mutation and submit them at the processor's existing save points.
   Submit a replacement's deletes and insert in the same batch. Commit a retry
   reservation with its changed allowance before dispatch, and commit retirement
   of that reservation with the corresponding result updates. Retain a reflection
   failure before or in the same batch as removal of its processing row.
3. Record the changes made by replay itself. Carry the loaded ID into each
   surviving occurrence and record its resulting order and phase. Include
   deletions for occurrences dropped by recovery filtering or duplicate
   handling, and for reservations consumed by recovery. Include changes to
   pending records moved to review. For hosts with recovery retries, a saved
   reservation can filter out every runnable item. If replay changed rows,
   request a save even when no work is runnable. Schedule that save after
   restore completes, because the existing save path waits for restore.
4. Capture the pending delta when a serialised write begins. Mark those changes
   saved only after `commit()` succeeds and keep newer or failed changes pending.
   Preserve the current response timing for ordinary arrivals. A Fancy-kit
   error code can cover both a failed statement and an uncertain commit. If a
   write's outcome remains unclear, check the durable state after reopening the
   same scope before acknowledging or resubmitting the delta. Initialise a new
   store with `load()` before accepting writes. During an in-process reconnect,
   use that read to reconcile the durable state with the existing in-memory queue.
5. In the pinned LiveSync CLI, `databaseEvents.onResetDatabase` runs before
   database replacement. The `NodeServiceHub` and `NodeKeyValueDBService`
   handlers can remove the runtime directory and the KV file at that point.
   Use `isReplicationResultQueueKey(key)` from `@vrtmrz/livesync-commonlib/replication`
   to preserve the legacy snapshot and every key in the queue namespace through
   those early handlers, even if the host cannot read a newer row format.
   Pass the logical key within the current database and Vault scope. Preserve
   the CLI's import receipt separately. Keep the SQLite file itself when it
   sits inside the runtime directory. Defer retiring the queue until the success event
   `database.onDatabaseReset`. For a `fetch` or `rebuild` startup reset, resolve
   the current scoped store there and await `discard()` before admitting new
   work. Preserve the CLI's existing physical reset scope by retiring old queues
   for every runtime Vault scope of the selected database. While reconstruction
   is incomplete, let read-only commands inspect the database without migrating
   or replaying the result queue. For a live logical reset, commit the delta
   that retains the ordinary items selected by the processor. Use the database
   scope and generation to drop stale mutations. A late completion may delete
   only its own retained row. Keep occurrence IDs unique across reset while old
   callbacks can finish.

Validate the CLI wiring by restarting after the first replay delta commits,
interrupting a write, and failing database replacement after the early reset
event. For legacy JSON conversion, interrupt the process after commit and
before renaming the JSON, then verify that the next attempt reuses the receipt.
Check that a later successful reset lets a new occurrence with the same document
and revision survive the old occurrence's completion. Compare system write
bytes on the same Vault and workload to measure SQLite and WAL overhead. The
Commonlib contract tests measure row operations and the bytes passed through the
test adapter's encoder.

## Verification and scope

Focused unit tests cover a current canonical file, absence, lookup failure,
distinct document IDs, an excluded same-ID file without inferred rename
intent, retained rename destinations, transient collision rejection,
deliberate exclusion, and source recreation. Live and restored deletions are
exercised separately. A database-to-storage test also verifies that an
incoming logical deletion can still remove unchanged storage content.

These tests do not establish the native watcher event sequence reported in
Issue 1168. Real-runtime verification belongs to the host and must distinguish
observed events from inferred causes. The watcher guard does not promise
path-case convergence or full folder-rename support. Focused manager tests cover
finite completion boundaries, ordered snapshots, retained failures, replay, and
batch timing. This work adds no second journal, unbounded retry loop, or
database-schema change.

The maintained host's real-runtime comparison is recorded in
[Proven in maintained hosts](proven-in-use.md#obsidian-plug-in), separately
from these unit-test guarantees.

## Related documents

- [Full offline scan](offline-scanner.md), especially [Stored event interpretation](offline-scanner.md#stored-event-interpretation).
- [Conflict resolution and file provenance](conflict-resolution.md).
- [Commonlib development](development.md).
