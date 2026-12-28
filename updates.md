# Updates

## 0.13.0

28th December, 2026

### Compatibility

- Hosts and test doubles that implement the service interfaces directly must add `outgoingStatus` and `dispatchState` to `IReplicatorService`, `pendingFiles` to `IFileProcessingService`, and `unresolvedConflictCount`, `reportConflictStatus()`, `scanConflictStatus()`, and `resetConflictStatus()` to `IConflictService`. The standard services already provide these members.
- Include `pendingFiles` when calling `IStorageEventStatusAdapter.updateStatus()`. Adapters that only read the existing fields can continue to do so.

### Improved

- Hosts can now show whether CouchDB or Journal Sync has checked the latest observed local changes for upload. Edits made after the last check remain pending. A rejected push or a failed local changes feed leaves the status unknown. Confirmation does not tell us whether another device has applied the changes.
- Hosts can show how many files have known unresolved conflicts and receive notifications when a conflict appears or clears. Each path counts once, even when several revisions conflict.
- Hosts can show how many distinct file paths await processing. A rename counts both the old and new paths. `totalQueued` still counts operations.

## 0.12.0

23rd December, 2026

### Compatibility

- Commonlib now requires Node.js 22 or later.
- Upgrade all P2P peers together before resuming synchronisation. Trystero 0.27.0 cannot communicate with peers running 0.26.x or earlier.

### Fixed

