import type { DocumentID, FilePath, PlainEntry } from "./models/db.type";
import { describe, expect, it } from "vitest";
import {
    createDeletedEntry,
    deletionContentMarker,
    hasReportedConflicts,
    isDeletedEntry,
    isLogicalDeletion,
    isNotFoundError,
    isTombstoneRevision,
} from "./utils.doc";

describe("hasReportedConflicts", () => {
    it("requires at least one reported revision", () => {
        expect(hasReportedConflicts({})).toBe(false);
        expect(hasReportedConflicts({ _conflicts: [] })).toBe(false);
        expect(hasReportedConflicts({ _conflicts: ["2-other"] })).toBe(true);
    });
});

describe("revision deletion markers", () => {
    it.each([
        { entry: {}, tombstone: false, logical: false, deleted: false },
        { entry: { _deleted: false, deleted: true }, tombstone: false, logical: true, deleted: true },
        { entry: { _deleted: true, deleted: false }, tombstone: true, logical: false, deleted: true },
        { entry: { _deleted: true, deleted: true }, tombstone: true, logical: false, deleted: true },
    ])("classifies the raw markers $entry", ({ entry, tombstone, logical, deleted }) => {
        expect(isTombstoneRevision(entry)).toBe(tombstone);
        expect(isLogicalDeletion(entry)).toBe(logical);
        expect(isDeletedEntry(entry)).toBe(deleted);
    });
});

describe("isNotFoundError", () => {
    it("returns true when status is 404", () => {
        expect(isNotFoundError({ status: 404 })).toBe(true);
    });

    it("returns true when status is 404 with additional properties", () => {
        expect(isNotFoundError({ status: 404, error: "not_found" })).toBe(true);
    });

    it("returns false when status is not 404", () => {
        expect(isNotFoundError({ status: 500 })).toBe(false);
    });

    it("returns false when status is missing", () => {
        expect(isNotFoundError({ name: "error" })).toBe(false);
    });

    it("returns false when status is not a number", () => {
        expect(isNotFoundError({ status: "404" })).toBe(false);
    });

    it("throws for null", () => {
        expect(() => isNotFoundError(null)).toThrow();
    });

    it("throws for non-object values", () => {
        expect(() => isNotFoundError(undefined)).toThrow();
        expect(() => isNotFoundError("error")).toThrow();
        expect(() => isNotFoundError(404)).toThrow();
        expect(() => isNotFoundError(true)).toThrow();
    });
});

it("dates a new logical deletion without mutating the source or discarding retained chunks", () => {
    const source: PlainEntry = {
        _id: "a.md" as DocumentID,
        path: "a.md" as FilePath,
        type: "plain",
        ctime: 1,
        mtime: 1,
        size: 1,
        _deleted: true,
        children: ["h:content"],
        eden: {},
    };
    const started = Date.now();
    const successor = createDeletedEntry(source);
    expect(successor._deleted).toBeUndefined();
    expect(successor).toMatchObject({ deleted: true, mtime: expect.any(Number), children: source.children });
    expect(successor.mtime).toBeGreaterThanOrEqual(started);
    expect(successor.mtime).toBeLessThanOrEqual(Date.now());
    expect(source).toMatchObject({ _deleted: true, mtime: 1, children: ["h:content"] });
    expect(source.deleted).toBeUndefined();
});

it("marks a deletion only when the old file had no retained body", () => {
    expect(deletionContentMarker({ _deleted: true, hasRetainedContent: false })).toEqual({ hasRetainedContent: false });
    expect(deletionContentMarker({ deleted: true })).toEqual({});
    expect(deletionContentMarker({ hasRetainedContent: false })).toEqual({});
});
