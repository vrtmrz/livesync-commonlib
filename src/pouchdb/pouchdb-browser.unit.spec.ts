import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { describe, it } from "vitest";

const runNode = promisify(execFile);
const wrapperDirectory = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../..", import.meta.url));

describe("PouchDB browser and HTTP wrappers", () => {
    it.each([
        ["http", "browser"],
        ["browser", "http"],
    ])("loads %s then %s with shared replication, browser storage, and HTTP", async (first, second) => {
        const { outputFiles } = await build({
            stdin: {
                resolveDir: wrapperDirectory,
                contents: `
                    import assert from "node:assert/strict";
                    import "fake-indexeddb/auto";

                    const { PouchDB } = await import("./pouchdb-${first}.ts");
                    if ("${first}" === "http") {
                        assert.equal(PouchDB.adapters.idb, undefined);
                    }
                    const { PouchDB: samePouchDB } = await import("./pouchdb-${second}.ts");
                    assert.equal(samePouchDB, PouchDB);

                    const local = new PouchDB("wrapper-default-adapter");
                    const indexed = new PouchDB("wrapper-indexeddb-adapter", { adapter: "indexeddb" });
                    const remote = new PouchDB("https://example.test/unused", { skip_setup: true });
                    try {
                        assert.equal(local.type(), "idb");
                        assert.equal(indexed.type(), "indexeddb");
                        assert.equal(remote.type(), "http");
                        assert.equal(typeof PouchDB.replicate, "function");
                        assert.equal(typeof local.replicate.from, "function");
                        assert.equal(typeof local.query, "function");
                        assert.equal(typeof local.find, "function");
                        assert.equal(typeof local.purgeMulti, "function");
                        local.transform({ incoming: (doc) => ({ ...doc, transformed: true }) });
                        await local.put({ _id: "transformed-document" });
                        assert.equal((await local.get("transformed-document")).transformed, true);
                    } finally {
                        await Promise.all([local.destroy(), indexed.destroy(), remote.close()]);
                    }
                `,
            },
            bundle: true,
            packages: "external",
            platform: "node",
            format: "esm",
            write: false,
        });
        await runNode(process.execPath, ["--input-type=module", "--eval", outputFiles[0].text], { cwd: root }).catch(
            (error: Error & { stderr?: string }) => {
                throw new Error(error.stderr || error.message);
            }
        );
    });
});
