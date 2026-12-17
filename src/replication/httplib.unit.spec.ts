import { describe, expect, it, vi } from "vitest";
import {
    AuthorizationHeaderGenerator,
    BasicHeaderGenerator,
    createCouchDBAuth,
    generateCredentialObject,
} from "./httplib.ts";
import { DEFAULT_SETTINGS, type RemoteDBSettings } from "@lib/common/types.ts";

function syntheticSettings(overrides: Partial<RemoteDBSettings>): RemoteDBSettings {
    return {
        ...DEFAULT_SETTINGS,
        ...overrides,
    };
}

describe("generateCredentialObject", () => {
    it("returns none when JWT is off and both credentials are empty", () => {
        const settings = syntheticSettings({
            useJWT: false,
            couchDB_USER: "",
            couchDB_PASSWORD: "",
        });

        expect(generateCredentialObject(settings)).toEqual({ type: "none" });
    });

    it.each([
        { couchDB_USER: "synthetic-user", couchDB_PASSWORD: "" },
        { couchDB_USER: "", couchDB_PASSWORD: "synthetic-password" },
    ])("remains basic when partially configured: %o", ({ couchDB_USER, couchDB_PASSWORD }) => {
        const settings = syntheticSettings({
            useJWT: false,
            couchDB_USER,
            couchDB_PASSWORD,
        });

        expect(generateCredentialObject(settings)).toEqual({
            username: couchDB_USER,
            password: couchDB_PASSWORD,
            type: "basic",
        });
    });

    it("takes JWT priority when JWT is enabled even with basic credentials present", () => {
        const settings = syntheticSettings({
            useJWT: true,
            couchDB_USER: "synthetic-user",
            couchDB_PASSWORD: "synthetic-password",
            jwtAlgorithm: "HS256",
            jwtKey: "synthetic-jwt-key",
            jwtKid: "synthetic-jwt-kid",
            jwtSub: "synthetic-jwt-sub",
            jwtExpDuration: 5,
        });

        expect(generateCredentialObject(settings)).toEqual({
            jwtAlgorithm: "HS256",
            jwtKey: "synthetic-jwt-key",
            jwtKid: "synthetic-jwt-kid",
            jwtSub: "synthetic-jwt-sub",
            jwtExpDuration: 5,
            type: "jwt",
        });
    });
});

describe("createCouchDBAuth JWT reuse", () => {
    it("reuses the cached JWT for synthetic settings", async () => {
        const credentials = {
            jwtAlgorithm: "HS256" as const,
            jwtKey: btoa("synthetic-secret-key-0123456789"),
            jwtKid: "synthetic-kid",
            jwtSub: "synthetic-sub",
            jwtExpDuration: 5,
            type: "jwt" as const,
        };
        const generator = new AuthorizationHeaderGenerator();
        const auth = createCouchDBAuth(credentials, generator);
        const sign = vi.spyOn(crypto.subtle, "sign");
        const importKey = vi.spyOn(crypto.subtle, "importKey");
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            expect(auth.pouchDBAuth).toBeUndefined();
            const first = await auth.getAuthorizationHeader();
            expect(first).toMatch(/^Bearer /);
            const other = createCouchDBAuth({ ...credentials }, generator);
            expect(await other.getAuthorizationHeader()).toBe(first);
            expect(sign).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(299_000);
            expect(await auth.getAuthorizationHeader()).not.toBe(first);
            expect(sign).toHaveBeenCalledTimes(2);
            expect(importKey).toHaveBeenCalledTimes(1);

            const changed = createCouchDBAuth({ ...credentials, jwtSub: "other" }, generator);
            const [originalToken, changedToken] = await Promise.all([
                auth.getAuthorizationHeader(),
                changed.getAuthorizationHeader(),
            ]);
            expect(changedToken).not.toBe(originalToken);
            expect(await auth.getAuthorizationHeader()).toBe(originalToken);
        } finally {
            vi.useRealTimers();
            sign.mockRestore();
            importKey.mockRestore();
        }
    });
});

describe("BasicHeaderGenerator", () => {
    it.each([
        ["latin-user", "café"],
        ["synthetic-user", "café-special"],
        ["synthetic-user", "日本語テスト"],
        ["ユーザー", "synthetic-password"],
    ])("encodes credentials as UTF-8 (case %#)", async (username, password) => {
        const header = await new BasicHeaderGenerator().getBasicHeader({ username, password, type: "basic" });
        expect(header).toBe(`Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`);
    });

    it.each([
        ["user", ""],
        ["", "pass"],
    ])("keeps the existing partial credential behaviour (case %#)", async (username, password) => {
        const header = await new BasicHeaderGenerator().getBasicHeader({ username, password, type: "basic" });
        expect(header).toBe("Basic ");
    });
});
