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

    it.each([",", "|[]|"] as const)(
        "round-trips individual expressions in the versioned format for %s",
        (delimiter) => {
            const expressions = ["", "^Private Notes/", "^.{1,2}$", "a|[]|b", "!!^temp file$", ""];
            const encoded = constructCustomRegExpList(expressions.map(source), delimiter);
            expect(encoded).toBe("(?:LSRLV2){0})" + JSON.stringify(expressions));
            expect(splitCustomRegExpList(encoded, delimiter)).toEqual(expressions.filter(Boolean));
        }
    );

    it("distinguishes a valid legacy expression from the versioned header", () => {
        expect(splitCustomRegExpList("(?:LSRLV2){0}foo" as CustomRegExpSourceList<",">, ",")).toEqual([
            "(?:LSRLV2){0}foo",
        ]);
    });

    it.each(["[", "null", '["ok",42]'])(
        "rejects malformed versioned payload %s in the reader and matcher",
        (payload) => {
            const encoded = ("(?:LSRLV2){0})" + payload) as CustomRegExpSourceList<",">;
            expect(() => splitCustomRegExpList(encoded, ",")).toThrow(SyntaxError);
            expect(() =>
                getFileRegExp(
                    { ...DEFAULT_SETTINGS, syncInternalFilesTargetPatterns: encoded },
                    "syncInternalFilesTargetPatterns"
                )
            ).toThrow(SyntaxError);
        }
    );
});

describe("file selection regular expressions", () => {
    it.each([
        "syncOnlyRegEx",
        "syncIgnoreRegEx",
        "syncInternalFilesIgnorePatterns",
        "syncInternalFilesTargetPatterns",
        "syncInternalFileOverwritePatterns",
    ] as const)("matches literal spaces in the legacy and migrated values of %s", (key) => {
        for (const value of ["^Private Notes/", '(?:LSRLV2){0})["^Private Notes/"]']) {
            const [pattern] = getFileRegExp({ ...DEFAULT_SETTINGS, [key]: value }, key);
            expect(pattern.test("Private Notes/a.md")).toBe(true);
            expect(pattern.test("PrivateNotes/a.md")).toBe(false);
        }
    });

    it.each([
        ["  ^ A [ ]B/  ", " A  B/a.md", "AB/a.md"],
        [" edge\\  ", "edge ", "edge"],
        [" edge\\\\  ", "edge\\", "edge "],
        ["\r\n ^Private\r\n Notes/\n ", "Private Notes/a.md", "PrivateNotes/a.md"],
        ["^A\rB$", "A\rB", "AB"],
        ["^A\\nB$", "A\nB", "AB"],
        ["^A\\rB$", "A\rB", "AB"],
        ["\tA\u00a0", "\tA\u00a0", "A"],
        [" ^Private\\x20Notes/ ", "Private Notes/a.md", "PrivateNotes/a.md"],
    ])("normalises only list formatting in %j", (value, matches, misses) => {
        const [pattern] = getFileRegExp(
            {
                ...DEFAULT_SETTINGS,
                syncOnlyRegEx: value as CustomRegExpSourceList<"|[]|">,
            },
            "syncOnlyRegEx"
        );
        expect(pattern.test(matches)).toBe(true);
        expect(pattern.test(misses)).toBe(false);
    });

    it("preserves list order and each negation, including an empty negated expression", () => {
        const value = "|[]| \r\n |[]| !!  ^Private Notes/ |[]| !! |[]| foo|bar |[]|";
        const patterns = getFileRegExp(
            {
                ...DEFAULT_SETTINGS,
                syncOnlyRegEx: value as CustomRegExpSourceList<"|[]|">,
            },
            "syncOnlyRegEx"
        );
        expect(patterns.map(({ pattern, negate }) => [pattern, negate])).toEqual([
            ["^Private Notes/", true],
            ["", true],
            ["foo|bar", false],
        ]);
        expect(patterns[0].test("Private Notes/a.md")).toBe(false);
        expect(patterns[0].test("PrivateNotes/a.md")).toBe(true);
        expect(patterns[1].test("any path")).toBe(false);
    });

    it.each([true, false, undefined])("uses the existing case policy for %s", (handleFilenameCaseSensitive) => {
        const [pattern] = getFileRegExp(
            {
                ...DEFAULT_SETTINGS,
                handleFilenameCaseSensitive,
                syncOnlyRegEx: "^Private Notes/" as CustomRegExpSourceList<"|[]|">,
            } as typeof DEFAULT_SETTINGS,
            "syncOnlyRegEx"
        );
        expect(pattern.test("private notes/a.md")).toBe(handleFilenameCaseSensitive !== true);
    });

    it("keeps the default Hidden exclusions and an empty versioned list", () => {
        const patterns = getFileRegExp(DEFAULT_SETTINGS, "syncInternalFilesIgnorePatterns");
        for (const path of [".obsidian/node_modules/x", ".obsidian/.git/x", ".obsidian/obsidian-livesync/x"]) {
            expect(patterns.some((pattern) => pattern.test(path))).toBe(true);
        }
        expect(
            getFileRegExp(
                {
                    ...DEFAULT_SETTINGS,
                    syncOnlyRegEx: "(?:LSRLV2){0})[]" as CustomRegExpSourceList<"|[]|">,
                },
                "syncOnlyRegEx"
            )
        ).toEqual([]);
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
