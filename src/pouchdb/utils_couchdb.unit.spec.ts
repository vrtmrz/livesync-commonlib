import { expect, it, vi } from "vitest";
import { _requestToCouchDBFetch } from "./utils_couchdb.ts";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@lib/common/coreEnvFunctions", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@lib/common/coreEnvFunctions")>()),
    _fetch: fetchMock,
}));

it.each([
    ["", ""],
    ["user", ""],
    ["", "pass"],
    ["ユーザー", "café"],
])("preserves the legacy CouchDB request encoding (case %#)", async (username, password) => {
    fetchMock.mockResolvedValueOnce(new Response());
    await _requestToCouchDBFetch("https://example.invalid/db", username, password, "_purge", {}, "POST");
    const headers = new Headers(fetchMock.mock.lastCall?.[1].headers);
    const expected = username || password ? `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` : null;
    expect(headers.get("Authorization")).toBe(expected);
    expect(headers.get("Content-Type")).toBe("application/json");
});
