import assert from "node:assert/strict";
import { test } from "node:test";

import { assertIos15Compatible } from "./ios-compatibility.mjs";

test("allows syntax supported by iOS 15", () => {
    const code = [
        "class A { #value = 1; static pattern = /x/d; }",
        "const big = 1_000n;",
        "const picked = input?.value ?? fallback;",
        "const lookahead = /(?=x)(?!y)z/gimsuy;",
        'export const ready = await import("./dep.js");',
    ].join("\n");
    assert.doesNotThrow(() => assertIos15Compatible(code, "bundle.js"));
});

test("ignores prohibited-looking text outside RegExp constructs", () => {
    assert.doesNotThrow(() => assertIos15Compatible('const text = "(?<=x) static"; // /(?<=x)/v', "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible("const pattern = /[(?<=]/;", "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible(String.raw`const pattern = /\(?<=x/;`, "bundle.js"));
});

test("ignores dynamic and unrelated RegExp calls", () => {
    assert.doesNotThrow(() => assertIos15Compatible("new RegExp(pattern, flags);", "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible('new RegExp("v");', "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible('new RegExp("x", "dgimsuy");', "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible('factory.RegExp("(?<=x)", "v");', "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible('createRegExp("(?<=x)", "v");', "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible("const Ctor = RegExp;", "bundle.js"));
    assert.doesNotThrow(() => assertIos15Compatible("new RegExp(`(?<=${source})`, flags);", "bundle.js"));
});

test("rejects class static blocks with label and location", () => {
    const code = ["const a = 1;", "class A {", "  static { A.x = 1; }", "}"].join("\n");
    assert.throws(
        () => assertIos15Compatible(code, "bundle.js"),
        /bundle\.js: Class static initialisation block \(iOS 16\.4\+\) is not supported in iOS 15 at line 3, column \d+/
    );
});

test("rejects lookbehind in RegExp literals", () => {
    assert.throws(
        () => assertIos15Compatible("const r = /(?<=x)y/;", "bundle.js"),
        /bundle\.js: RegExp lookbehind assertion \(iOS 16\.4\+\) is not supported in iOS 15 at line 1, column 11/
    );
    assert.throws(
        () => assertIos15Compatible("const a = 1;\nconst r = /(?<!x)y/;", "bundle.js"),
        /bundle\.js: RegExp lookbehind assertion \(iOS 16\.4\+\) is not supported in iOS 15 at line 2, column 11/
    );
    assert.throws(
        () => assertIos15Compatible(String.raw`const r = /\\(?<=x)y/;`, "bundle.js"),
        /RegExp lookbehind assertion/
    );
});

test("rejects the v flag in RegExp literals and static RegExp calls", () => {
    assert.throws(() => assertIos15Compatible("const r = /x/v;", "bundle.js"), /RegExp 'v' flag \(iOS 17\.0\+\)/);
    assert.throws(() => assertIos15Compatible("const r = /x/gv;", "bundle.js"), /RegExp 'v' flag/);
    assert.throws(() => assertIos15Compatible('new RegExp("(?<=x)y");', "bundle.js"), /RegExp lookbehind assertion/);
    assert.throws(() => assertIos15Compatible("RegExp(`(?<!x)y`);", "bundle.js"), /RegExp lookbehind assertion/);
    assert.throws(() => assertIos15Compatible('RegExp("(?<!x)y");', "bundle.js"), /RegExp lookbehind assertion/);
    assert.throws(() => assertIos15Compatible('new RegExp("x", "v");', "bundle.js"), /RegExp 'v' flag/);
    assert.throws(() => assertIos15Compatible('RegExp(/x/, "gv");', "bundle.js"), /RegExp 'v' flag/);
    assert.throws(() => assertIos15Compatible('new RegExp(/x/g, "v");', "bundle.js"), /RegExp 'v' flag/);
});

test("honours sourceType for modules and worker scripts", () => {
    assert.doesNotThrow(() => assertIos15Compatible('import "./dep.js";', "bundle.js", "module"));
    assert.throws(
        () => assertIos15Compatible('import "./dep.js";', "worker.js", "script"),
        /worker\.js: failed to parse at line 1, column \d+:/
    );
    assert.doesNotThrow(() => assertIos15Compatible('importScripts("./dep.js");', "worker.js", "script"));
    assert.throws(
        () => assertIos15Compatible("const r = /(?<=x)y/;", "worker.js", "script"),
        /worker\.js: RegExp lookbehind assertion/
    );
});

test("reports parse errors with label and location", () => {
    assert.throws(
        () => assertIos15Compatible("const = 1;", "bundle.js"),
        /bundle\.js: failed to parse at line 1, column \d+:/
    );
});
