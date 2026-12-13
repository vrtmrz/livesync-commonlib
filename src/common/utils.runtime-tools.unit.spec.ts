import { describe, expect, it } from "vitest";
import { constructCustomRegExpList, getFileRegExp, splitCustomRegExpList, timeDeltaToHumanReadable } from "./utils";
import { DEFAULT_SETTINGS } from "./models/setting.const.defaults";
import type { CustomRegExpSource, CustomRegExpSourceList } from "./models/shared.type.util";
import { asCopy } from "./utils.object";

describe("timeDeltaToHumanReadable", () => {
    it.each<[number, string]>([
        [0, "0.00s"],
        [999, "1.00s"],
        [60_000, "1.00m"],
        [3_600_000, "1.00h"],
        [86_400_000, "1.00d"],
        [31_536_000_000, "1.00y"],
        [-1_000, "-1.00s"],
        [Number.NaN, "NaNy"],
        [Number.POSITIVE_INFINITY, "∞y"],
    ])("formats %s milliseconds as %s", (delta, expected) => {
        expect(timeDeltaToHumanReadable(delta)).toBe(expected);
    });
});

describe("custom regular-expression list helpers", () => {
    const list = (value: string): CustomRegExpSourceList<"||"> => value as CustomRegExpSourceList<"||">;
    const source = (value: string): CustomRegExpSource => value as CustomRegExpSource;

    it.each<[string, string, string[]]>([
        ["|a|b|", "|", ["a", "b"]],
        ["a||b", "|", ["a", "b"]],
        ["a| |b", "|", ["a", " ", "b"]],
        ["a\\|b|c", "|", ["a\\", "b", "c"]],
        ["", "|", []],
        ["left::::right", "::", ["left", "right"]],
    ])("splits %j on %j into %j", (value, delimiter, expected) => {
        expect(splitCustomRegExpList(list(value), delimiter)).toEqual(expected);
    });

    it("joins every item, including empty strings", () => {
        expect(constructCustomRegExpList([source(""), source("middle"), source("")], "::")).toBe("::middle::");
        expect(constructCustomRegExpList([], "::")).toBe("");
    });
});

describe("getFileRegExp", () => {
    it.each([
        ["syncOnlyRegEx", "|[]|"],
        ["syncIgnoreRegEx", "|[]|"],
        ["syncInternalFilesIgnorePatterns", ","],
        ["syncInternalFilesTargetPatterns", ","],
        ["syncInternalFileOverwritePatterns", ","],
    ] as const)("preserves spaces inside %s expressions", (key, delimiter) => {
        const list = " ^Private Notes/ " + delimiter + " \n " + delimiter + " !!^Archive[ ]Files/ ";
        const settings = {
            ...DEFAULT_SETTINGS,
            [key]: list as CustomRegExpSourceList<typeof delimiter>,
        };
        const patterns = getFileRegExp(settings, key);

        expect(patterns).toHaveLength(2);
        expect(patterns[0].test("Private Notes/a.md")).toBe(true);
        expect(patterns[0].test("PrivateNotes/a.md")).toBe(false);
        expect(patterns[1].test("Archive Files/a.md")).toBe(false);
        expect(patterns[1].test("ArchiveFiles/a.md")).toBe(true);
    });

    it("keeps the existing escaped-space syntax when trimming list entries", () => {
        const settings = {
            ...DEFAULT_SETTINGS,
            syncOnlyRegEx: " ^File\n\\x20 " as CustomRegExpSourceList<"|[]|">,
        };
        const [pattern] = getFileRegExp(settings, "syncOnlyRegEx");

        expect(pattern.test("File name.md")).toBe(true);
        expect(pattern.test("File")).toBe(false);
    });
});

describe("asCopy", () => {
    it("creates independent nested objects and arrays", () => {
        const original = { nested: { values: [1, 2] } };
        const copy = asCopy(original);

        expect(copy).toEqual(original);
        expect(copy).not.toBe(original);
        expect(copy.nested).not.toBe(original.nested);
        expect(copy.nested.values).not.toBe(original.nested.values);
    });

    it("uses JSON transformations for dates, undefined properties, NaN, and toJSON", () => {
        const omitted: string | undefined = undefined;
        const original = {
            date: new Date("2024-01-02T03:04:05.000Z"),
            omitted,
            notANumber: Number.NaN,
            custom: { toJSON: () => ({ serialised: true }) },
        };
        const copy = asCopy(original) as unknown as Record<string, unknown>;

        expect(copy).toEqual({
            date: "2024-01-02T03:04:05.000Z",
            notANumber: null,
            custom: { serialised: true },
        });
        expect(Object.hasOwn(copy, "omitted")).toBe(false);
    });

    it("throws when the top-level value serialises to undefined", () => {
        expect(() => asCopy(undefined) as unknown).toThrow();
    });

    it("throws for circular values and BigInt", () => {
        const circular: { self?: unknown } = {};
        circular.self = circular;

        expect(() => asCopy(circular)).toThrow();
        expect(() => asCopy({ value: 1n })).toThrow();
    });
});
