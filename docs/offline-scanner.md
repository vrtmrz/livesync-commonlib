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
5. collect and process the selected storage and database entries;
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
complete. The one exception is a second replacement while the answer which a
person gave this scan call about offline deletions waits to be applied: the
scan then collects once more, for the same selection, as described under
[Offline deletion limit](#offline-deletion-limit). The host owns connection
confirmation, reopening, and any recovery notice.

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

The `initialized` marker records that a full-scan invocation has reached its aggregate-result boundary and that later invocations may restore stored storage-event operations. It is not a successful-scan marker: the first invocation records it after an aggregate `false` result, `true`, or an accepted partial result. An interruption due to database availability or an exception before the aggregate result is produced does not reach that write.

Storage-event restoration is a bounded start-up recovery step. Restored events bypass their former batch delay, but `restoreState()` waits for their actual handler outcomes and snapshot ordering before the file collections are compared. Saved events run first because a deletion or rename can carry operation intent which is no longer visible in the current storage listing. An individual restored operation failure remains in the pending snapshot and is logged; it does not prevent the scan from examining current state or independent paths. The following full scan then makes the final reconciliation decision.

This ordering does not mean that storage unconditionally overwrites the replay result. The action matrix remains authoritative: when a replayed operation leaves an ambiguous pair, such as a storage file alongside a deleted database entry, the selected policy may deliberately return `skipped` rather than guess which side is intended. A failed replay does not become a completed operation; a later scan may still reconcile its current pair. This start-up recovery boundary is separate from later watcher work and a host's replication-result queue.

### Stored event interpretation

The storage-event snapshot retains every accepted operation while it is buffered, waiting for a batch boundary, or in a handler. It remains there until the operation has a durable local result, is proved already represented or safely covered by a successful successor, or ends in a skip explicitly allowed by policy. A `false` handler result or exception leaves the saved operation pending. A failed initial snapshot prevents the handler from starting; a later snapshot failure is reported and cannot be treated as completion. Ordered snapshot writes prevent an older asynchronous save from replacing a newer pending view. The snapshot records operation intent, not file content, and cannot recover bytes or events which the host never persisted or delivered; the full scan continues to observe current storage state.

A restored event is an operation intent which must be revalidated against the current exact storage path before it can cause a database side effect. Its saved file stub, timestamps, and optional editor cache describe the earlier observation; they are not authoritative file content after a restart. Whenever an inclusion is still applicable, the handler reads a fresh stub and current content when the operation runs. Whenever an ordinary deletion's expected absence is contradicted by a current storage item, that deletion is suppressed and the full scan evaluates that current item instead.

For this check, an exact path means that the canonical path returned by storage has the saved spelling after ordinary separator normalisation. A file returned only through a case-insensitive lookup does not prove the saved inclusion path. A same-ID rename remains the explicit case-change path described below.

The standard-file revalidation contract is:

| Saved operation                         | Current exact storage state                                         | Operation admitted before the full scan                                              |
| --------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `CREATE` or `CHANGED`                   | The path is still a selected regular file                           | Store the current stub and content; do not use saved content as a historical version |
| `CREATE` or `CHANGED`                   | The path is absent, no longer selected, or no longer a regular file | Do not replay the inclusion                                                          |
| `DELETE` without `renameTarget`          | The selected path remains absent                                    | Apply the saved path's deletion intent                                               |
| `DELETE` without `renameTarget`          | Any current storage item occupies the path                          | Suppress the stale deletion                                                          |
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

`NEWER_WINS` changes a `db-only` action to `delete-db` only when the device-local last-seen map proves that the file existed on an earlier scan and that observed storage mtime is not older than the database mtime under `compareMTime`. This represents a file deleted while the scanner was offline. A database mtime copied from a failed reflection is not such evidence. A full scan also limits how many of these deletions it records without confirmation, as described under [Offline deletion limit](#offline-deletion-limit).

The Cartesian `resolveFilePairAction` unit test is the executable counterpart of this matrix. Change the implementation, table, and test together.

### Offline deletion limit

Storage which is only partly visible, for example just after a backup has been restored, makes every missing file look like an offline local deletion, and a recorded deletion replicates to every device. A full scan therefore counts these candidates before it processes any pair. Planning and pair processing share `isOfflineLocalDeletion`, so a scan records only deletions which its plan counted.

The limit is `max(10, ceil(live pairs * 0.1))`. A live pair holds a storage file or a live metadata entry. A `db-only-deleted` pair is retained history rather than vault content, so it does not raise the limit as deletions accumulate.

Up to the limit, the scan records the deletions without asking, unless a person chose to decide later about one of the candidates, as described below. Above the limit, and in that case, the scan calls `FullScanOptions.confirmOfflineDeletions(paths, limit)` before any pair is processed, and applies the answer to the candidates which the question named:

| Answer      | Action for each candidate | Last-seen record                                                       | Candidates left for later                    |
| ----------- | ------------------------- | ---------------------------------------------------------------------- | -------------------------------------------- |
| `delete`    | `delete-db`               | Cleared when the database deletion succeeds                            | No longer listed                             |
| `restore`   | `update-storage`          | Forgotten, and written to the store, before the first file is restored | No longer listed                             |
| `later`     | `skip`                    | Retained, so the next scan finds the candidate again                   | Listed, with every other remaining candidate |
| No decision | `skip`                    | Retained, so the next scan finds the candidate again                   | Unchanged                                    |

A person's answer is kept for the key-value store which holds the last-seen records. When recovery replaces the database connection, the scan discards its attempt and repeats it, as described under [Database availability](#database-availability), and another scan call can run before the repetition. The person may have answered already, for example on a mobile device which resumed while the dialogue was open. A `NEWER_WINS` attempt for which the answer is in force therefore applies it to its own collection, by the same rule of comparison key and revision, and neither counts its candidates nor asks.

The answer is in force for every scan call which had been requested when the person gave it: the repeated attempts of the call which asked, through both entry points, `synchroniseAllFilesBetweenDBandStorage` and the scan which `useOfflineScanner` registers, and the calls which were waiting behind it, whether they run before the repetition or after the asking call has ended. Such a call is not asked a second time about the same files, and it does not decide by number about them. A scan call which is requested afterwards counts and asks afresh. When a person answers it, that answer replaces the earlier one, also for an earlier call which still has to repeat its attempt. Until an attempt has applied the answer, however, it is in force for any scan call. Applied means that the store also holds what has to outlive that scan: every entry which the answer leaves listed, and for a restoration the map without the records. Each application decides this anew, as described below. An answer which no attempt of its own call could apply, because every attempt was discarded, the request was cancelled, or the second collection failed, and an answer which could not be recorded, are therefore applied by the next `NEWER_WINS` scan on that store, instead of a decision by number.

A scan which cannot ask applies an answer in force as any other scan does, although by itself it would have kept the candidates. It can therefore record more deletions than the limit: the limit holds back deletions which nobody decided about, and a person has decided about these. The repeated attempt of the call which asked logs that it applies the answer. Any other scan reports it in a notice, because no dialogue shows it and the answer can be some time old, unless no file is missing and the answer leaves that scan nothing to do. For the same reason a scan which applies `later` and finds that every file has returned keeps nothing and raises no notice.

An answer which nobody gave is not kept, and the next attempt asks again. The answer is held in memory, for the store to which the question belonged. A reset opens another store and leaves the answer behind, and the answer does not outlast the application.

`runOfflineScan` permits one repetition after a replaced connection. When a replacement before the question and another while the dialogue is open use that up after a person has answered, the scan call which was given the answer repeats its attempt once more, for the same database selection, so that the answer is applied. An answer which an attempt applied to its pairs but could not record waits in the same way. Once an attempt has applied and recorded the answer, a further replacement ends the scan as usual, and so it does for a scan call which was given no answer. Explicit close, reset, or selection change ends the request whether or not an answer waits.

The confirmation resolves to the decision of a person, or to `undefined` when nobody was asked. An `undefined` answer, a question which rejects, and an unrecognised answer are no decision: the scan keeps the candidates as it does for `later`, but it remembers nothing. A scan without the callback cannot ask, and keeps them in the same way. `useOfflineScanner` supplies `createOfflineDeletionConfirmation`, which asks through `API.confirm.askSelectStringDialogue` with `later` as its default action. It offers `later` first and `delete` last: a host such as Obsidian gives the keyboard focus to the first button of a dialogue, whichever button it highlights as the default, and a stray key press must not record the deletions. A dismissed dialogue is the person's `later`. A host whose `Confirm` declares `unattended`, as `HeadlessConfirm` does for the headless CLI or a daemon, answers with the default action instead of asking. The confirmation still asks such a host, so that the question reaches its log, and then resolves to `undefined`. Such a host therefore cannot record more offline deletions than the limit in one scan. It has no option which records them without asking.

A person's `later` is remembered. The scan stores the comparison keys of the candidates which it kept under `offlineDeletionsDeferred`, in the device-local key-value store which also holds the last-seen map. While any listed candidate is still a candidate, every `NEWER_WINS` scan asks about all its candidates, however few they are. Without the list, a scan which found no more candidates than the limit, for example because other devices had since deleted or edited some of the files, or because some files had returned to storage, would record the remaining deletions without asking. When a scan asks only for this reason, `paths` is no longer than `limit`, and `createOfflineDeletionConfirmation` says that an earlier question has not been settled instead of naming the limit. A scan which cannot ask about a listed candidate, because it has no callback or because nobody decides, keeps every candidate and leaves the list unchanged.

No decision is not remembered. After an unattended host, a failed question, or a scan without the callback has kept the candidates, later scans decide by number alone: once a scan finds no more candidates than the limit, and none of them is listed, it records them without asking. The same holds when the application ends while a question is open, or after an answer which no attempt has applied yet: the list is written when an answer is applied, so the next start finds nothing about that question.

A listed entry leaves the list only when the matter is settled: an answer of `delete` or `restore` is applied to it, its file is in storage again, the database records its deletion, or it has no last-seen record any more, whether or not the collection holds its entry. Only a record makes an entry an offline deletion, and a record is written only when a file is in storage or has just been written there, so such an entry is restored and can never be recorded as a deletion. An identity repair which cannot write its removal of a record stops, and undoes the removal in memory as well, so the scan does not take the record which the store still holds for a missing one. An entry which is merely not a candidate at present, for example because it carries a conflict or because the scan does not select its path, stays listed while it keeps its record. It can become a candidate again, possibly at another revision, and nobody has decided about that. The list changes only as follows:

- Any answer of a person lists every entry which the question named and which the answer does not settle. This includes an entry which changed, or stopped being a candidate, while the person was answering, so the scan asks about it again instead of deciding by number.
- A person's `later` adds every candidate of the second collection, including one which the question did not name.
- `delete` and `restore` remove the candidates to which the answer was applied. An entry which the second collection no longer holds stays listed while it keeps its record, and leaves the list once its record is gone, for example after a host which removes the metadata of deleted files has recorded its deletion and forgotten its record. A `restore` whose records could not be written leaves the list unchanged.
- Every `NEWER_WINS` scan which decides removes the entries which are settled. This includes a scan which does not ask because it finds no more candidates than the limit, none of them listed.
- A reset of the key-value store discards it together with the last-seen map.

The scan reads and writes the list through its database admission. A scan which cannot read the list cannot tell whether a person was asked about a candidate, and an answer would rewrite the list without the entries which it could not read. Such a scan therefore decides nothing about offline deletions: it keeps every candidate, asks nothing, writes nothing, and does not apply an answer in force, so an answer which is not recorded yet waits for the next scan. It reports the kept files in a notice. A list which cannot be written leaves the handling of the scan's candidates unchanged, and a later scan decides from whatever the store still holds. After a person's answer, that answer then stays in force while the application runs, so the next scan applies it again and writes the list. This matters for `later`, and for an entry which the question named and a `delete` or `restore` did not reach. A write which fails counts as recorded only when the store already holds every entry which has to stay listed, which is the case when the write would only have removed entries. Each application decides this anew: a repeated attempt can find an entry which the answer no longer reaches, because its revision changed since the earlier attempt, and an answer which had been recorded is then in force again until the list holds that entry. The same holds when that attempt is interrupted while it writes the list. Either failure is logged and does not fail the scan. Nothing is written to a store which was replaced meanwhile. A scan in another mode does not decide about offline deletions, so it neither reads nor changes the list.

The host can take any time to answer, and storage and the database can change meanwhile. Once the confirmation has been called, whatever it answered and even when it failed, the scan therefore discards the pairs which it collected before the question, and collects storage and the database again. The limit and the question belong to the first collection: the second one is neither counted against the limit nor asked about. A scan which did not call the confirmation collects once. If the second collection fails, the scan fails as it does for any collection failure, and no answer is applied. A person's answer then stays in force, and the next scan on that store applies it.

The answer applies only to a candidate of the second collection which the question named at the same revision, matched by comparison key and `_rev`. Everything else follows from the second collection:

- A candidate which changed or appeared meanwhile, for example because a revision from another device arrived, is kept for a later scan, whatever the answer was.
- A pair which is no longer a candidate is processed as an ordinary pair. A file which returned to storage is compared with its entry, so its deletion is not recorded and a forced restoration does not overwrite it. This includes a file which returned beside a `db-only` entry outside the question, which the scan would otherwise have restored over it. An entry whose new revision is newer than its last-seen record is restored.
- Deletion recovery is planned from the second collection, so it also covers a logical deletion which arrived meanwhile.

The scan logs how many files returned and how many candidates it kept for this reason. The question does not protect the time between the second collection and each write. That window is the one which a scan without a question has between its collection and its writes: a file which returns after the second collection can still be overwritten or have its deletion recorded, and a revision which arrives after it can still be deleted, as in a scan which does not ask.

A `restore` answer has to outlive the scan which received it. A restoration can fail, be skipped, or be interrupted, and a later scan which finds no more candidates than the limit would record the remaining deletions without asking. Before it restores any file, the scan therefore forgets the last-seen records of the candidates to which the answer applies and writes the map through its database admission. Without a record, the entry is an ordinary `db-only` pair: this scan, a collection repeated after a connection replacement, a standalone `processFilePair` call, and every later scan select `update-storage` from the action matrix. If the map cannot be written, the records are put back and every candidate is kept for a later scan. The answer then stays in force while the application runs, so the next scan tries the restoration again instead of deciding by number. A scan interruption during that write also puts the records back before it propagates.

A deletion which appears after the decision, while pairs are being processed, is kept for a later scan. So is a candidate of a `restore` answer whose file another operation observes again before the scan reaches it: the scan neither restores over that file nor records a deletion. A standalone `processFilePair` call is not limited, does not ask, and does not read the list of candidates left for later.

The offline deletion limit unit tests are the executable counterpart of this section. Change the implementation, this section, and those tests together.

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
- `deleteFileFromDB` is not called.

Full-scan coverage also verifies that the strict default returns `false`, an ordinary-start-up scan which explicitly continues returns `completed-with-file-failures` while logging the affected path at verbose level, and a later clean scan returns `true`.

The equal-time regression uses real in-memory PouchDB and the file handler with `strictContentCheck` omitted, keeping its same-stat edit assertions on the strict default path. It checks missing and recorded provenance with unchanged files and genuine local edits at both identical raw timestamps and distinct raw timestamps within one comparison bucket. It verifies that edits are preserved during the scan, then advances the database and checks that an incoming revision retains the local branch. It also verifies that a matching saved hash remains useful after its database revision is pruned, while edited bytes with an unhashed pruned base and no matching live leaf are preserved independently. Focused scanner tests verify that a failed ordinary save returns a failed pair. Focused handler tests cover provenance read and write failures, unavailable recorded-base content, an existing conflict, and storage or database changes during verification.

A second two-pass case starts with a `db-only` entry skipped by the size limit. It then removes that limit and verifies that the entry is reflected to storage rather than misclassified as an offline local deletion. Coverage for an existing storage file verifies that a failed `sync-newer` reflection retains the observed storage mtime, and full-scan coverage verifies that the aggregate failure reaches its caller after scanner initialisation completes.

Offline deletion limit coverage verifies the boundary at the limit, that retained logical deletions do not raise it, each answer, every case which keeps the candidates without a decision, the question asked through the scan which `useOfflineScanner` registers, and comparison keys when filename case is not significant. For candidates left for later, it verifies that a scan asks again once their number has fallen to the limit, whether another device deleted one or a file returned, that `delete` and `restore` then apply and end the questions, and that the list is cleared once every file has returned. It verifies that an entry which the question named, but which the answer did not reach, is asked about again, and that the confirmation offers `later` first and `delete` last. It verifies that a listed entry which is not a candidate at present, because it carries a conflict, stays listed through a scan which does not ask and through an answer about the other candidates, that the scan asks about it once it is a candidate again, and that it leaves the list once the database records its deletion. It verifies that the default action of an unattended host, a failed question, an unrecognised answer, and a missing callback are not remembered, and that listed candidates within the limit are kept when a scan cannot ask. It verifies that a scan call which repeats its attempt after a connection replacement applies a person's answer without asking again, only to the entries which the question named, and that it asks again when nobody answered. It verifies the same through the scan which `useOfflineScanner` registers, that a third attempt applies the answer when a replacement before the question and another during it have used up the repetition, that no third attempt follows once the answer has been applied, and that a restoration which a repeated attempt finishes leaves nothing listed. For an answer in force, it verifies that a scan call which was requested before the answer applies each answer instead of asking or deciding by number, whether it runs before the repetition or after the asking call has ended, also through the registered scan, that an entry which only the question named stays listed, that a question which nobody answered leaves the other call free to ask, and that the answer to that call then covers the call which had asked. It verifies that a scan call which is requested after the answer asks afresh, and that the repetition of the earlier call applies that later answer. It verifies that a scan call which cannot ask applies the answer whatever the number of deletions, and that the repeated attempt of the asking call logs without a notice while another scan tells the person. It verifies that the next scan call applies an answer which no attempt of its own call could apply, also after a second collection which failed, that the scan after that asks again, that a scan call which nobody answered ends after its second replaced attempt although an answer waits, and that another key-value store which holds the same records does not receive the answer. It verifies that an answer which could not be recorded, after `later` or after `restore`, is applied again by the next scan instead of a decision by number, that it stays in force until a scan records it, that the same holds for a list which could not take up an entry which a `delete` did not reach, in the attempt which asked and in a repeated attempt after an earlier one had recorded the answer, that an answer which leaves the stored list unchanged counts as recorded, and so does a refused write which would only have removed an entry. It verifies that a third attempt follows for an answer which was applied to the pairs but could not be recorded, also when a repeated attempt is interrupted while it lists an entry which it did not reach, and that a covered scan call which finds no file missing raises no notice, whether the answer was `delete` or `later`, and writes no map when nothing is left to restore. It verifies that an entry which the collection no longer returns leaves the list once its record is gone, after a `delete` which is applied again, after a `restore`, and in a scan which does not ask, that it stays listed while its record stays, after a `delete`, after a `restore`, after `later`, and in a scan which does not ask, and is asked about when it returns at another revision, that it stays listed when forgetting its record could not be written, and that an entry which the question named and which carries a conflict stays listed after a `delete`. It verifies that a reset or an explicit reopen of the database while the host is asking ends the request without a further attempt, and that the answer then waits for the next scan on the same store. It also verifies that the list follows the second collection, that it survives a restoration which could not be recorded and a scan in another mode, that a failure to read or write it does not fail the scan, that a scan which cannot read it neither decides by number nor asks nor applies an answer in force, that a replaced store receives no write, and the wording of the question and of the notice within the limit. For `restore`, it verifies that the store holds the map without the records before the first file is restored, and that a restoration which failed or was interrupted is repeated, not replaced by a deletion, by a later scan with fewer candidates, by a standalone pair, and by the collection repeated after a connection replacement. It verifies that a failed or interrupted write puts the records back. For the collection which follows a question, it verifies that storage and the database are collected twice exactly when the confirmation was called, that a file which returned while the host was asking is neither recorded as deleted nor overwritten, whether or not the question named its entry, that a candidate whose revision changed is neither deleted nor restored unless the new revision is newer than its record, that deletion recovery is planned from the second collection, that a second collection which fails applies no answer. A returned file outside the question, a revision which arrived meanwhile, and the question which is repeated after another device deleted a candidate left for later are also checked against the real file handler and an in-memory database.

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
