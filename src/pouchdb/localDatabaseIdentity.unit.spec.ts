import { describe, expect, it } from "vitest";
import {
    classifySavedIdentity,
    compareLocalDatabaseIdentity,
    decodeIdentity,
    encodeIdentity,
    readNodeId,
    readPouchIdentity,
} from "./localDatabaseIdentity.ts";

describe("localDatabaseIdentity", () => {
    it("encodes the two components unambiguously", () => {
        expect(encodeIdentity("foobar", "id-1")).toBe(`${encodeURIComponent("foobar")}|${encodeURIComponent("id-1")}`);
        expect(decodeIdentity(encodeIdentity("foobar", "id-1"))).toEqual({ name: "foobar", pouchId: "id-1" });
        expect(decodeIdentity("not-encoded")).toBeUndefined();
        expect(decodeIdentity("only-one-part|")).toBeUndefined();
        expect(decodeIdentity("|only-second")).toBeUndefined();
        expect(decodeIdentity("a|b|c")).toBeUndefined();
    });

    it("keeps pipe, percent, and Unicode name boundaries distinct", () => {
        expect(decodeIdentity(encodeIdentity("a|b", "id-1"))).toEqual({ name: "a|b", pouchId: "id-1" });
        expect(decodeIdentity(encodeIdentity("a", "id-1"))).toEqual({ name: "a", pouchId: "id-1" });
        expect(encodeIdentity("a|b", "id-1")).not.toBe(encodeIdentity("a", "b|id-1"));
        const unicodeName = "vault-日本語-1398";
        const percentName = "100% vault|live";
        const encodedUnicode = encodeIdentity(unicodeName, "id-1");
        const encodedPercent = encodeIdentity(percentName, "id-2");
        expect(decodeIdentity(encodedUnicode)).toEqual({ name: unicodeName, pouchId: "id-1" });
        expect(decodeIdentity(encodedPercent)).toEqual({ name: percentName, pouchId: "id-2" });
        expect(encodedUnicode).not.toMatch(/[\u0000-\u001F\u007F]/);
        expect(encodedPercent).not.toMatch(/[\u0000-\u001F\u007F]/);
        expect(encodedUnicode).not.toContain("|".repeat(2));
    });

    it("compares the complete stored string and the delimited encoded name", () => {
        const observed = { name: "vault|é", pouchId: "id-1" };
        const saved = encodeIdentity(observed.name, observed.pouchId);

        expect(compareLocalDatabaseIdentity(saved, observed)).toBe("Full Matched");
        expect(compareLocalDatabaseIdentity(saved, { ...observed, pouchId: "id-2" })).toBe("DB Name Matched");
        expect(compareLocalDatabaseIdentity(saved, { ...observed, name: "vault" })).toBe("No Match");
        expect(compareLocalDatabaseIdentity(saved, { ...observed, name: "vault|É" })).toBe("No Match");
        const equivalentEncoding = `${encodeURIComponent(observed.name)}|id%2D1`;
        expect(compareLocalDatabaseIdentity(equivalentEncoding, observed)).toBe("DB Name Matched");
    });

    it("treats only an absent property as absent", () => {
        expect(classifySavedIdentity(undefined)).toEqual({ state: "absent" });
        expect(classifySavedIdentity(null)).toEqual({ state: "malformed" });
        expect(classifySavedIdentity(42)).toEqual({ state: "malformed" });
        expect(classifySavedIdentity({ name: "a", pouchId: "b" })).toEqual({ state: "malformed" });
        expect(classifySavedIdentity(encodeIdentity("a", ""))).toEqual({ state: "malformed" });
        expect(classifySavedIdentity(encodeIdentity("a", "b"))).toEqual({
            state: "present",
            encoded: encodeIdentity("a", "b"),
            identity: { name: "a", pouchId: "b" },
        });
    });

    it("reads the Pouch identity without creating documents", async () => {
        const observed = await readPouchIdentity({
            name: "vault-livesync",
            id: async () => "pouch-id-1",
            get: async () => {
                throw new Error("must not read the node document here");
            },
        });
        expect(observed).toEqual({ name: "vault-livesync", pouchId: "pouch-id-1" });
        await expect(
            readPouchIdentity({
                name: "vault-livesync",
                id: async () => {
                    throw new Error("closed");
                },
                get: async () => ({}),
            })
        ).resolves.toBeUndefined();
        await expect(
            readPouchIdentity({ name: "", id: async () => "pouch-id-1", get: async () => ({}) })
        ).resolves.toBeUndefined();
    });

    it("reads an existing node ID only on request", async () => {
        const present = await readNodeId({
            name: "vault-livesync",
            id: async () => "pouch-id-1",
            get: async (id: string) => {
                if (id !== "_local/obsydian_livesync_nodeinfo") throw new Error(`unexpected get ${id}`);
                return { _id: id, type: "nodeinfo", nodeid: "node-1" };
            },
        });
        expect(present).toEqual({ nodeId: "node-1" });
        const missing = await readNodeId({
            name: "vault-livesync",
            id: async () => "pouch-id-1",
            get: async () => {
                throw Object.assign(new Error("missing"), { status: 404, name: "not_found" });
            },
        });
        expect(missing).toEqual({ nodeId: null });
        const failed = await readNodeId({
            name: "vault-livesync",
            id: async () => "pouch-id-1",
            get: async () => {
                throw new Error("closed");
            },
        });
        expect(failed).toBeUndefined();
    });

    it.each([
        [{ status: 404 }, { nodeId: null }],
        [{ status: "404" }, undefined],
        [{ name: "not_found" }, { nodeId: null }],
        [{ status: 500, name: "network_error" }, undefined],
    ])("classifies the node document read error %j", async (error, result) => {
        await expect(
            readNodeId({
                name: "vault",
                get: async () => {
                    throw error;
                },
            })
        ).resolves.toEqual(result);
    });
});
