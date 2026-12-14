---
date: 2026-11-04
commonlib-version: "0.3.1"
self-hosted-livesync-version: "1.0.44"
status: published
published-in: "0.3.2"
publication-date: 2026-11-05
---

# Journal receive failures and recovery

This document describes receive behaviour published in
[Commonlib 0.3.2](https://github.com/vrtmrz/livesync-commonlib/releases/tag/0.3.2).
Hosts choose when to offer the manual skip operation and remain responsible
for Vault reflection and conflict handling.

## Stop and retry by default

A per-Journal decode, record-processing, or write failure stops receipt. The
failed Journal and all later Journals remain unacknowledged. The next normal
receive attempt retries the failed Journal before proceeding to later Journals.
Partial progress does not change this rule.

Chunks are written before Metadata, so a Chunk failure prevents that Journal's
Metadata stage. Metadata retains its received revision ancestry through
`new_edits: false`, whose empty success result is valid. Successfully written
records remain in the database when another record fails. There is no rollback.

A retry avoids rewriting existing records and delivers accepted Metadata to
the host again, including revisions saved before an earlier partial failure.
The host must tolerate repeated delivery. Chunk-arrival events describe only
successful writes. The `knownIDs` set suppresses unnecessary
outbound transfer; it does not prove that a receive has completed locally.

Warnings identify the failed Journal key and the stage where receipt stopped,
without logging document contents. A stop request lets current I/O settle and
closes the receive operation; it is not a Journal failure.

## Skip the stopped Journal and resume

When receipt stops on a Journal failure, a host may offer the explicit
'Skip stopped Journal and resume' operation. It accepts the exact stopped
failure snapshot, marks only that Journal received, and resumes receipt of the
remaining Journals. If another Journal fails, receipt stops at that Journal
and requires a separate decision.

Skipping does not roll back partial writes. It can leave content or revision
history missing, and receipt of later Journals does not prove that every file
can be reconstructed or reflected to storage. Each skip acknowledges the
failed Journal despite its warning.

The stopped failure is runtime state, not a persistent skip mode or failure
queue. After a restart, normal receipt must encounter the failure again before
the host can offer a skip for it.

## Replay and host boundaries

The existing 'Reset journal received history' operation clears `receivedFiles`
and `knownIDs`, while retaining the local database and `sentFiles`. After the
failure has been corrected, resetting this history lets receipt replay remote
Journals other than those sent by this device. Replay requires the affected
remote objects to remain available and readable; resetting history cannot
recreate missing remote bytes.

A host operation which replaces the local database, such as CLI Fetch, has
separate reconstruction and completion rules. Repeating Fetch is not the
same-database retry described above. Journal receipt also remains separate
from Vault reflection and conflict handling; hosts must preserve their own
failure and content-protection checks.

<a id="rescan-local-changes-or-remote-journals-unreleased"></a>

## Rescan local changes or remote Journals

Commonlib 0.10.1 adds Journal rescans. The stop, skip, and replay rules
above still apply.

An interrupted upload resumes from the last complete batch of local changes.
If a Journal ends partway through a batch, the sender records the individual
revisions it sent and checks that batch again on retry. A restart after upload
but before saving the checkpoint can deliver the same revision again.

The receiver now lists all pages from one hour before the earlier of the
newest received key's timestamp and the start of the last successful listing.
The first receive with an older checkpoint lists from the beginning. The
overlap catches late arrivals within the window. A longer delay or a clock
difference can still leave an older key outside it.

On the active `LiveSyncJournalReplicator`, call
`rescanJournal(settings, direction)` for the selected Object Storage connection.

- `"send"` runs ordinary receipt first. On success it rewinds only
  `lastLocalSeq`, reads local changes from the beginning, and sends the
  revisions and Chunks absent from both transfer histories. This can pick up
  changes skipped by an older sender if the local database still holds them.
- `"receive"` lists all remote keys and downloads unprocessed Journals.
  It preserves explicit skips and sends no local changes. An interrupted scan
  starts listing from the beginning on the next receive.

Both operations can require a long scan. They retain the records of items
already processed, so they cannot verify or restore an object that disappeared
after a successful transfer. Use the replay procedure above for a Journal
that was explicitly skipped.

The result is `"completed"`, `"busy"`, `"stopped"`, or `"failed"`. A busy
request did not start. A stopped or failed request can retain partial progress.

### Reset local Journal history

For deliberate replay, call `resetJournalHistory(settings, scope)` on the
active Journal Replicator. This operation only writes the local checkpoint.
It does not need a network connection, start replication, or delete remote
objects. A successful write returns `"completed"`. A concurrent transfer or
maintenance operation returns `"busy"`, and a write failure returns `"failed"`.

- `"send"` clears the local sequence and sent records, retaining received
  history. The next send can retransmit previously sent changes.
- `"receive"` clears received records, known revisions, and the previous
  listing time. The next receive includes previously skipped Journals and
  continues to recognise this device's uploads.
- `"both"` resets the entire local checkpoint, including the Journal epoch.

For Fresh Start Wipe only, reserve the operation with
`runJournalMaintenance(operation)` and call the temporary client's
`resetBucket({ clearLocalHistoryFirst: true })`. This **deletes remote data**
and may stop after only some objects have been deleted. The reservation
excludes transfers on this Replicator. Keep other devices stopped throughout.

### Storage adapters

Custom storage adapters can provide `listFilePages(from)` to follow native
continuation tokens. Otherwise `listFiles(from)` must return ordered keys
strictly after `from` and an empty array at the end.
