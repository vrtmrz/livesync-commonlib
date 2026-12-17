---
date: 2026-12-16
commonlib-version: "0.10.1"
self-hosted-livesync-version: "1.0.56"
status: accepted in Commonlib 0.11.0
---

# Sunset of the initial inline file format

## Context

The original writer read every Vault file as bytes, encoded it as Base64,
and stored the result in the document's `data` field. This included Markdown.
Historical readers recognised file records with an absent `type` or with
`type: "notes"`. Current writers use file Metadata and referenced Chunks.
The current `plain` format stores literal text and `newnote` stores encoded
bytes. A file containing the literal text `SGVsbG8=` is a valid example of
either format. Its name and the appearance of its contents cannot identify
how the writer stored it.

## Decision

Ordinary file processing skips initial-format records. Discovering a record
must not write a successor, change a Vault file or its provenance, or enqueue
another conversion. Two devices can therefore observe the same record
without triggering a cycle of writes. Replication may transport the original
record unchanged.

Commonlib owns recognition of the old file record and a read-only decoder
beside EntryManager. The decoder accepts an explicitly selected raw revision.
It decodes the original inline Base64 once. For example, `U0dWc2JHOD0=`
yields the eight bytes of `SGVsbG8=`. An empty inline string represents a
zero-byte file. A deletion without inline data has no retained body. Its
converted Metadata records `deleted: true`, `size: 0`, and
`hasRetainedContent: false` so History can replay the deletion without
offering to restore an empty file. Other files omit this optional field. Invalid
input leaves the original revision available for inspection. A missing type
on its own does not identify a file record.

Obsidian owns the recovery interaction. On discovery it can show a Notice
with the document name. Activating the Notice, picking an entry from the
command palette's list of old files, and selecting its action in the Settings
Inspector invoke the same conversion. The request identifies the document
and the selected revision. Only an explicit user action writes converted
data through the existing Commonlib writer. The write advances the selected
live leaf, preserves its deletion state and leaves other branches available.
A second request for an already advanced leaf makes no additional revision.
Viewing an ancestor in History does not convert a live branch.

Clients importing files supply the original text or bytes to a Commonlib
writer. Clients producing raw Metadata and Chunks must meet the current
format contract. Readers interpret current recorded binary content with the
existing binary decoder, including when its path ends in `.md`. Historical
chunked records with incorrect type labels are outside this inline conversion.
The Chunk payload and its identity keep their existing representation.
