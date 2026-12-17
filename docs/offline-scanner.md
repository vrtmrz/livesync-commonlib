---
date: 2026-10-26
commonlib-version: "0.2.1"
self-hosted-livesync-version: "1.0.40"
status: published
---

# Full offline scan

The public entry remains `serviceFeatures/offlineScanner`. Internally,
`src/serviceFeatures/offlineScanner/` separates shared types, path comparison,
Metadata inspection and repair, last-seen persistence, file collection and
reflection, and scan orchestration. The entry module retains lifecycle integration
and re-exports its existing public functions; callers do not need to change imports.

Publication note: this contract, including host recovery integration, is available
in [Commonlib 0.6.0](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.6.0).
The reviewed-version fields above retain their historical baseline. Downstream adoption and runtime evidence are tracked separately in
[maintained-host evidence](proven-in-use.md).

Implementation note: the settings-controlled strict comparison correction for [Self-hosted LiveSync #1329](https://github.com/vrtmrz/obsidian-livesync/issues/1329) is available in Commonlib 0.6.0.

This document defines the developer contract for `synchroniseAllFilesBetweenDBandStorage`. It describes how the scanner classifies each selected path, chooses an action, and records a database-to-storage reflection. Host-specific setup dialogue and recovery choices remain outside this contract.

Before applying the host's target-file policy, the scanner validates each decoded Metadata document against its actual local document ID. Consistent internal, customisation, and plug-in storage namespaces remain owned by their dedicated features. A namespace disagreement, or a normal-file ID which does not match the ID derived from its recorded path, is quarantined.

The malformed Metadata entry never enters pair processing. If consistent, selected Metadata represents the same case-normalised path, that entry and its storage file continue through the established path-based flow. Otherwise, the storage path is also quarantined. The scanner performs no storage write, database deletion, or last-seen update for an unresolved path, and it retains expired logical deletion history whose identity is inconsistent. This does not add a fourth pair result: quarantined entries do not enter pair processing, and the complete-scan result retains its meaning.

`inspectMetadataDocumentIdentities` provides the separate read-only, actual-ID-first report used by a host repair interface. `repairMetadataDocumentIdentity` revalidates one exact source revision, clears its last-seen state, writes and verifies the expected target, and only then tombstones the obsolete ID. It does not provide batch repair. An exact target left by an interrupted attempt permits the same one-entry repair to finish safely.

The tables below cover only paths which remain after identity validation, the host's target-file policy, and Commonlib's built-in exclusions.

## Full-scan lifecycle

`performFullScan` owns the lifecycle around the pair processor:

1. confirm that settings permit the scan;
2. read the scanner's `initialized` marker;
3. when the marker is present, load and complete the stored storage-event operations from the previous runtime;
4. process expired logical deletion history;
5. collect the selected storage and database entries, stop if they exceed the [offline deletion limit](#offline-deletion-limit), and otherwise process them;
6. after the first permitted invocation reaches its aggregate-result boundary, record `initialized = true`; and
7. return the aggregate pair result under the caller's selected handling of file failures.

### Database availability

Both `performFullScan` and `synchroniseAllFilesBetweenDBandStorage` capture
the selected database through `database.readiness`. They wait for readiness
before starting local database work and admitting each file pair. File
operations already admitted may settle. Readiness can pause a scan between an
equal-time metadata check and its fallback. The scanner waits outside the file
handler's document lock.

The scan stays tied to its original database selection. If recovery replaces
the connection for the same selection, the scan discards its old listings and
collects them again once with the original options. Explicit close, reset,
or selection change cancels the old request. An unavailable database or a
second replacement also returns `false`, without marking initialisation
complete. The host owns connection confirmation, reopening, and any recovery
notice.

The scanner reports a typed local database read failure to the database owner
and leaves the affected path eligible for a later scan. This observation alone
does not establish that the connection has failed. If the connection remains
usable, successful reconciliation or a verified unchanged Metadata read for
a newly admitted file lets the scanner report a later failure. Failed files
without successful intervening work share the original check. At the end, the
`syncAll` completion summary reports processed, completed, skipped, and failed
counts. Detailed log entries record affected paths and observed errors.

### Startup content checking

`VaultScanOptions.strictContentCheck` is optional. `initialiseDatabase` accepts `VaultScanOptions` as its optional fifth argument, and `scanVault` accepts it as its optional fourth argument and forwards it. `performFullScan` exposes the same option through `FullScanOptions`. Omitting the option, or setting it to `true`, retains strict content comparison. Only an explicit `false` permits the scanner to pass the `canSkipUnchangedFile` hint to the file handler. Commonlib does not read a host setting or global storage; a host may select this option from a per-installation startup preference.

When a live database entry and a storage file have different spellings of the same filename, the scan preserves an untracked spelling before updating either side. A modification time or equal content alone cannot settle the choice. See [Filename case in ordinary synchronisation](conflict-resolution.md#filename-case-in-ordinary-synchronisation).

The hint is considered only when the normal freshness comparison reaches `EVEN`, replacing the additional body comparison at that point. It never bypasses `BASE_IS_NEW` or `TARGET_IS_NEW`; those branches retain their timestamp-directed reflection and last-seen bookkeeping. Inside `EVEN`, the hint is allowed only for a tracked file whose raw modification time exactly equals the recorded provenance mtime (not merely a value in the same platform comparison bucket), whose byte size matches the recorded value, whose tracked revision is the current live database revision, and which has no live conflicts or related queued, running, or failed file work. If tracking evidence is missing, or the host cannot establish pending-work state, the existing strict byte-comparison path remains. When the hint is accepted, the pair result is `SKIPPED`; it does not compare or claim equal bytes, write provenance, or introduce Commonlib persistent state. Incoming content, conflict handling, and logical-deletion protection retain their existing rules.

A local edit which preserves the tracked modification time and byte size may be missed by a scan using explicit `false`. Existing same-stat edit checks exercise the omitted-option strict path.

The `initialized` marker records that a full-scan invocation has reached its aggregate-result boundary and that later invocations may restore stored storage-event operations. It is not a successful-scan marker: the first invocation records it after an aggregate `false` result, `true`, or an accepted partial result. An interruption due to database availability or an exception before the aggregate result is produced does not reach that write, and neither does an attempt which stopped because of the [offline deletion limit](#offline-deletion-limit), although it returns `false`.

Storage-event restoration is a bounded start-up recovery step. Restored events bypass their former batch delay, but `restoreState()` waits for their actual handler outcomes and snapshot ordering before the file collections are compared. Saved events run first because a deletion or rename can carry operation intent which is no longer visible in the current storage listing. An individual restored operation failure remains in the pending snapshot and is logged; it does not prevent the scan from examining current state or independent paths. The following full scan then makes the final reconciliation decision.

This ordering does not mean that storage unconditionally overwrites the replay result. The action matrix remains authoritative: when a replayed operation leaves an ambiguous pair, such as a storage file alongside a deleted database entry, the selected policy may deliberately return `skipped` rather than guess which side is intended. A failed replay does not become a completed operation; a later scan may still reconcile its current pair. This start-up recovery boundary is separate from later watcher work and a host's replication-result queue.

### Stored event interpretation

The storage-event snapshot retains every accepted operation while it is buffered, waiting for a batch boundary, or in a handler. It remains there until the operation has a durable local result, is proved already represented or safely covered by a successful successor, or ends in a skip explicitly allowed by policy. A `false` handler result or exception leaves the saved operation pending. A failed initial snapshot prevents the handler from starting; a later snapshot failure is reported and cannot be treated as completion. Ordered snapshot writes prevent an older asynchronous save from replacing a newer pending view. The snapshot records operation intent, not file content, and cannot recover bytes or events which the host never persisted or delivered; the full scan continues to observe current storage state.

A restored event is an operation intent which must be revalidated against the current exact storage path before it can cause a database side effect. Its saved file stub, timestamps, and optional editor cache describe the earlier observation; they are not authoritative file content after a restart. Whenever an inclusion is still applicable, the handler reads a fresh stub and current content when the operation runs. A current item at the saved path prevents an ordinary deletion. The built-in handler reconciles a selected file recreated at that exact path, even if no further notification arrives.

For this check, an exact path means that the canonical path returned by storage has the saved spelling after ordinary separator normalisation. A file returned only through a case-insensitive lookup does not prove the saved inclusion path. A same-ID rename remains the explicit case-change path described below.

The standard-file revalidation contract is:

| Saved operation                         | Current exact storage state                                         | Operation admitted before the full scan                                              |
| --------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `CREATE` or `CHANGED`                   | The path is still a selected regular file                           | Store the current stub and content; do not use saved content as a historical version |
| `CREATE` or `CHANGED`                   | The path is absent, no longer selected, or no longer a regular file | Do not replay the inclusion                                                          |
| `DELETE` without `renameTarget`          | The selected path remains absent                                    | Apply the saved path's deletion intent                                               |
| `DELETE` without `renameTarget`          | Any current storage item occupies the path                          | Suppress the deletion and reconcile a selected file at the exact path               |
| `DELETE` retaining `renameTarget`       | Current source selection and rename-exclusion checks permit deletion | Apply the old document's deletion, including a deliberately excluded same-ID destination |
| `RENAME` between distinct document IDs  | The new selected path exists                                        | Admit the inclusion half using the new path's current stub and content               |
| `RENAME` between distinct document IDs  | The old selected path is absent                                     | Admit the deletion half for the old path                                             |
| `RENAME` between distinct document IDs  | Either half is contradicted by current storage                      | Suppress only that half; the other independently validated half may proceed          |
| Case-only or otherwise same-ID `RENAME` | A current selected file resolves to the renamed canonical path      | Update that single document's path and current content without a separate deletion   |
| Case-only or otherwise same-ID `RENAME` | The current identity does not support the saved rename              | Do not replay the rename; let the full scan evaluate the current path                |

An inability to inspect the current path is not proof of absence. Revalidation suppresses a destructive half when storage inspection fails, records the failure, and leaves the operation pending. The full scan can still examine the current state and reports any selected-pair failure under its strict or explicitly partial completion policy. Target-file policy and file-size limits are evaluated from current settings rather than inherited from the saved event.

The rename-exclusion guard retains `renameTarget` when a rename is converted to deletion during target filtering. Unlike an ordinary deletion, this intent can remove a file from synchronisation without removing it from storage. The guard distinguishes deliberate exclusion from transient case-collision rejection, preserves a recreated source, and permits a deliberately excluded same-ID destination without requiring that destination to disappear. Older snapshots without this optional field retain the absence-only rule. See [Storage events and database-to-storage reflection](storage-events-and-reflection.md) for the exact admission conditions and the separate ordinary watcher boundary.

Independent validation of rename halves does not remove target-first execution. When the new path currently exists, its inclusion must finish successfully before the old-path deletion may run. A failed inclusion preserves the old database entry. When the new path is currently absent, there is no inclusion to publish, and a separately validated absence at the old path may be applied as deletion intent.

`INTERNAL` operations remain owned by the host feature which registered the optional-file handler. That owner must read its current internal storage state; the ordinary file-pair scan does not make a recovery guarantee for an internal path. `SENTINEL_FLUSH` carries ordering only and never represents file state.

The full scan is not a transaction. Expired deletion history may be updated before a later pair fails, and the device-local last-seen map is saved asynchronously after pair processing. The aggregate result does not promise rollback of those earlier side effects or durable completion of that deferred map save.

## Pair states

| State             | Storage             | Local database                   |
| ----------------- | ------------------- | -------------------------------- |
| `both`            | File exists         | Live metadata entry exists       |
| `storage-only`    | File exists         | No metadata entry exists         |
| `db-only`         | File does not exist | Live metadata entry exists       |
| `both-db-deleted` | File exists         | Entry records a logical deletion |
| `db-only-deleted` | File does not exist | Entry records a logical deletion |

A metadata entry with live conflicts is skipped before the ordinary action is selected. It must not be applied to storage by a full scan.

## Option predicates

The action matrix uses these predicates:

- `delete-when-remote-missing` is enabled by `ExtraOnRemote.DELETE_LOCAL_MISSING` or `ExtraOnLocal.DELETE_DB_MISSING`;
- `delete-when-remote-deleted` is enabled by `ExtraOnRemote.DELETE_LOCAL_MISSING`, `ExtraOnLocal.DELETE_DB_DELETED`, or `ExtraOnLocal.DELETE_DB_MISSING`; and
- `append-storage-only` is enabled by `ExtraOnLocal.APPEND_STORAGE_ONLY`.

These names explain the table only. The source constants remain the API.

## Action matrix

| Pair state        | `DB_APPLY`                                                         | `NEWER_WINS`                                                                                                  |
| ----------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `both`            | `update-storage`                                                   | `sync-newer`                                                                                                  |
| `storage-only`    | `delete-local` when `delete-when-remote-missing`; otherwise `skip` | `delete-local` when `delete-when-remote-missing`; otherwise `update-db`                                       |
| `db-only`         | `update-storage`                                                   | `update-storage`, subject to the device-local offline-deletion override described below                       |
| `both-db-deleted` | `delete-local` when `delete-when-remote-deleted`; otherwise `skip` | `delete-local` when `delete-when-remote-deleted`; otherwise `update-db` when `append-storage-only`, or `skip` |
| `db-only-deleted` | `skip`                                                             | `skip`                                                                                                        |

`NEWER_WINS` changes a `db-only` action to `delete-db` only when the device-local last-seen map proves that the file existed on an earlier scan and that observed storage mtime is not older than the database mtime under `compareMTime`. This represents a file deleted while the scanner was offline. A database mtime copied from a failed reflection is not such evidence. A full scan stops instead of recording more of these deletions than its limit, as described under [Offline deletion limit](#offline-deletion-limit).

The Cartesian `resolveFilePairAction` unit test is the executable counterpart of this matrix. Change the implementation, table, and test together.

The last-seen timestamp selects a candidate for deletion. The file handler
then checks that the file is still absent and identifies the revision last
saved or reflected on this device. The scanner clears the last-seen record
only when `deleteFileFromDBIfStorageMissing` returns `deleted`. If the recorded
revision cannot be verified, the handler returns `skipped` and the scan
continues. Read and write failures remain retryable.

### Offline deletion limit

Commonlib 0.11.0 introduces this limit. Hosts decide how to present the affected paths and request confirmation.

Storage which is only partly visible, for example while a backup is still being restored or before a mount is ready, makes every missing file look like an offline local deletion, and a recorded deletion replicates to every device. A full scan therefore counts these deletions once it has collected its pairs, before deletion recovery is planned and before any pair is processed. Stored storage-event operations and expired deletion history, which precede the collection, have been handled by then. Counting and pair processing use `isOfflineLocalDeletion` to select the same candidates. The file handler still checks each candidate before recording a deletion.

The limit is `max(10, ceil(tracked files * 0.1))`. A tracked file is a pair whose Metadata entry is live, with or without a storage file. Only a tracked file can be recorded as deleted, so a storage file without an entry is not counted: otherwise a folder of other files which stands in place of the Vault would raise the limit until every tracked file could be recorded as deleted. A retained logical deletion is history rather than Vault content, so it does not raise the limit as deletions accumulate. The limit never falls below ten, so a Vault of ten tracked files or fewer is not protected by it.

Up to the limit, the scan proceeds as before. Above it, the scan processes no pair and returns `VaultScanResults.FAILED`, whatever `continueOnFileFailure` says. The scan which `useOfflineScanner` registers does not write the `initialized` marker for such an attempt, and `prepareDatabaseForUse` reports the failure without marking the application ready. Through its deferred report, the stopped scan:

- logs each path at `LOG_LEVEL_INFO`;
- logs the notice `offlineScanner.msgOfflineDeletionLimitExceeded`, which gives the number of files and the limit, names the first ten paths, says where all of them are, and says what to check before scanning again; and
- calls `VaultScanOptions.onOfflineDeletionLimitExceeded` with the paths and the limit, so that the host can present them. The scan does not wait for the host, and a callback which throws, or whose promise rejects, does not change the result.

A host can hide information-level lines or keep only the latest of them, and a notice is transient. The notice therefore names the first paths itself, and the registered scan also keeps a short reason among the unresolved errors until a scan gets past the limit. A host which has to show every path uses the callback.

A stopped scan remembers nothing else. The next scan counts again: it stops again while more files than the limit are missing, and it records the deletions as before once their number is within the limit. A host which restarts by itself therefore records the remaining deletions once enough files have returned.

Two options of the scan call let a person proceed. Neither is a setting, and neither is kept for a later scan. The files of a folder which was moved or renamed while the application was not running are offline local deletions too, so a person can need them after ordinary work.

- `VaultScanOptions.confirmedOfflineDeletions` holds the paths which a person has confirmed. Above the limit, the scan records the offline local deletions only when every one of them is among these paths; when another file is missing as well, it stops and reports all of them. The same scan checks the paths and processes the candidates. If a file has returned by the time the handler checks it, the handler skips that deletion. Within the limit, the scan proceeds as it always does, whichever paths are confirmed.
- `VaultScanOptions.ignoreOfflineDeletionLimit` bypasses the limit for one scan. An operator can choose this option with a command-line flag. The scan does not compare the missing paths with those the operator reviewed. The file handler still checks that each file is absent and verifies its recorded revision.

At start-up, a host reaches the scan through `ControlService.prepareDatabaseForStartup`, which gives the host two places for that decision.

- `StartupScanPolicy.ignoreOfflineDeletionLimit` is for a host which was told before it started, for example by a command-line flag of that run. The first start-up scan then ignores the limit.
- `ControlService.reviewOfflineDeletionsAtStartup` is for a host which decides after the scan has stopped. `prepareDatabaseForStartup` calls it with the report, and takes only `true` as a confirmation; the default returns `false`, and a review which throws is logged and taken as `false`. A host which can ask a person overrides it. A host which cannot ask can use it to say how its operator allows the deletions for one run.

After a confirmation, `prepareDatabaseForStartup` scans again and gives that scan the paths of the review as `confirmedOfflineDeletions`. A review can take any length of time, so another file can be missing by then. If the number of missing files still exceeds the limit and a newly missing path is found, the scan stops for another review. Only the paths of the last review are confirmed. Neither decision is kept for a later start-up.

The limit applies to every `NEWER_WINS` scan through `synchroniseFilePairs`, which both `synchroniseAllFilesBetweenDBandStorage` and the registered scan use. Other modes record no offline local deletion and are not limited, and neither is a standalone `processFilePair` call.

The offline deletion limit unit tests are the executable counterpart of this section. Change the implementation, this section, and those tests together. They verify the boundary at the limit, that neither retained logical deletions nor storage files without an entry raise it, and that only entries which the scan would record as deleted are counted. For a scan above the limit, they verify that no pair is processed, that deletion recovery is not planned, that nothing is written to the key-value store, including the `initialized` marker of the registered scan, and that the result is a failure also when the caller tolerates file failures or adds an extra-file policy. They verify that the report waits until readiness is confirmed, lists every path, names the number, the limit, and the first ten paths, also when a path contains a dollar sign, and reaches the host callback, also when that callback throws or rejects later. They verify that the registered scan keeps its reason among the unresolved errors until a scan gets past the limit, and that `prepareDatabaseForUse` leaves the application not ready. They verify that `ignoreOfflineDeletionLimit` records every deletion for that scan only, that the deletions are recorded when every one of them is among the `confirmedOfflineDeletions`, that one other missing file stops the scan, that these paths change nothing within the limit, that a later scan proceeds once enough files have returned, that a repeated collection reports once, that comparison keys are used when filename case is not significant, and that other scan modes and a standalone pair are not limited. The `ControlService` unit tests verify the start-up decisions: that the policy reaches the first scan, that a host which does not confirm stays stopped, that the scan which follows a confirmation is given the paths of that review only, that a file which was not reviewed is reviewed before anything is recorded, and that a review which fails or answers anything but `true` confirms nothing. The last tests of the offline deletion limit file run the same decisions through `prepareDatabaseForUse` and the registered scan.

## Pair processing result

Each selected pair finishes in one of three states:

| Result      | Meaning                                                                               | Complete-scan result |
| ----------- | ------------------------------------------------------------------------------------- | -------------------- |
| `completed` | The selected action completed, or storage and the database were already equal         | Success              |
| `skipped`   | Scanner policy deliberately left the pair unchanged                                   | Success              |
| `failed`    | The selected action could not complete, returned a failure result, or raised an error | Failure              |

Conflict guards, size limits, and the explicit `skip` action produce `skipped`. They allow the scan to finish successfully, but do not establish that database content was reflected to storage. In particular, skipping a `db-only` entry must not copy its database mtime into the device-local last-seen map.

An actual storage file remains valid evidence of its own observed mtime even when another action for that pair is skipped. This is distinct from recording the database mtime after a successful database-to-storage reflection.

## Database-to-storage reflection result

When `update-storage` invokes `dbToStorage`, its result controls every success side effect:

| `dbToStorage` outcome | Pair result | Success event and log | Last-seen entry for the database mtime | Later `NEWER_WINS` scan                           |
| --------------------- | ----------- | --------------------- | -------------------------------------- | ------------------------------------------------- |
| `true`                | `completed` | Emitted               | Recorded                               | May recognise a later absence as a local deletion |
| `false`               | `failed`    | Not emitted           | Not recorded                           | Retries `update-storage` while the file is absent |
| Throws                | `failed`    | Not emitted           | Not recorded                           | Retries after the failed scan can be run again    |

The same result applies when `sync-newer` finds an existing storage file and attempts to reflect a newer database entry. A `false` result must not be converted into `completed`, emit a success event, or replace the observed storage mtime with the database mtime.

By default, the complete scan returns `false` when any pair is `failed`, and returns `true` when every pair is either `completed` or `skipped`. Quarantined entries do not enter this aggregate, so a strict `true` means that no selected pair failed rather than that every discovered entry was resolved or that storage and the database fully converge.

`continueOnFileFailure` is an explicit host completion policy. When it is `true`, the scanner still processes every selected pair, logs each failed path at verbose level, preserves every failed pair and its retry state, and then returns `completed-with-file-failures` from the aggregate boundary. The existing completion log records the total failed count. The option does not turn a failed pair into `completed`, create success events or last-seen evidence, bypass a rejected scan precondition, or accept an exception raised before the aggregate boundary.

`VaultScanResult` therefore has three outcomes: `false` for a rejected or strict failure, `true` for a complete scan without pair failures, and `completed-with-file-failures` when the caller explicitly accepts readiness after one or more pair failures. The non-boolean outcome lets the host present an actionable warning without making Commonlib responsible for user-facing notices.

Self-hosted LiveSync enables this policy only for ordinary Obsidian start-up, where one unavailable path must not prevent unaffected files from synchronising. Fast Setup, Fetch, Rebuild, direct scans, and CLI mirror or daemon paths retain the strict default.

## Files in the same timestamp bucket

For a `both` pair which selects `NEWER_WINS` (`sync-newer`), the normal freshness comparison can reach `EVEN` for equal raw modification times or distinct times within the platform tolerance; those timestamps alone do not establish that the storage file is unchanged. Under the omitted-option strict path, the scanner asks the file handler to record provenance for the current database revision only when current storage and one unambiguous live revision have matching content. The handler checks the storage bytes and database revision under the document lock, then revalidates the storage snapshot, current revision, and absent provenance before writing the record. This check writes neither storage content nor a Metadata revision. With explicit `strictContentCheck: false`, the scanner may request `canSkipUnchangedFile` only in the `EVEN` branch, and only when the raw mtime exactly matches the recorded provenance mtime; a value merely in the same tolerance bucket does not qualify. The `BASE_IS_NEW` and `TARGET_IS_NEW` branches retain their existing timestamp-directed reflection and last-seen bookkeeping. The existing selection, file-size, and conflict policies still apply, and the `DB_APPLY` action remains unchanged.

Strict content comparisons use the ordinary, settings-controlled Chunk retrieval path for the current revision and any recorded base. This includes Chunks omitted from CouchDB pull replication by `readChunksOnline`. `useOnlyLocalChunk` continues to prohibit direct remote requests; existing local content or an already-active finite replication may still satisfy the comparison. If the required content remains unavailable, the pair fails for retry, and its diagnostic identifies the path and shortened revision. Ordinary saves retain their existing local-first comparison policy.

The result of `tryRecordUntrackedFileRevision()` is not an edit predicate. Its `false` can mean that provenance already exists, content differs, history conflicts, required content or provenance is unavailable, or state changed during verification. When it returns `false`, the scanner uses the ordinary, non-forced `storeFileToDB` path with bounded storage revalidation; it does not force the Vault file into the current database winner. The file handler retains a known branch when readable provenance identifies it, applies newer database state when the storage bytes match that recorded older revision, and saves a genuine edit on its recorded branch.

A valid saved content hash can prove that unchanged bytes still represent a recorded revision whose database content has been pruned. A hash cannot reconstruct ancestry for edited bytes. If the recorded base is pruned and the current bytes do not match its saved hash, the handler may preserve readable storage as an independent branch when it matches no current live leaf; it must not attach those bytes to an arbitrary database winner. This unknown-origin case is distinct from an unavailable comparison: if required storage, provenance, database content, or revalidation cannot be read, the operation remains unresolved and the pair fails for retry. Repeated storage changes are bounded and also remain failed rather than being reported as reconciled.

## Result-state verification

Focused two-pass coverage starts with a `DB_APPLY` reflection whose file handler returns `false`, persists the resulting scanner state, and then runs `NEWER_WINS`. It verifies that:

- both scans report failure;
- the failed path is retried through `dbToStorage`;
- no success event or success log is emitted;
- the database mtime does not enter the last-seen map; and
- `deleteFileFromDBIfStorageMissing` is not called.

Full-scan coverage also verifies that the strict default returns `false`, an ordinary-start-up scan which explicitly continues returns `completed-with-file-failures` while logging the affected path at verbose level, and a later clean scan returns `true`.

The equal-time regression uses real in-memory PouchDB and the file handler with `strictContentCheck` omitted, keeping its same-stat edit assertions on the strict default path. It checks missing and recorded provenance with unchanged files and genuine local edits at both identical raw timestamps and distinct raw timestamps within one comparison bucket. It verifies that edits are preserved during the scan, then advances the database and checks that an incoming revision retains the local branch. It also verifies that a matching saved hash remains useful after its database revision is pruned, while edited bytes with an unhashed pruned base and no matching live leaf are preserved independently. Focused scanner tests verify that a failed ordinary save returns a failed pair. Focused handler tests cover provenance read and write failures, unavailable recorded-base content, an existing conflict, and storage or database changes during verification.

A second two-pass case starts with a `db-only` entry skipped by the size limit. It then removes that limit and verifies that the entry is reflected to storage rather than misclassified as an offline local deletion. Coverage for an existing storage file verifies that a failed `sync-newer` reflection retains the observed storage mtime, and full-scan coverage verifies that the aggregate failure reaches its caller after scanner initialisation completes.

Identity coverage verifies early quarantine when no consistent target exists, continued processing when consistent Metadata represents the same logical path, expired-deletion retention, special-namespace routing, actual-ID-first inspection, stale and ambiguous repair rejection, target-first ordering, exact-target retry, source preservation after failure, and last-seen clearing.

Stored-event coverage verifies that current storage content replaces saved observations, a recreated path suppresses a stale deletion, distinct-ID rename halves are admitted independently from current path state, and a same-ID rename never performs a separate deletion. It also verifies that a storage-inspection failure does not become evidence for a destructive operation, that failed work remains pending, and that an individual replay failure does not prevent the full scan from running.

Maintain that interaction boundary when changing file-handler results, last-seen persistence, Fast Setup reflection, or offline deletion detection.


## Opt-in recovery of retained logical deletions

The base action matrix remains the policy for hosts without deletion recovery.
A host whose handler reports `supportsDeletionRecovery()` may recover a
conflict-free, newer `both-db-deleted` pair during ordinary `NEWER_WINS` without
extra policies. This guarded operation does not use `update-storage` or direct
`delete-local`. Existing explicit policies retain their choices.

For `db-only-deleted` pairs, one optional provenance key enumeration identifies
stale bookkeeping. Cleanup-only work precedes new deletions and never reads file
bodies or invokes physical deletion. All affected paths are revalidated by their
handler. See [Deletion recovery](deletion-recovery.md) for completion, error,
concurrency, and cost contracts. This opt-in extension is published in
[Commonlib 0.4.2](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.4.2).


<a id="unreleased-host-recovery-integration"></a>

## Host recovery integration

The following extension was initially reviewed against Commonlib 0.5.0 and
Self-hosted LiveSync 1.0.50. It is published in
[Commonlib 0.6.0](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.6.0).

`VaultScanOptions.onReflectionFailed(target, error)` receives a terminal ordinary DB-to-Vault reflection failure. The target is the selected input document ID and revision; a content error can separately identify the historical revision which could not be read. The scanner awaits the owner callback once. A callback rejection propagates as a persistence failure and is not converted into another content failure. Completed reflection, normal absence, and policy skips do not create failed work.

Strict internal reads propagate `ContentReadError` with directly observed `local-database` or `remote` resources and the original `cause`. An empty resource list conveys no automatic recovery prerequisite. The contract does not classify transient failures from names, messages, status defaults, or cause chains. Local Chunk absence is ordinary while a fallback or finite producer can still supply the content. A terminal error is reported after the existing recheck and retry rules finish; a successful fallback discards intermediate failure evidence.

`ReflectionOperationContext` carries the target, source policy, and optional checkpoint. `reflectDatabaseEntry` and `processSynchroniseResult` return `completed`, `policy`, or `cancelled`; uncontinuable failures reject the operation. Existing Boolean retrieval and `dbToStorage` facades retain their compatibility conversion at the outside boundary. They are not used to recover a lost cause from a second callback channel. `/replication` re-exports the neutral content and reflection contracts for consumers.

A `policy` result means that applicable policy intentionally withheld ordinary
file reflection, for example to preserve an unsynchronised edit as a conflict,
queue conflict resolution, or leave an existing folder untouched. A host may
also decline automatic file application. This is a normal policy decision;
it does not certify completed reflection or schedule an automatic retry.
Protection and conflict scheduling may already have occurred.

The reflection result keeps its `status` shape, with shared immutable
`FILE_REFLECTION_COMPLETED`, `FILE_REFLECTION_POLICY`, and
`FILE_REFLECTION_CANCELLED` values. `isReflectionCompleted` and
`isReflectionCancelled` express the corresponding caller decisions. The scanner
converts reflection outcomes to its own pair result once, before applying
completion events and observed-time bookkeeping.

A host can use `IReplicationService.onFiniteReplicationCompleted` to schedule
retained work after a successful, uncancelled CouchDB finite pull or bidirectional
transfer, including the initial pull before continuous replication. Zero changed
documents still qualify. Push-only operations, continuous events, failed attempts,
and Chunk fetch completion do not emit this signal. Observer errors are diagnostic
and do not change a successfully completed replication into a failed transfer.
The notification runs inside the transfer owner, whose finite delivery activity
may still be held. Handlers must acknowledge admission without awaiting file or
Chunk operations which depend on that activity ending. The service itself stores
no retry records and starts no additional replication.

For one previously selected ordinary content target, `processFilePair` reuses
existing scan policy without listing the Vault again. The host must supply fresh,
identity-validated Metadata, a current storage stub or absence, and ordinary scan
options; existing file-handler locking and revalidation still own writes. A retained retry passes its existing context through `VaultScanOptions.reflectionOperation`, including its pre-write checkpoint. Full
scan deletion-recovery planning remains separate. The optional
`fileHandler.inspectCurrentFileProvenance(path, revision)` checks current bytes against
existing device-local provenance and current Metadata without retrieving Chunks.
A missing or mismatched record is inconclusive; a failed inspection rejects instead of becoming a mismatch. Neither permits an overwrite. Hosts own retention, retry bounds, and user presentation.