- A bidirectional one-shot sync can no longer interrupt continuous CouchDB replication between the initial pull and the start of live replication. Commonlib reports `replication-in-progress` as the reason for blocking the one-shot request. [Self-hosted LiveSync #1401](https://github.com/vrtmrz/obsidian-livesync/issues/1401)
- P2P reconnection now waits for the previous room to close. A late callback from that room can no longer remove subscriptions from the new room.
- Journal Sync preserves a literal `\f` at the start of a Chunk, for example in LaTeX `\frac`. New writes use a V1 JSON record for these Chunks when they contain no line breaks. For ambiguous older records, the receiver checks both readings against the Chunk ID and keeps the previous decoding if the result is inconclusive. Updating does not repair existing local Chunks. [Self-hosted LiveSync #1439](https://github.com/vrtmrz/obsidian-livesync/issues/1439)
- After a hash algorithm change, file writes and Journal recovery use the same refreshed Chunk ID calculation. Commonlib clears cached IDs from the previous algorithm.

### Improved

- Hosts whose text readers strip the UTF-8 byte order mark can now preserve it during import and comparison before a write. Override `FileAccessBase.readTextContent()` to return the original bytes in a `text/plain` Blob. The default reader is unchanged. [Self-hosted LiveSync #1056](https://github.com/vrtmrz/obsidian-livesync/issues/1056)
- The [README](https://github.com/vrtmrz/livesync-commonlib/blob/0.12.0/readme.md#npm-audit-and-pouchdb-900) explains how to apply scoped npm overrides for PouchDB 9.0.0. Package verification now audits consumer dependencies and checks representative browser bundles and the embedded Worker for iOS 15 syntax compatibility.

## 0.11.0

17th December, 2026

### Fixed

- Moving a file while Commonlib is reading it no longer causes an outdated copy to reappear at the old path on restart. A local deletion applies only to the revision last reflected in the Vault, preserving concurrent edits in the database. [Self-hosted LiveSync #1424](https://github.com/vrtmrz/obsidian-livesync/issues/1424)
- `removeHidden()` now reports success when storage confirms that the hidden file is gone. [Self-hosted LiveSync #1434](https://github.com/vrtmrz/obsidian-livesync/issues/1434)
- File recovery now uses the recorded storage format. This preserves literal Base64 text in plain files and decodes binary content even when the filename ends in `.md`. Hosts can distinguish a deleted file with no retained content from a recoverable empty file.

### Improved

- A full scan now stops before recording new offline deletions if their count exceeds ten or 10% of tracked files, whichever is greater, rounded up. Hosts can [show the affected paths and request confirmation](https://github.com/vrtmrz/livesync-commonlib/blob/0.11.0/docs/offline-scanner.md#offline-deletion-limit). The next scan counts again.
- A proxy can handle CouchDB authentication when both credential fields are empty and JWT is disabled. Commonlib preserves explicit `Authorization` headers in this mode. [Self-hosted LiveSync #1416](https://github.com/vrtmrz/obsidian-livesync/issues/1416)
- Hosts can use `isReplicationResultQueueKey()` from `@vrtmrz/livesync-commonlib/replication` to preserve the legacy snapshot and individual queue rows until database replacement succeeds.

### Sunset

- To recover a file in the [original inline format](https://github.com/vrtmrz/livesync-commonlib/blob/0.11.0/docs/adr/2026_12_inline_note_sunset.md), pass the selected revision to `isLegacyInlineNote()` and `readLegacyInlineContent()` from `@vrtmrz/livesync-commonlib/diagnostics`. Ordinary file processing now skips these records. Both helpers leave the original revision unchanged.

### Compatibility

- Custom storage managers, file handlers, and database adapters must implement the new [deletion checks](https://github.com/vrtmrz/livesync-commonlib/blob/0.11.0/docs/releasing.md#0110-integration-changes). CouchDB integrations must handle `type: "none"` and an `undefined` result from `getAuthorizationHeader()`.
- Hosts that check errors from `setting.config` with `instanceof ValueStoreError` should share the same copy of `@vrtmrz/value-store` 0.2.0 as Commonlib.

### Miscellaneous

- Updated development dependencies.

### Acknowledgements

- Thank you, @MinsehKim, for adding the offline deletion limit ([Commonlib PR #253](https://github.com/vrtmrz/livesync-commonlib/pull/253)).

## 0.10.1

14th December, 2026

### Fixed

- Interrupted Journal uploads now resume without skipping unsent revisions. If an earlier version skipped changes, a send rescan can recover them while the local database still holds those revisions. [#247](https://github.com/vrtmrz/livesync-commonlib/issues/247)
- Object Storage clients now check every listing page and look back one hour for Journals that become visible out of order. Longer delays or clock differences can still require a full receive rescan. [#248](https://github.com/vrtmrz/livesync-commonlib/issues/248)

### Improved

- Hosts can [rescan local changes or remote Journals](https://github.com/vrtmrz/livesync-commonlib/blob/0.10.1/docs/journal-receive-recovery.md#rescan-local-changes-or-remote-journals) while keeping transfer history.
- Hosts can [reset local Journal history](https://github.com/vrtmrz/livesync-commonlib/blob/0.10.1/docs/journal-receive-recovery.md#reset-local-journal-history) for sending, receiving, or both without accessing the bucket.

## 0.10.0

13th December, 2026

### Fixed

- The V1 text splitter keeps characters such as emoji intact at chunk boundaries. This prevents character loss when new chunks are synchronised. Previously lost characters cannot be recovered by this change. Thanks to [NginxL](https://github.com/NginxL). [Commonlib #256](https://github.com/vrtmrz/livesync-commonlib/pull/256), [Self-hosted LiveSync #1389](https://github.com/vrtmrz/obsidian-livesync/issues/1389)
- File selection and Hidden File Sync now preserve spaces inside regular expressions. For example, `^Private Notes/` matches the folder `Private Notes/`. Review any patterns that relied on those spaces being removed. [Commonlib #259](https://github.com/vrtmrz/livesync-commonlib/pull/259), [Commonlib #246](https://github.com/vrtmrz/livesync-commonlib/issues/246)
- Setup QR codes now store the choice to batch saves separately from the minimum delay. Update the receiving application to read both settings independently. [Commonlib #262](https://github.com/vrtmrz/livesync-commonlib/pull/262)

### Improved

- Hosts can reserve Fetch or Rebuild before saving setup changes. If the reservation fails, the current settings and pause state stay unchanged. Hosts can also check the local database identity before assigning a node ID and record the new identity after a reset. [Commonlib #261](https://github.com/vrtmrz/livesync-commonlib/pull/261), [Self-hosted LiveSync #1407](https://github.com/vrtmrz/obsidian-livesync/issues/1407), [Self-hosted LiveSync #1398](https://github.com/vrtmrz/obsidian-livesync/issues/1398)

### Compatibility

- Pass `databaseEvents` and `replicator` when constructing `DatabaseService`. Remove them from calls to open, reopen, or reset the database. Hosts with custom Services should review the [0.10.0 integration changes](https://github.com/vrtmrz/livesync-commonlib/blob/0.10.0/docs/releasing.md#0100-integration-changes).
- Older QR codes contain only the delay. To keep the receiving device's batching choice, use `decodeQRCodeSettingsInput()`, which omits the missing `batchSave` field. `decodeSettingsFromQRCodeData()` defaults it to `false`.

## 0.9.1

### Fixed

- The shared target filter uses an ignore-file matcher compatible with the Obsidian plug-in's iOS 15 syntax target. [Self-hosted LiveSync #1400](https://github.com/vrtmrz/obsidian-livesync/pull/1400)

### Compatibility

- The shared ignore-file filter uses [Git's ignore pattern syntax](https://git-scm.com/docs/gitignore). It applies the same syntax to all configured filenames and respects excluded parent folders. Hosts that previously relied on brace expansion can use Git character classes or list the paths individually. Hosts supplying Vault-relative ignore files through the existing target filter can continue to use the same settings.

## 0.9.0

3rd December, 2026

### Security

- The package now requires `minimatch` 11.0.8 or later within 11.x. The update fixes excessive CPU and memory use for some glob patterns. [CVE-2026-140008](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [CVE-2026-140007](https://github.com/advisories/GHSA-hqmv-qgp3-jx75)

### Fixed

- Offline scans can continue after a host verifies or reopens the same local database. The scanner waits before starting another file and refreshes the file lists if recovery replaced the connection. Individual failures appear in the scan summary, with paths in the log. [Commonlib #245](https://github.com/vrtmrz/livesync-commonlib/pull/245), [Self-hosted LiveSync #1393](https://github.com/vrtmrz/obsidian-livesync/issues/1393)
- The shared target filter excludes paths beginning with `file:`, regardless of case. This includes external files Obsidian opens on Windows as `file:C:/…`. Previously stored entries may still be replicated from the database. [Commonlib #244](https://github.com/vrtmrz/livesync-commonlib/pull/244), [Self-hosted LiveSync #1390](https://github.com/vrtmrz/obsidian-livesync/issues/1390)
- Each `DirectFileManipulator` uses its own connection to fetch synchronisation parameters. Reopening a connection loads the selected database's salt, and direct clients in the same process coordinate the first fetch for the same CouchDB database. When a direct client and the standard CouchDB replicator share an uninitialised database in one process, let one initialise its salt before the other starts encrypted access. [Commonlib #239](https://github.com/vrtmrz/livesync-commonlib/pull/239), [LiveSync Bridge #94](https://github.com/vrtmrz/livesync-bridge/issues/94)

### Compatibility

- Hosts that implement `IDatabaseService` directly must provide [`readiness`](https://github.com/vrtmrz/livesync-commonlib/blob/0.9.0/docs/database-lifecycle.md#consumer-readiness) and return the same reference from `readiness.capture()` while the database selection remains current. Hosts using the standard `DatabaseService` inherit the implementation.

## 0.8.1

29th November, 2026

### Fixed

- With case-insensitive document IDs, synchronisation preserves both filename spellings and their contents when it cannot establish which spelling to keep. For example, `Note.md` and `note.md` remain available for manual selection even when their contents match. Automatic three-way merge requires both revisions to record matching paths under the configured Unicode normalisation policy. [Commonlib #242](https://github.com/vrtmrz/livesync-commonlib/pull/242)

### Improved

- Hosts can save changes to individual replication result queue entries with `createReplicationResultQueueStore()` from `@vrtmrz/livesync-commonlib/replication`. The store migrates an existing queue snapshot in one atomic batch and preserves replay order. [Commonlib #241](https://github.com/vrtmrz/livesync-commonlib/pull/241)

### Compatibility

- When `tryAutoMerge()` returns merged text, use the returned `path` to save it. The path keeps the recorded spelling when it still identifies the same document and falls back to the original lookup path otherwise. Custom implementations and typed test doubles that return merged text must include `path` alongside `result` and `conflictedRev`.

## 0.8.0

26th November, 2026

### Fixed

- With case-insensitive path comparison, a case-only rename that arrives with
  a content update retains the record of the revision already reflected
  locally. This avoids an unnecessary conflict when the local file is
  unchanged. ([Self-hosted LiveSync #1378](https://github.com/vrtmrz/obsidian-livesync/issues/1378),
  [Commonlib #235](https://github.com/vrtmrz/livesync-commonlib/pull/235))

### Improved

- Browser hosts can write eligible Chunk batches while the next chunks are
  being split. Chunk splitting, encryption, and decryption share a background
  Worker pool. ([Commonlib #236](https://github.com/vrtmrz/livesync-commonlib/pull/236))
- Hosts can supply `pendingEventStore` to save pending file events in ordered
  buffers for replay. Each buffer is committed before its events are handled.
  If saving fails, the manager reports the failure and continues accepting
  later changes. Previously saved operations remain available for recovery.
  ([Self-hosted LiveSync #1380](https://github.com/vrtmrz/obsidian-livesync/issues/1380),
  [Commonlib #238](https://github.com/vrtmrz/livesync-commonlib/pull/238))

### Compatibility

- On Node, `splitPieces2Worker` and `splitPieces2WorkerV2` in
  `compat/worker/bgWorker` return an async generator factory directly, matching
  their published types. Existing `await` calls continue to work. Replace
  `.then()` calls on the return value with `await`.

## 0.7.0

20th November, 2026

### Fixed

- Hosts can identify an unsupported E2EE format when a CouchDB Fetch stops
  and present recovery instructions. The error preserves the original failure
  as its cause. ([Self-hosted LiveSync #1365](https://github.com/vrtmrz/obsidian-livesync/issues/1365))
- Hosts can supply a separate admission check for internal storage events
  so selected paths can synchronise even when they fall outside the ordinary
  file allow-list. Protected-path exclusions still apply.
  ([Commonlib #233](https://github.com/vrtmrz/livesync-commonlib/pull/233))

### Improved

- Hosts can observe whether a CouchDB continuous start succeeds, fails, or is
  cancelled. Observed network failures include the host's online state and
  the time of failure so the host can decide when to retry. An explicit stop
  also lets the host withdraw a pending start before a transfer exists.
  ([Self-hosted LiveSync #1224](https://github.com/vrtmrz/obsidian-livesync/issues/1224))
- Replication statistics include the time of their last publication in epoch
  milliseconds. Selecting a new Replicator resets the status to
  `NOT_CONNECTED` and the publication time to `null`.
  ([Commonlib #232](https://github.com/vrtmrz/livesync-commonlib/pull/232))
- V3 Rabin-Karp chunking can produce Chunks while reading a large Blob in
  blocks of up to 1 MiB. Prepared Chunk batches pass directly to the writer
  without an extra array copy.
  ([Commonlib #230](https://github.com/vrtmrz/livesync-commonlib/pull/230),
  [#231](https://github.com/vrtmrz/livesync-commonlib/pull/231))
- Hosted P2P uses the published Fancy Kit RPC room. Existing Commonlib room
  and session constructors and the PouchDB bridge remain available.
  ([Commonlib #229](https://github.com/vrtmrz/livesync-commonlib/pull/229))

### Compatibility

- Custom implementations of `IReplicatorService` must update
  `replicationStatics` to expose read-only snapshots with
  `statsUpdatedAt: number | null`. Publish updates by assigning a new
  `replicationStatics.value`. The standard base service supplies the timestamp.
- Exhaustive handlers for `ContinuousReplicationTrigger` must accept the new
  `online` trigger.

## 0.6.0

17th November, 2026

### Fixed

- Retiring a local database releases participating read callers before dependent
  work is drained, so an unfinished adapter read does not keep those callers
  waiting after retirement.
    - This ends caller waits without cancelling underlying I/O. Started writes
      must still finish.

- Strict content reads and file reflection propagate failures to their owning
  host, allowing incomplete work to be retained for recovery.
    - Failures preserve the original cause and explicitly observed local or
      remote dependencies. Existing Boolean and array-returning facades retain
      their compatibility behaviour.

### Improved

- Hosts can inspect an unavailable local database and reopen the same database
  without resetting its contents or discarding the separate key-value store.
  ([Self-hosted LiveSync #1360](https://github.com/vrtmrz/obsidian-livesync/issues/1360),
  [#1224](https://github.com/vrtmrz/obsidian-livesync/issues/1224))
    - Hosts remain responsible for pausing work, retaining failed targets, and
      deciding whether to retry. This recovery path does not prevent platform
      disconnections or detect an isolated adapter operation which never settles.

### Compatibility

- Direct implementations of `DatabaseFileAccess`, `IFileHandler`,
  `IDatabaseService`, `IDatabaseEventService`, and `IReplicationService` must
  provide the new strict-read, reflection, and lifecycle members. The standard
  base implementations provide these members.
- `IReplicationService.processSynchroniseResult()` now returns
  `FileReflectionResult | undefined` instead of a Boolean. Use
  `isReflectionCompleted()` before completion bookkeeping; `undefined` means
  that no handler accepted the operation.
- Direct reads through the raw Pouch handle bypass caller-wait retirement.
  Use `readDBEntry()` for file content, `getRaw()` or `allDocsRaw()` for raw
  documents, and `readFromDatabase()` for other read-only operations.

See the [compatibility requirements](docs/releasing.md#version-compatibility-policy)
and [database lifecycle contract](docs/database-lifecycle.md) for integration details.

## 0.5.0

12th November, 2026

### Improved

- Hosts can maintain file names incrementally and reuse path-identity candidates
  without enumerating every file and its metadata after content-only changes.
    - The optional file-system adapter lookup preserves original spellings and
      all collision candidates. Hosts without it retain the listing fallback.
      Fresh reads use each host's existing listing authority.

### Fixed

- An unanswered P2P change notification no longer prevents later notifications
  from reaching following peers.
    - Notifications wait for transport sending without creating response waits.
      Ordinary RPC calls and Chunk acknowledgements retain their existing
      completion rules. A lost final notification still needs another change or
      explicit synchronisation.

### Compatibility

- Direct implementations of `StorageAccess` must provide
  `findPathIdentityCandidates()`. Implementations based on
  `ServiceFileAccessBase` inherit the new method and its fallback.
- P2P client access represents a closed session explicitly: `remoteDB` is
  `undefined`, and `getRemoteDB()` throws `Error('Not connected to any room')`.
  Integrations which inspect the client's `_server` directly must handle its
  optional state.

### Personal note

'Drastic'… That is quite a nice way of putting it. Simply the artificial intelligence is painstakingly reconstructing the software that one used to write on a whim, isn’t it? There are a great many line changes, but essentially they have been just allocated according to their responsibility. Essentially.

One of the benefits is that several potential issues have also been resolved, apart from the main fixes.

Please rest assured. I spent quite a long time guiding the work, keeping it on track, and reviewing the changes. We had no choice but to update the minor version, though.

## 0.4.3

11th November, 2026

### Changed

- With E2EE enabled, CouchDB receivers now reject documents containing
  unencrypted file content by default, including ordinary replication, direct
  reads, and Fast Fetch.
    - To retain the previous behaviour for third-party integrations, set
      `acceptUnencryptedContent` to `true`. The new setting defaults to `false`;
      outgoing content remains encrypted.

### Fixed

- On-demand Chunk retrieval rejects responses which are not valid Chunk
  documents. Diagnostics omit rejected document bodies.

### Acknowledgements

- @Hama1cco, for reporting plaintext content acceptance with E2EE enabled.

## 0.4.2

10th November, 2026

### Added

- Hosts can recover a received logical deletion during an ordinary scan when its
  unchanged file remains in storage. Enable provenance path enumeration explicitly
  to opt in. Recovery verifies the current deletion and recorded content evidence,
  preserving edited or unverified files. ([Self-hosted LiveSync #1338](https://github.com/vrtmrz/obsidian-livesync/issues/1338))
    - Recovery shares three file permits and follows the existing Chunk delivery
      and Fetcher policy. Interrupted cleanup is rediscovered from existing
      provenance and last-seen records, without a new persistent index or journal.
    - This supplies a guarded recovery path; it does not establish or remove the
      cause of the initial reflection failure. See the
      [host contract and limits](docs/deletion-recovery.md).

### Fixed

- Unbounded namespaced key enumeration returns the full namespace, including
  Unicode paths. Explicit upper bounds and count limits retain their behaviour.

## 0.4.1

9th November, 2026

### Fixed

- Ordinary local file processing can recover from a transient failure during
  the same application session. A later flush or related file change rechecks
  the current state while retaining unresolved work and the existing revision
  and deletion safeguards. This also lets existing host pending-change commands
  recover without a restart. ([Self-hosted LiveSync #1331](https://github.com/vrtmrz/obsidian-livesync/issues/1331))

- Strict scans can reconcile existing files after CouchDB Fetch, including Standard Fetch fallback from Fast Setup, when their Chunks were omitted by on-demand replication. Comparisons retrieve the required content through the existing settings-controlled path instead of failing on a local-only read. ([Self-hosted LiveSync #1329](https://github.com/vrtmrz/obsidian-livesync/issues/1329), [#1332](https://github.com/vrtmrz/obsidian-livesync/issues/1332))
    - `useOnlyLocalChunk` still prevents direct remote requests. Files whose required content remains unavailable stay unresolved for retry, preserving the existing content and revision checks.

- Internal-file path helpers accept file identities without requiring unavailable
  storage statistics, so strict TypeScript consumers can use statless internal
  observations.

## 0.4.0

7th November, 2026

### Breaking changes

- P2P integrations now use Trystero 0.26.0, whose action wire format is
  incompatible with the previous transport. Update every communicating peer,
  including Obsidian, CLI, and WebPeer clients, before resuming P2P transfer.
- Custom `IAPIService` implementations must provide
  `registerCleanup(callback: () => void): void`. Subclasses of `APIService`
  inherit the default implementation described below.

### Fixed

- Metadata records the byte length of the content being stored, so stale host
  file-size information no longer causes a readable file to fail the size check
  when reflected to storage. Existing incorrect Metadata needs explicit repair.
  ([Self-hosted LiveSync #1324](https://github.com/vrtmrz/obsidian-livesync/issues/1324))

### Added

- Hosts can show P2P progress using transferred document revisions and checked
  changes-feed entries, including batches which need no transfer.
    - The optional structured statistics retain final counts for each finite
      attempt. Existing sequence counters and legacy text retain their meanings.
- Hosts can show the latest P2P relay, peer, and synchronisation observations
  through diagnostic snapshots and events.
    - A room opening does not establish relay acceptance, and relay replies are
      not observed. RTC errors without an identified owner are not attributed to
      a particular room. These observations help diagnosis; they do not establish
      database-to-Vault reflection or convergence across all peers.
- Hosts can register synchronous terminal cleanup through
  `services.API.registerCleanup(callback)` for subscriptions and presentation
  resources without depending on Obsidian APIs.
    - The default runs on normal platform unload after asynchronous lifecycle
      work and database closure. Native adapters may retain their own unload
      timing. Callbacks are not awaited; work which must finish before database
      closure belongs to `appLifecycle.onUnload`.

### Improved

- P2P discovery and connection recovery include upstream fixes for relay
  reconnection, missed signalling messages, and stale connections after rejoin
  or idle periods. Offers are created on demand to reduce idle resource use.

## 0.3.2

5th November, 2026

### Fixed

- A Journal which fails during decoding, record processing, or writing remains
  unacknowledged, so the next receive attempt retries it before later Journals.

### Added

- Hosts can offer 'Skip stopped Journal and resume' to acknowledge the single
  Journal represented by the current stopped failure and continue receiving.
    - The operation skips no later Journal; a subsequent failure stops receipt
      again. Partial writes remain, and warnings identify the Journal key and
      failure stage.
    - A skipped Journal can leave content or history incomplete. Use the
      existing Reset journal received history operation to replay after
      correcting the failure, if the remote Journals remain available and
      readable. See the [recovery contract](docs/journal-receive-recovery.md).

## 0.3.1

4th November, 2026

### Fixed

- Encrypted CouchDB reads no longer reuse responses from a previous Security Seed when a remote Rebuild preserves document revisions. (Self-hosted LiveSync #1234)
    - Reads revalidate cached responses using URLs derived from the startup time and Seed together. Ordinary and directional replication refresh the Seed before connectivity checks and transfer.
    - The optional `useCouchDBCacheControlHeadersOnly` setting defaults to `false`. Set it to `true` only for a server or proxy which rejects the cache query parameter; affected native caches may then reuse stale responses after Rebuild.

- Node NFC path lookups reject observed symbolic-link components instead of reporting those paths as absent.

### Added

- Direct CouchDB integrations can select Unicode NFC path identity through `DirectFileManipulator` options.
    - Set `pathNormalizationVersion: 1` only for an NFC database or a confirmed empty database. Missing or `0` keeps Legacy identity. A populated database with another identity is rejected before its feature declaration changes; existing data still requires coordinated migration.

- Node and File System Access integrations can resolve NFC-equivalent paths through shared storage adapters while preserving existing physical names.
    - The `/storage` entry supplies namespace helpers, distinct comparison-key types, and a resolver which rejects ambiguous names and propagates listing failures. Existing string APIs and Legacy behaviour remain available.
    - Hosts opt in with their existing identity settings and retain responsibility for database migration, caches, and file events. This does not enable NFC in WebApp or Bridge automatically.

## 0.3.0

2nd November, 2026

### Breaking changes

- Custom clients passed as the fourth argument to `LiveSyncJournalReplicator.ensureBucketIsCompatible` must implement `hasRemoteJournals(): Promise<boolean>`.
    - When the milestone is missing or has no recorded nodes, this check distinguishes an empty remote from existing Journal files whose identity cannot be established. Inspect the same bucket and prefix, return `false` only when no Journal files remain, and propagate inspection failures.
    - The standard `JournalSyncCore` client already implements this method. Callers which omit the client argument require no adapter change.

### Fixed

- Direct CouchDB integrations can receive files whose Chunks arrive after their Metadata, using shared Chunk waiting and retries without writing fetched content back to the source.
- Direct database watches retain unreadable files and rejected deliveries for retry while allowing other files to proceed. Newer changes supersede pending reads.
    - The optional `onCheckpoint` callback lets hosts persist a resume position which does not skip unfinished work. Hosts must tolerate replay after reconnect or restart.
    - This addresses [LiveSync Bridge #88](https://github.com/vrtmrz/livesync-bridge/issues/88); it does not replay files already skipped by a previously saved checkpoint.

### Added

- Maintained CLI and Obsidian host integrations can use Unicode NFC path identity with Journal and P2P replication.
    - Journal checks identity before Fetch resets local data or administration updates the milestone. Rebuild preserves the old identity until remote journal deletion succeeds, then declares the replacement identity and resets transfer progress. Existing journals without a compatibility milestone require Rebuild in both legacy and NFC modes.
    - P2P checks both peers before transfer, including when ordinary configuration-mismatch warnings are disabled.
    - Changing an existing database's path identity uses a coordinated source Rebuild and Fetch on receiving devices. Update every participating client and preserve a complete, authoritative Vault before migration. Physical file names, stored path spelling, Chunk IDs, and file contents retain their existing contracts.
    - Commonlib defaults remain legacy (`pathNormalizationVersion: 0`). Direct file access, including LiveSync Bridge, remains legacy-only; this extension does not enable NFC for WebApp or WebPeer.
- Hosts can inspect a central remote's path identity before initial participation, distinguishing an empty remote from an existing declaration without changing remote state. Hosts retain settings persistence and the choice to Fetch or Rebuild.

### Miscellaneous

- Updated dependencies.

## 0.2.3

1st November, 2026

### Added

- Hosts can schedule conflict checks with bounded concurrency while coalescing pending duplicates and preserving checks requeued by running work.
    - The new `/conflicts` entry provides `createConflictCheckQueue`, with separate admission, idle waiting, draining closure, and abort operations. Started work and cleanup settle before completion or failure is reported.
    - Concurrency defaults to ten; pending paths have no fixed capacity. Hosts retain conflict decisions, error-continuation policy, and recovery. This entry uses Octagonal Wheels 0.1.56.

### Changed

- The purge-based cleanup helpers `transferChunks`, `balanceChunkPurgedDBs`, and `fetchAllUsedChunks` are now marked obsolete.
    - Their `compat/pouchdb/chunks` exports and transfer behaviour remain available for existing consumers. The accompanying Self-hosted LiveSync integration uses its standard locked-remote recovery flow; Garbage Collection V3 does not use these helpers.

- Positive infinite durations now display as `∞y` through the shared formatter and the existing `timeDeltaToHumanReadable` entry. Other duration cases retain their previous formatting.

- Offline scan and database-preparation host types now match their operation and composition boundaries.
    - Offline composition drops `databaseEvents`, `fileProcessing`, and `replicator`; scan operations drop `fileProcessing`, and database preparation drops `setting` and `path`.
- Remote-configuration internals use narrower private host types while retaining the broad exported `RemoteConfigHost` for existing callers.

- Service-feature dependencies can now select their Service Hub source, and `createServiceFeature()` preserves the supplied callback's complete signature and result type.
    - Annotate a feature's host parameter when a narrow contract is intended; unannotated legacy callbacks retain the default `ServiceHub` contract.

- Handler registrations through the existing compatibility helpers can now be removed without clearing a replacement.
    - Each `setHandler()` call returns an `UnregisterFunction` which removes only its own current assignment; stale and repeated removals are no-ops, including when an override uses the same callback. Existing callers may ignore the return value.
    - The public `HandlerFunction.setHandler` and `LazyHandlerFunction.setHandler` return types now declare `UnregisterFunction` instead of `void`, matching the existing runtime return. This is a source compatibility change for custom implementations and test doubles whose setters return `void`; these must now return an unregister function.

- Delegated the duration formatter, tagged delimiter-list helpers, and JSON-based copy helper to focused Octagonal Wheels utilities. Compatibility names, tagged types, string coercion, and native JSON conversions are retained with Octagonal Wheels 0.1.56.

### Maintenance

- RPC deadlines, waits for incoming RPC chunks, file-event completion waits, and diagnostic remote cleanup now use shared lifetime utilities. Existing cancellation, timeout, and completion contracts are retained.

- Delegated the sliced fallback of `isDocContentSame` to the new Octagonal Wheels Blob comparison helper. The compatibility entry retains IndexedDB selection, its receiver, Commonlib's Base64 and Buffer fallbacks, and unchanged read errors. This integration requires Octagonal Wheels 0.1.56.

- Blob creation delegates to the focused Octagonal Wheels helpers while retaining the existing Commonlib imports and `createBlob` name. Existing Blob identity, MIME types, transparent line endings, binary view ranges, and document decoding retain their contracts. The dependency is pinned to the published Octagonal Wheels 0.1.56 release.

### Fixed

- Ready clients receive decrypted data for encrypted Chunks which arrive after their Metadata.
    - The database change feed restarts after initialisation hooks install the decryption transforms, preserving its registered callbacks. Thank you to @AdrianNicu for [#191](https://github.com/vrtmrz/livesync-commonlib/pull/191).
    - The restart uses `since: "now"`; it does not replay earlier events or make delivery atomic while preparation hooks are running.

- Journal replication preserves Chunk data containing a raw unit separator (`U+001F`).
    - The receiver separates the Chunk ID from its data at the first delimiter and retains the complete payload, including existing batches written by earlier versions. The serialised format is unchanged.
    - This prevents truncation during reception; it does not repair Chunks already stored in a local database. Affected hosts need recovery from a verified intact source after updating all participating clients.

## 0.2.2

26th October, 2026

These notes cover changes since 0.2.0, including those first published on the `next` dist-tag in 0.2.1.

### Added

- We can reduce startup reads for files whose recorded state is unchanged.
    - Hosts can explicitly pass `strictContentCheck: false` to the initialisation or scan APIs. Omitting the option retains strict content comparison for existing callers.
    - The device-local `strictContentCheckOnStartup` setting defaults to `false` and is optional in the public settings type, so existing configuration objects remain compatible. Hosts choose when to apply it; explicit manual scans and recovery can retain strict checks.
    - Content reads are skipped only when stored provenance, exact modification time, byte size, and the current database revision agree, with no conflicts or unfinished file events. Missing or uncertain evidence falls back to content comparison.
    - This faster check can miss an unrecorded edit which preserves both modification time and size. Strict checks still detect it. Incoming changes and deletions retain their content safeguards.
- We can distinguish completed optional file saves, explicit refusals, and notifications outside a provider's responsibility.
    - `HandlerOutcome` and `firstHandled` preserve success values and veto reasons, and propagate errors. `processOptionalFileEventWithResult` waits for the actual optional save; hosts migrate their providers together.
    - Hosts using only the legacy optional notification API retain its boolean contract. A declined notification no longer blocks later updates as though its save had failed.
- We can choose to batch local database updates in LiveSync mode.
    - `batchSaveInLiveSync` defaults to `false` for existing settings and new Vaults. Older configurations with `liveSync: true, batchSave: true` remain immediate. Other modes retain `batchSave`, and both choices share the existing delay settings.
    - The new property is optional in the public settings type and participates in the Markdown and QR settings policies.
- We can observe revision-comparison progress even while no documents are received.
    - Optional CouchDB statistics expose catch-up and continuous stages, direction-specific entry and batch counts, and opaque processed positions. Existing transfer counts retain their meanings.
    - Progress notifications are batched, with final values flushed when an attempt pauses or ends. These observations do not establish that Vault reflection has finished.

### Improved

- We can reflect file contents with fewer decoding passes.
    - Size validation, storage writing, and content-hash calculation reuse the decoded content.

### Security

- We require a patched Markdown parser and use patched test tooling.
    - Raised the `markdown-it` minimum to `14.3.3`, updated Vitest to `4.1.12`, and refreshed Vite to `8.1.6` in the development lockfile.

### Fixed

- Accepted file operations remain recoverable while buffered, waiting, or saving to the database.
    - The existing snapshot format now retains operations through successful processing, with ordered writes and safe replay. Failed handlers or persistence attempts remain visible as failures; releasing a batch delay no longer acknowledges a save.
- We can wait for a finite set of accepted local saves before synchronisation or settings application proceeds.
    - `commitPendingFileEvents()` includes buffered and already running work. Later edits do not extend the boundary indefinitely. Waiting timers no longer occupy processing slots needed by unrelated ready files.
    - Before unload, the maintained file-access service stops event admission and completes work or persists pending records. Failed unload preparation reaches the caller after resource cleanup; synchronous host callbacks should handle the returned promise's rejection.
- Equal-time offline scans preserve unsaved edits and their revision ancestry through content and provenance checks.
    - The scanner uses non-forced saves with bounded revalidation. Required content or provenance which cannot be read remains unresolved, and existing partial-scan and strict-caller policies remain in effect.
- We can reflect text correctly when a surrogate pair spans text Chunks.
    - Size validation and the recorded content hash use the joined text written to storage.

## 0.2.1

25th October, 2026

With this release, we strengthen the foundations of Commonlib and open up new possibilities for the applications that use it.

### Added

- We can distinguish completed optional file saves, explicit refusals, and notifications outside a provider's responsibility.
    - `HandlerOutcome` and `firstHandled` preserve success values and veto reasons, and propagate errors. `processOptionalFileEventWithResult` waits for the actual optional save; hosts migrate their providers together.
    - Hosts using only the legacy optional notification API retain its boolean contract. A declined notification no longer blocks later updates as though its save had failed.
- We can choose to batch local database updates in LiveSync mode.
    - `batchSaveInLiveSync` defaults to `false` for existing settings and new Vaults. Older configurations with `liveSync: true, batchSave: true` remain immediate. Other modes retain `batchSave`, and both choices share the existing delay settings.
    - The new property is optional in the public settings type and participates in the Markdown and QR settings policies.
- We can observe revision-comparison progress even while no documents are received.
    - Optional CouchDB statistics expose catch-up and continuous stages, direction-specific entry and batch counts, and opaque processed positions. Existing transfer counts retain their meanings.
    - Progress notifications are batched, with final values flushed when an attempt pauses or ends. These observations do not establish that Vault reflection has finished.

### Improved

- We can reflect file contents with fewer decoding passes.
    - Size validation, storage writing, and content-hash calculation reuse the decoded content.

### Security

- We require a patched Markdown parser and use patched test tooling.
    - Raised the `markdown-it` minimum to `14.3.3`, updated Vitest to `4.1.12`, and refreshed Vite to `8.1.6` in the development lockfile.

### Fixed

- Accepted file operations remain recoverable while buffered, waiting, or saving to the database.
    - The existing snapshot format now retains operations through successful processing, with ordered writes and safe replay. Failed handlers or persistence attempts remain visible as failures; releasing a batch delay no longer acknowledges a save.
- We can wait for a finite set of accepted local saves before synchronisation or settings application proceeds.
    - `commitPendingFileEvents()` includes buffered and already running work. Later edits do not extend the boundary indefinitely. Waiting timers no longer occupy processing slots needed by unrelated ready files.
    - Before unload, the maintained file-access service stops event admission and completes work or persists pending records. Failed unload preparation reaches the caller after resource cleanup; synchronous host callbacks should handle the returned promise's rejection.
- Equal-time offline scans preserve unsaved edits and their revision ancestry through content and provenance checks.
    - The scanner uses non-forced saves with bounded revalidation. Required content or provenance which cannot be read remains unresolved, and existing partial-scan and strict-caller policies remain in effect.
- We can reflect text correctly when a surrogate pair spans text Chunks.
    - Size validation and the recorded content hash use the joined text written to storage.

## 0.2.0

23rd October, 2026

The minor version bump to 0.2.0 mostly just means that we have moved on from 0.1.

### Changed

- We can choose device-local storage for each host and await its reads, writes, and deletions.
    - Service compositions now require an explicit `ValueStore & ValueDeleter` from `@vrtmrz/value-store@0.1.0`. The host owns the adapter and its persistence; separately injected stores remain isolated.
    - `setting.deviceValues` uses exact local keys, while `setting.config` and the Service Hub `config` share the existing Vault and database-suffix scope. Existing key names and stored values retain their format.
- We can rely on a defined compatibility policy when updating within the 0.2 line.
    - Commonlib preserves published APIs, types, behaviour, supported persisted data, and exported `compat/*` paths within 0.2.x. Intentional breaking changes use 0.3.0. This policy starts with 0.2.0 and does not retroactively apply to 0.1.x.
    - Consumers may use a range such as `^0.2.0`, with a lockfile and `npm ci` for reproducible installation.

- New Vault recommendations use `customChunkSize: 0` for each supported remote type.
    - Doctor no longer applies the former universal value of `60`. Explicit saved values and values agreed with a remote retain their existing adoption behaviour.
    - Historical Doctor rules and previous dismissals remain effective. An explicit forced rescan still checks the remaining recommendations.

### Added

- We can inspect joined-device records and remove obsolete records from CouchDB and Object Storage remotes.
    - The focused `/replication` entry exposes recorded platform, version, acceptance, and connection information, including legacy records with missing fields. Removal preserves other devices and remote state, and rejects removal of the current device.
    - CouchDB verifies removal after saving; its local documents still permit concurrent overwrites. Object Storage uses ETag conditional writes and reports unsupported servers without an unconditional fallback.
- Hosts can open the same UI action from settings, notifications, and commands through typed, instance-owned handlers.
    - The `/ui-commands` entry supplies declarations, typed results, explicit unavailability, and registration disposal. `UIService` owns the registry and disposes it on unload.

- We can opt into Hidden File Sync through `DirectFileManipulatorV2`.
    - Set `syncInternalFiles: true` in the direct client options. Existing clients retain the disabled default.

### Improved

- Fresh Fast Fetch can hand its completed import to ordinary replication without repeating the initial revision scan.
    - Hosts may provide the optional `INITIAL_FETCH_FAST_FORWARD` resource. It applies only to a fresh, empty local database with writers suspended and no existing replication checkpoints; resumed imports retain ordinary replication reconciliation.
    - Disposing the resource during connection preparation closes any connection which arrives afterwards.

### Fixed

- We can store and read Hidden File Sync documents while a normal-file allow-list is set.
    - The `i:` document prefix bypasses `syncOnlyRegEx`. Hidden-file enablement and `syncIgnoreRegEx` retain their existing behaviour.
- V3 Chunk boundaries retain a continuous rolling window across splits, improving reuse after local edits.
    - Binary splitting uses minimum and candidate sizes proportional to the Chunk size limit, while preserving explicit small minimum sizes and UTF-8 boundaries. Existing stored Chunks remain readable; installation does not rewrite unchanged files.
- Fast Fetch retains all current revision leaves, including deleted conflicts, and their revision ancestry.
    - Revision reads and writes are batched, and the resume cursor advances only after the required documents and the device-local checkpoint have been stored. A checkpoint write failure stops the fetch before completion or checkpoint handoff.

### Migration from 0.1.x

- Hosts which compose the setting service, `BrowserServiceHub`, or `HeadlessServiceHub` must supply `deviceValues` explicitly. See [Settings lifecycle](docs/settings-lifecycle.md#host-storage-for-device-values-and-configuration) for the Web Storage adapter and preserved key mapping.
- Replace `getDeviceLocalConfig`, `setDeviceLocalConfig`, and `deleteDeviceLocalConfig` with awaited `setting.deviceValues.getValue`, `setValue`, and `delete` calls. Replace `getSmallConfig`, `setSmallConfig`, and `deleteSmallConfig` with the corresponding awaited operations on `setting.config` or the Service Hub `config`.
    - A missing value is `null`. Use `getObject` and `setObject` for JSON values, and use `delete` for explicit removal. Await `saveDeviceAndVaultName()` as well.
- The `compat/services/base/ConfigService` and `compat/services/implements/browser/ConfigServiceBrowserCompat` exports are removed. Use the setting service's `config` view instead of constructing a separate configuration service.

## 0.1.44

20th October, 2026

### Improved

- We can inspect larger databases with fewer remote requests and see how the inspection is progressing.
    - Integrity inspection uses bounded work and bulk CouchDB reads, with phase counts and timing callbacks. Hosts can exclude the remote for one run; remote inspection remains enabled by default, and reports distinguish exclusion from an unavailable source.
- We can follow up on a reported file without sharing its original path or losing the relationship between reports.
    - Path pseudonyms use a random public salt and SHA-256. The token parser and reusable mapper let hosts match exact local paths and retain the same pseudonyms for follow-up. Revision pseudonyms preserve their generation number. Public salts permit guessed-path checks; older ordinal pseudonyms cannot be looked up.
- We can read large Integrity reports more easily while retaining every observation needed for troubleshooting.
    - Compact Markdown adds state counts, a review index, and a field guide, and wraps the report for issue comments. The formatting preserves the projected JSON evidence. Review candidates do not establish corruption, and unchecked content remains distinct from healthy content.
- We can compare recorded Metadata with size, time, and Chunk-reference evidence already available to the inspection.
    - Findings include Metadata type, recorded size, Chunk-reference counts, case/NFC relationships, and available decoded-content and Vault measurements without additional database or Vault reads.
- We can follow Usage analysis through revision discovery and accounting, and cancel either stage.
    - The revision total can grow during discovery. Accounting yields between batches, and cancellation omits unfinished statistics while retaining the run's status and reasons.

### Included from 0.1.43

These changes were first published on `next` in 0.1.43 and are included for consumers upgrading from 0.1.42.

- We can complete NFC Rebuild and Fetch when the local database contains logical deletions without unresolved conflicts.
    - Operations which replace the local database exclude those deletions from the identity check. Non-deleted duplicates and unresolved conflicts still stop reconstruction, and remote-only Rebuild retains its ID check.
- We can collect read-only Integrity and Usage reports through the focused `/diagnostics` entry.
    - Reports retain available local evidence when a remote is unavailable, offer original names or pseudonyms, and omit file contents and credentials. Usage preserves the existing revision selection, Chunk accounting, and nine TSV columns.

## 0.1.43

19th October, 2026

### Fixed

- We can complete NFC Rebuild and Fetch when the local database contains logical deletions without unresolved conflicts.
    - Full Rebuild, Standard Fetch, and Fast Fetch exclude those deletions from the identity check when replacing the local database. Non-deleted duplicates and unresolved conflicts still stop reconstruction, and remote-only Rebuild retains its ID check.

### Added

- We can inspect normal-file Metadata, current conflict branches, and related content in local databases and CouchDB without changing them.
    - The focused `/diagnostics` entry supplies structured findings, coverage, cancellation, and JSON and Markdown reports. An unavailable remote retains the local evidence. Older revision history and other remote types remain outside integrity inspection.
- We can offer temporary pseudonyms or original names for each diagnostic run while keeping file contents and credentials out of reports.
    - Shared Usage analysis preserves the existing available-revision selection, Chunk accounting, and nine TSV columns. Hosts can retain incomplete results with their reasons in JSON.

## 0.1.42

17th October, 2026

### Fixed

- Hosts can opt into NFC path identity for CouchDB synchronisation, so composed and decomposed Unicode paths derive the same document ID. Existing settings retain legacy identity until an explicit Rebuild or Fetch migration.
    - Reconstruction checks distinct file and Metadata identities before resetting a database. Journal, P2P, and direct file access refuse the new mode.

- Unchanged files can receive incoming updates after their recorded database revision has been pruned, without creating false conflicts ([Self-hosted LiveSync issue #1207](https://github.com/vrtmrz/obsidian-livesync/issues/1207)).
    - Device-local provenance retains the saved content's SHA-256 hash and byte length. Legacy records gain this evidence only after their exact content is verified; genuine edits remain protected.

### Added

- Hosts can calculate and benchmark exact file-content hashes through `computeFileContentHash(Blob)` in the `/hashing` entry.

## 0.1.41

16th October, 2026

### Fixed

- Hosts can reflect deletion and rename operations when deleted Metadata is removed.
    - Metadata reads which include deleted entries retrieve the current PouchDB tombstone and revalidate its revision, including when a restoration arrives during the final deletion check.

## 0.1.40

15th October, 2026

### Fixed

- Node storage consumers can retain a file's creation time across in-place edits where the filesystem supplies it.
    - `stat` and `trystat` prefer a positive `birthtimeMs` and retain the `ctimeMs` fallback otherwise. The `/node` entry exports `getNodeFileCreationTime` so hosts can use the same integer-millisecond conversion.
    - This does not preserve creation time across file replacement or restore a creation time supplied in write options.

## 0.1.39

13th October, 2026

### Maintenance

- We now require a patched Markdown parser and update compatible dependencies with available security fixes.
    - Raised `markdown-it` to `^14.3.2` and `minimatch` to `^10.2.6`. Refreshed Vitest, `source-map-js`, `brace-expansion`, and `devalue` within their existing major versions.
    - Our packed browser worker also includes the updated brace expansion implementation.
    - Existing consumer lockfiles may also need to refresh `brace-expansion` to a patched version allowed by their dependency ranges.
    - PouchDB still pins `uuid@8.3.2`; its existing audit finding remains.

## 0.1.38

11th October, 2026

### Fixed

- We can change the passphrase protecting sensitive settings without reusing a key cached for another mode.
    - `SettingService.changeConfigurationEncryption()` prepares all protected values with one key and serialises the update with ordinary saves. Failed writes attempt to restore the previous device key and do not signal success.
- Hosts can request a missing or unusable custom configuration passphrase before settings initialisation continues.
    - Input uses the existing masked confirmation capability. Only validated keys are saved; cancellation retains the encrypted settings and stops that load. Invalid independent ID keys remain rejected.

### Maintenance

- Our shared utility dependency now uses `octagonal-wheels@0.1.55`, including the EventHub abort-signal and registration-scoped disposer fixes from 0.1.54.

## 0.1.36

4th October, 2026

### Fixed

- Encrypted CouchDB replication can continue after a remote Rebuild retains document revisions.
    - CouchDB connections bypass browser HTTP caching so earlier ciphertext is not reused after Security Seed replacement.

## 0.1.35

2nd October, 2026

### Fixed

- Harden handling of sensitive values when serialising configuration.
- Harden JSON patch and merge handling.

## 0.1.34

30th September, 2026

### Added

- We can now distinguish initial and retrying on-demand Chunk reads while retaining a total pending count for lifecycle deferral.
    - The compatibility stores expose an atomic `chunkFetchCounts` snapshot with `initial` and `retrying` counts. `collectingChunks` continues to count all accepted pending Chunk identifiers.

### Fixed

- On-demand Chunk reads now retry temporary remote omissions before reporting the Chunk as unavailable.
    - A first successful omission schedules a retry. While finite replication remains active, per-identifier delays increase from two seconds to ten seconds, and physical fetch concurrency is released between attempts.
    - Finite replication completion interrupts backoff for a local recheck and a final remote probe where needed. A final successful omission then settles the current read.
    - Pending counts now include queueing and retry delays, without counting duplicate requests or retry attempts as additional identifiers.

### Included from 0.1.32 and 0.1.33 on next

- Optional independent keys let us retain encrypted Chunk IDs and obfuscated Metadata document IDs across E2EE passphrase changes.
    - Recovery codes, encrypted Setup URIs, and P2P configuration sharing carry the ID configuration. Connections check document ID compatibility before changing remote control documents, and ordinary Tweak alignment preserves local ID settings.
    - Turning E2EE off retains the saved key while suspending independent ID derivation. Existing configurations without a key keep legacy generation.
- Independent Chunk ID calculation handles large Chunks more efficiently, and hosts can reuse the shared hash manager through the focused `/hashing` entry.
    - Chunk calculation applies xxHash64 before HMAC-SHA-256 and reuses a prepared Chunk key. This replaces the independent Chunk calculation introduced in `0.1.32` on `next`; document IDs, agreement proofs, saved settings, and recovery codes retain their existing formats.
    - Chunk collision resistance remains bounded by the 64-bit prehash. A reused `HashManager` honours the current E2EE setting and releases cached key preparation when E2EE is disabled.
- Hosts can resume work waiting for application readiness after ordinary initialisation and completed Fetch or Rebuild operations.
    - `AppLifecycleService.markIsReady()` emits `EVENT_APPLICATION_READY` on the service context's event channel.
- Setup URIs can use a fixed seven-day UTC window while retaining Persistent URIs compatible with existing readers.
    - The reader accepts the current window or the original Persistent format and reports a generic opening failure. Expiry does not revoke settings or credentials already imported.

## 0.1.33

29th September, 2026

I was a little concerned about performance, so I have made some adjustments. Please note that releases tagged `next` on npm may be unstable.

### Added

- We can now use the database's Chunk ID calculation through the focused `/hashing` entry, which exports `HashManager` and `HashManagerCoreOptions`.

### Changed

- Generating independent Chunk IDs now processes large Chunks more efficiently by applying xxHash64 before HMAC-SHA-256 and reusing a prepared Chunk key.
    - This replaces the independent Chunk calculation introduced in `0.1.32` on `next`. Document IDs, agreement proofs, saved settings, and recovery codes retain their existing formats.
    - Chunk collision resistance is bounded by the 64-bit prehash; the full HMAC output does not increase that limit.

### Fixed

- A reused `HashManager` now honours the current E2EE setting when selecting encrypted or plain Chunk calculation. Turning E2EE off preserves the saved independent key for later reuse and releases its cached preparation.

### Included from 0.1.32 on next

- Optional independent keys for encrypted Chunk IDs and obfuscated Metadata document IDs, with recovery codes and configuration sharing through encrypted Setup URIs and P2P.
    - The key can be retained across E2EE passphrase changes and suspended while E2EE is off. Existing configurations without a key retain legacy generation.
    - Connections check document ID compatibility before changing remote control documents, and ordinary Tweak alignment preserves local ID settings.
- Application readiness events after ordinary initialisation and completed Fetch or Rebuild operations, so hosts can resume work waiting for readiness.
- Setup URIs for a fixed seven-day UTC window, alongside Persistent URIs compatible with existing readers. The reader accepts the current window or the original Persistent format and reports a generic opening failure. Expiry does not revoke settings or credentials already imported.

## 0.1.32

29th September, 2026

### Added

- `AppLifecycleService.markIsReady()` now emits `EVENT_APPLICATION_READY` on the service context's event channel when it establishes application readiness, after ordinary initialisation and after a fetch or rebuild completes. A host which holds work until the application is ready can continue it then; nothing signalled the transition before, so held work waited for an unrelated event ([Self-hosted LiveSync issue #1200](https://github.com/vrtmrz/obsidian-livesync/issues/1200)).
- Optional independent ID keys for encrypted Chunk IDs and obfuscated Metadata document IDs. The saved key can be retained when the E2EE passphrase changes.
- Versioned ID recovery codes allow a saved key to be transferred without deriving it again. Setup URIs and P2P configuration sharing also carry the ID configuration.
- Setup URIs can now be generated for the current fixed seven-day UTC window. The generator returns the exact end time, and the reader uses the entered passphrase and its current window without storing a time or mode marker in the URI.
- An explicit Persistent mode keeps the existing encrypted URI format and passphrase, so clients which already read that format can still open it.

### Changed

- Connections check document ID compatibility before updating remote control documents. Incompatible document ID configurations are rejected, and ordinary Tweak alignment preserves the saved ID version and key.
- Turning E2EE off preserves the saved ID key for later reuse and suspends independent ID derivation. Existing settings and complete imports without an ID configuration retain the legacy format.
- The Setup URI reader tries both the current Ephemeral window and the original passphrase for encrypted URIs. An unreadable URI has one generic opening failure, whether its passphrase is wrong, its time window differs, or its ciphertext is damaged. This time condition does not revoke settings or credentials already imported.

## 0.1.31

28th September, 2026

### Fixed

- E2EE passphrases beginning with `%` are now encrypted before settings are saved, preventing plain-text storage and loss of the passphrase after a restart in Self-hosted LiveSync ([issue #1221](https://github.com/vrtmrz/obsidian-livesync/issues/1221)).
    - On an already affected device, re-enter the passphrase used to encrypt its existing data after updating. An existing plain-text value cannot be safely treated as encrypted data.

## 0.1.30

27th September, 2026

### Added

- We can now keep the file properties used by Hidden File Sync and Customisation Sync private in CouchDB.
    - **Encrypt internal file Properties** extends E2EE V2 and Property Encryption to their paths, times, sizes, and Chunk references.
    - Existing configurations keep this preference disabled. New Vaults enable it for use when the required encryption settings are active.
    - Update every synchronising device before enabling it. It protects future writes; a manual remote Rebuild is strongly recommended to protect existing properties.
- We can now see which unsupported feature prevents a client from synchronising with CouchDB.
    - Clients check the features recorded by the remote database before transferring data, and report any identifiers they do not recognise.

### Fixed

- Fast Fetch now preserves our local database when the remote requires unsupported features.
    - Compatibility is checked before resetting the local database, including when resuming an interrupted Fetch.
- Manual CouchDB Chunk transfers now stop when compatibility checks fail.
    - Bulk Chunk sending and direct remote Chunk fetching now respect the same rejection as ordinary synchronisation.
- Differing values for the new encryption preference do not block CouchDB or Object Storage synchronisation when it does not apply.
    - CouchDB compares this preference only when E2EE V2 and Property Encryption are active. Object Storage excludes it from the comparison.

## 0.1.29

26th September, 2026

### Fixed

- HKDF-encrypted Metadata now decrypts its stored path without treating the encrypted field as a document ID, restoring synchronisation with path obfuscation. The encrypted format and legacy V1 path fallback are unchanged.

## 0.1.28

25th September, 2026

### Fixed

- Equal-time offline scans now record the current revision for an untracked file only when its bytes match the current, conflict-free database content. A later incoming update can then replace the unchanged file without creating a false conflict; existing revision records and genuine local edits retain their conservative conflict handling ([Self-hosted LiveSync issue #1207](https://github.com/vrtmrz/obsidian-livesync/issues/1207)).
- A fetch now completes while remediation mode is active. The mode refuses every reconciliation scan between the storage and the local database, and both scans a fetch requested were treated as failures, so a fetch started to recover an earlier state stopped after the local database had already been emptied, with reflection left suspended. Both refused scans are now skipped in this mode. Unless the host applies arriving documents itself, the fetched state stays in the local database until the modification-time limit is cleared and an ordinary scan runs ([Self-hosted LiveSync issue #1202](https://github.com/vrtmrz/obsidian-livesync/issues/1202)).
- Fetching in remediation mode no longer stores the files currently in the storage into the database first. Staging them would publish the state being replaced, and the preparation scan it requires is refused in this mode anyway.
- Finalising a rebuild in remediation mode persists the resumed reflection settings but no longer marks the application ready, because readiness would claim a scan which the mode refuses. The host stays as restricted as it is during an ordinary start in this mode, so a consumer which applies received documents only once ready needs its own allowance for the mode.
- Rebuilding is refused while remediation mode is active, before the local database is reset. Rebuilding publishes the current storage as the remote, which is the opposite of restoring an earlier state.
- Preserve colons within ordinary file names through path normalisation, Metadata ID conversion, file selection, and storage reflection. Only recognised leading path namespaces are stripped; Darwin and Linux filename validation now permits colons, while Windows and Android validation remains unchanged ([Self-hosted LiveSync issue #1206](https://github.com/vrtmrz/obsidian-livesync/issues/1206)).

## 0.1.27

18th September, 2026

### Added

- The `/replication` entry now exports `PROVIDER_OWNED_CENTRAL_REMOTE_REPLICATION_READINESS` for central providers that prepare the Security Seed within each transfer.

### Fixed

- Object Storage Journal transfers now read fresh synchronisation parameters before compatibility checks can write a milestone, then reuse that result for the checkpoint epoch and encrypted files. An unavailable parameter read stops the transfer before remote writes.
- Journal releases its transfer-scoped parameter cache after every outcome and on configuration or resource reset, without clearing another remote's cached parameters.

## 0.1.26

17th September, 2026

### Fixed

- An unchanged local file is now recognised through its recorded revision, preventing stale content from being saved as a child of a newer database version. Genuine edits extend the recorded revision, including intentional reverts to historical content ([Self-hosted LiveSync issue #994](https://github.com/vrtmrz/obsidian-livesync/issues/994)).
- Local content with unknown ancestry is preserved as a fresh independent branch unless a current non-deleted leaf already contains the same bytes. Incoming updates use the same checks before replacing unsynchronised content.

### Changed

- File saves and incoming reflection share a lock per document. Renames acquire source and target locks in a consistent order, and conflict callbacks run after locks are released so immediate resolution can safely call the file handler again.
- Ordinary saves read the file body once after acquiring the document lock and retain that snapshot until the database write completes. Later edits are handled by subsequent operations; startup recovery and incoming overwrite protection retain their rechecks.

## 0.1.25

16th September, 2026

### Added

- Optional `prepareP2PSettings` hook for hosts to supply ICE servers and credential expiry for each P2P room.
- Host-defined TURN provider settings in existing P2P profiles, Setup URIs, and QR codes.

### Changed

- Keep host-issued ICE credentials in memory and acquire fresh credentials when room reconciliation detects expiry or after explicit reconnection.
- Require encrypted storage for managed P2P profile credentials.
- Use digest-pinned RustFS images for managed integration tests.

## 0.1.24

8th September, 2026

### Added

- The `/settings` entry now exports `assessTweakCompatibility`, providing effective setting values, directional adoption changes, and reconstruction requirements for host recovery interfaces.

### Changed

- Central replication treats an absent `handleFilenameCaseSensitive` value as `false`. Explicit `false` versus missing remains compatible; explicit `true` versus missing now rejects replication and requires resolution.

### Fixed

- CouchDB and Object Storage recovery hints now retain the exact compatibility assessment from the failed attempt, allowing hosts to use the same decision when presenting recovery choices ([Self-hosted LiveSync issue #1180](https://github.com/vrtmrz/obsidian-livesync/issues/1180)).
- Directional replication retries now use the settings saved during recovery while retaining the check against the original active Replicator context.

## 0.1.23

### Fixed

- Watcher deletions are now revalidated against current storage before they can logically delete file Metadata. A stale `DELETE` for a file which remains present under the same canonical document ID, including separate `CREATE` and `DELETE` notifications from an external case-only parent-directory rename, is suppressed; confirmed absence retains the existing deletion behaviour, and storage-inspection failures preserve Metadata. Rename-derived deletions retain their explicit destination semantics, while replicated logical deletions and explicit database deletions remain unchanged ([Self-hosted LiveSync issue #1168](https://github.com/vrtmrz/obsidian-livesync/issues/1168)). This does not add general folder-rename handling or path-case convergence.

## 0.1.22

### Fixed

- An ordinary host start-up may explicitly continue after individual offline-scan file failures without marking those pairs as completed or losing their retry state. Affected paths are logged at verbose level, while recovery and CLI scans retain strict completion by default ([Self-hosted LiveSync issue #1164](https://github.com/vrtmrz/obsidian-livesync/issues/1164)).
- Database-preparation failures now log their stage at verbose level and leave user-facing notices to the host, while replication reports incomplete application initialisation instead of the bare 'Not ready' diagnostic.

## 0.1.21

### Changed

- User-initiated OneShot requests now choose an explicit `quiet` or `notice` progress presentation independently of interaction authority. `UserInitiatedOneShotRequest.progressPresentation` is required, and `ReplicationFailureRequest.progressPresentation` replaces `showMessage` so failure handling retains the caller's presentation choice.

### Fixed

- OneShot admission is now reserved before the first asynchronous readiness check. Additional user-initiated or unattended requests while an attempt is active settle immediately with `replication-in-progress` instead of queuing another replication after it completes.

## 0.1.20

### Added

- New focused `@vrtmrz/livesync-commonlib/replication` and `@vrtmrz/livesync-commonlib/p2p` package entries expose provider definitions, explicit capability availability, opaque configuration identities, interaction authority, typed replication outcomes, owned finite remote resources, optional central-remote administration, and eight focused P2P service views through package-tested boundaries.
- A packaged developer guide now explains when to use Service handlers, service features, ServiceModules, private feature contexts, and focused resource owners.

### Changed

- Active Replicator publication is now bound to a provider-owned configuration identity. A changed effective configuration fences new admissions, requests supported transfer cancellation, drains admitted work, closes the previous instance, and only then publishes its replacement. An unchanged identity retains the current instance, and stale asynchronous candidates are discarded.
- User-initiated, unattended, continuous, and stop operations now have separate capability and interaction contracts. Finite work must report explicit completion, while continuous start retains the legacy permissive `void` settlement only when the provider declares support. `ActiveReplicatorContext.configurationIdentity` is now required, and Replicator termination and closure may settle asynchronously.
- Replication failure handling now retains the exact failed publication, detached settings, outcome, and interaction authority, preventing a later replacement Replicator from being used to interpret or recover an earlier attempt.
- P2P now uses one stable service and room-session owner for persistent demand, finite transfers, connection-probe admission, automatic start, replacement, cancellation, and lifecycle reopening. P2P-only participates as a first-class finite Replicator without claiming central-remote milestones or administration.
- Transitional RPC calls now support abort signals and cancellation-aware handlers. Cancellation is cooperative and does not roll back work which has already settled.

### Fixed

- Journal synchronisation-parameter and milestone reads now distinguish confirmed absence from an unavailable Object Storage backend. Unavailability is propagated and cannot initialise replacement control data or a new Security Seed; stale cached control reads and retired clients are also fenced ([Self-hosted LiveSync issue #1147](https://github.com/vrtmrz/obsidian-livesync/issues/1147)).
- Failed P2P replication results now preserve a JSON-safe error code, message, and details across RPC instead of losing native `Error` properties as an empty object.
- Cancelled or partially failed shim replication no longer advances checkpoints beyond an unsettled batch. Missing source revisions and failed bulk writes are reported explicitly.

## 0.1.19

### Fixed

- Reset and rebuild workflows now reset the local database selected by the resulting settings, rather than whichever database wrapper was already active. During a suffix transition, this prevents a database which was not reset from reopening with stale content. Failures stop before rebuilt events, remote resets, or uploads (Self-hosted LiveSync issue #1126).
- Rejected or incomplete database initialisation no longer leaves either the physical database or the application marked as ready. Vault scanning and completion hooks now form explicit readiness boundaries, and direct file manipulation rejects an unaccepted database initialisation.

### Improved

- Restored storage events are now revalidated against current exact storage paths before replay. Current file contents replace saved observations, stale deletions are suppressed, and rename halves are admitted only when their current path state supports them.

## 0.1.18

### Added

- P2P profiles can now select an outgoing RPC message bound through `P2P_maxWirePayloadBytes`. `P2PMessageSizePresets` provides Standard (15,360 bytes), Reduced (2,048 bytes), Conservative (1,024 bytes), and Maximum compatibility (800 bytes), while omitted or invalid values retain the established Standard behaviour. This gives constrained WebRTC paths a supported alternative to modifying installed package code. Thank you to @andrewschreiber for the detailed diagnosis and reproducible workaround in [issue #97](https://github.com/vrtmrz/livesync-commonlib/issues/97).
- P2P profiles can select automatic ICE routing or require a configured TURN relay through `P2P_connectionPath`. Relay-only routing is effective only when at least one syntactically valid `turn:` or `turns:` URL is present. P2P connection strings and QR-encoded settings retain both compatibility choices.

### Improved

- A serving P2P transport is now recreated when its effective message bound or connection path changes. Repeated opens with unchanged compatibility settings remain idempotent.

## 0.1.17

### Added

- `storeWithLiveBaseRevision()` conditionally stores content below an exact current revision-tree leaf using PouchDB's ordinary revision check. Maintained hosts can therefore create a successor without force-writing below a stale base, while the existing `storeWithBaseRevision()` operation retains its deliberate force-write behaviour.

## 0.1.16

### Improved

- CouchDB connection handling is now more robust through the flat `OwnedCouchDBConnection` contract. Its idempotent `close()` cancels abort-capable requests before closing PouchDB. If the complete one-shot preflight remains unsettled for 60 seconds on the web-compatible fetch path, an internal safety fuse ends the attempt, releases its shared operation, and closes the temporary connection before a later trigger can try again. This is not a limit on replication duration. The explicitly selected native Request API retains its existing behaviour because that adapter cannot currently honour transport cancellation.

## 0.1.15

### Fixed

- Start-up offline scans are now faster when Path Obfuscation is enabled.

## 0.1.14

### Fixed

- Commonlib now closes the temporary CouchDB connections it creates for finite remote operations, including one-shot replication, Security Seed refreshes, chunk transfer, maintenance operations, and status queries. Continuous replication closes its previous connection before a retry or restart, while caller-provided connections remain under caller ownership. Connection set-up failures also close the partially initialised handle without masking the original connection error (PR #112). Thank you to @apple-ouyang for the contribution!

## 0.1.13

### Fixed

- Generated packages now declare root and subpath TypeScript mappings derived from the same public export inventory. TypeScript's `Node10` module resolution therefore finds the intended declarations instead of treating valid Commonlib imports as unresolved `error` types in downstream tooling.
- `octagonal-wheels` 0.1.53 is now the minimum dependency, bringing equivalent declaration mappings to its public entries.

## 0.1.12

### Fixed

- Fast Fetch now writes deletion tombstones to the local database without attempting to decrypt them. A tombstone has no encrypted payload, and decryption previously aborted the whole fetch at the first deleted document. New devices could not complete their initial sync on vaults that contain old deletions ([Self-hosted LiveSync issue #1099](https://github.com/vrtmrz/obsidian-livesync/issues/1099); PR #108). Thank you to @KennethLloyd for the contribution!
- Offline scans now validate each Metadata document against its actual database ID before pairing it with storage. An inconsistent entry is left unchanged and cannot trigger reflection, deletion, or last-seen updates; a separate, consistent entry for the same logical path continues normally. Maintained hosts can inspect the mismatch by actual ID and explicitly repair one unambiguous entry at a time.

## 0.1.11

### Fixed

- Full offline scans now distinguish completed, deliberately skipped, and failed storage/database pairs. Failed database-to-storage reflections no longer record the database mtime as local last-seen evidence, preventing a later `NEWER_WINS` scan from misclassifying a still-missing file as an offline deletion. Actual failures propagate to maintained hosts, while conflict and size-policy skips remain non-fatal ([Self-hosted LiveSync issue #1065](https://github.com/vrtmrz/obsidian-livesync/issues/1065)).

## 0.1.10

### Fixed

- Fast Fetch now falls back to Standard Fetch when the internal Request API is enabled, avoiding a buffered transport which cannot provide the progressive response reading or request cancellation Fast Fetch requires. Standard Fetch also discards obsolete Fast Fetch checkpoints after resetting the local database ([Self-hosted LiveSync issue #1020](https://github.com/vrtmrz/obsidian-livesync/issues/1020)).

## 0.1.9

### Fixed

- Fast Fetch now forwards configured CouchDB custom headers to every changes-feed request, allowing reverse proxies such as Cloudflare Access to authenticate initial setup consistently with ordinary replication (PR #82). Thank you to @nimula for the contribution!

## 0.1.8

### Fixed

- Fast Fetch now uses a one-second idle timeout for each finite CouchDB changes page instead of a heartbeat, allowing CouchDB 3.2 to return its terminator after the currently available rows have been persisted.

## 0.1.7

### Fixed

- Fast Fetch now sizes each finite CouchDB changes page from a one-row status probe, counts the returned result together with `pending`, and resumes from the page's opaque `last_seq` without comparing token representations. Heartbeat-enabled feeds no longer wait for future writes after the currently available rows have been persisted.

## 0.1.6

### Fixed

- Fast Fetch now completes only after the captured CouchDB changes target has been persisted, and resumes transient interruptions from the last durable checkpoint. Decryption, protocol, and local write failures stop without finalising an incomplete local database ([Self-hosted LiveSync issue #1065](https://github.com/vrtmrz/obsidian-livesync/issues/1065)).

## 0.1.5

### Changed

- Remote-preferred synchronisation setting reads now report explicit available, not-configured, unavailable, or unsupported outcomes, so clients can distinguish a remote without saved synchronisation settings from one whose settings could not be read.

## 0.1.4

### Added

- The settings schema now includes controls for allowing operating-system sleep during finite synchronisation operations on every platform or on desktop only. Setup URIs preserve both preferences.

## 0.1.3

### Fixed

- Remote-only connection and configuration checks no longer access the local database while constructing a replicator, preventing start-up failures before local database initialisation ([Self-hosted LiveSync issue #1064](https://github.com/vrtmrz/obsidian-livesync/issues/1064)).

## 0.1.2

### Fixed

- Unnecessary missing-content warnings are now suppressed when a local file already matches known synchronised history; the existence check stops at the first exact content match instead of reading older revisions which cannot change its result.
- Remote chunk fetching now keeps successfully returned chunks when another requested chunk is unavailable, preventing the latter from making the whole request appear to have failed ([Self-hosted LiveSync issue #771](https://github.com/vrtmrz/obsidian-livesync/issues/771)).

## 0.1.1

### Improved

- `DirectFileManipulator` can receive a host fetch implementation for direct CouchDB access in runtimes such as Deno.
- Direct file manipulation now avoids application-owned replication and key-value database lifecycle work.

### Fixed

- `DirectFileManipulator` now yields metadata-only enumeration results, restores its dedicated path-obfuscation passphrase, and contains document loading failures observed while watching changes (PR #22). Thank you to @es617 for the fixes!
- `DirectFileManipulator` now reports initialisation failures through its readiness promise, and headless logging and manager construction use the capabilities supplied by their composition. This also addresses the start-up failures independently identified in PR #50. Thank you to @adriy-be for the diagnosis and proposed fixes!

### Deprecated

- `SvelteDialogMixIn` remains available for compatibility, but maintained hosts should compose their dialogue lifecycle explicitly.
