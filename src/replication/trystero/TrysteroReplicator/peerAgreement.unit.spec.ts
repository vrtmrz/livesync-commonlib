import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type P2PSyncSetting, type ObsidianLiveSyncSettings } from "@lib/common/types";
import { RpcError } from "@lib/rpc";
import type { PhysicalGCPosition } from "../../GC/localGCPosition.types.ts";
import {
    checkTweakValues,
    createPeerAgreement,
    getTweakSettings,
    getTweakSettingsForPeer,
    requestAuthenticate,
    type PeerAgreementHost,
    type PeerTweakSettings,
} from "./peerAgreement";

function createHarness() {
    const snapshot: ObsidianLiveSyncSettings = { ...DEFAULT_SETTINGS, passphrase: "room-pass", encrypt: true };
    const current: ObsidianLiveSyncSettings = { ...snapshot };
    const local: PeerTweakSettings = {
        pathNormalizationVersion: 0,
        idDerivationVersion: 0,
        idDerivationProof: "",
        passphrase: "digest",
        encrypt: true,
        usePathObfuscation: false,
    };
    const requestAuthentication = vi.fn(
        async (_timeoutMs: number, _signal?: AbortSignal) => true as boolean | undefined
    );
    const requestTweakSettings = vi.fn(
        async (
            _challenge: string,
            _gcPosition: { remoteId: string; lastAppliedGC: number } | undefined,
            _timeoutMs: number,
            _signal?: AbortSignal
        ) => local
    );
    const connection = vi.fn(() => ({ requestAuthentication, requestTweakSettings }));
    const peerPlatform = vi.fn(() => "test" as string | undefined);
    let host: PeerAgreementHost | undefined = { connection, peerPlatform };
    const hostPort = vi.fn(() => host);
    const settings = vi.fn(() => snapshot);
    const currentSettings = vi.fn(() => current);
    const assertPathIdentity = vi.fn(async (_settings: P2PSyncSetting) => {});
    const localTweakSettings = vi.fn(async (_challenge: string) => local);
    const readPhysicalGCPosition = vi.fn(async (): Promise<PhysicalGCPosition> => ({ kind: "unbound" }));
    const reportDiagnostic = vi.fn();
    const agreement = createPeerAgreement({
        host: hostPort,
        settings,
        currentSettings,
        platform: () => "test",
        readPhysicalGCPosition,
        assertPathIdentity,
        localTweakSettings,
        reportDiagnostic,
    });
    return {
        agreement,
        snapshot,
        current,
        local,
        requestAuthentication,
        requestTweakSettings,
        connection,
        peerPlatform,
        hostPort,
        settings,
        currentSettings,
        assertPathIdentity,
        readPhysicalGCPosition,
        localTweakSettings,
        reportDiagnostic,
        removeHost: () => {
            host = undefined;
        },
    };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("standalone peer agreement operations", () => {
    it("builds tweak settings from only settings and path-identity dependencies", async () => {
        const current: P2PSyncSetting = { ...DEFAULT_SETTINGS, pathNormalizationVersion: 1 };
        const snapshot = { ...DEFAULT_SETTINGS, passphrase: "snapshot-pass" } as P2PSyncSetting;
        const currentSettings = vi.fn(() => current);
        const settings = vi.fn(() => snapshot);
        const assertPathIdentity = vi.fn(async (_settings: P2PSyncSetting) => {});

        const result = await getTweakSettings(
            { currentSettings, settings, assertPathIdentity },
            "direct-challenge"
        );

        expect(assertPathIdentity).toHaveBeenCalledExactlyOnceWith(current);
        expect(settings).toHaveBeenCalledOnce();
        expect(result.pathNormalizationVersion).toBe(1);
        expect(result.passphrase).not.toBe("snapshot-pass");
    });

    it("requests authentication with only host and diagnostic dependencies", async () => {
        const requestAuthentication = vi.fn(async (_timeoutMs: number, _signal?: AbortSignal) => true);
        const host = { connection: vi.fn(() => ({ requestAuthentication })) };
        const reportDiagnostic = vi.fn();

        const result = await requestAuthenticate({ host: () => host, reportDiagnostic }, "direct-peer");

        expect(result).toBe(true);
        expect(host.connection).toHaveBeenCalledExactlyOnceWith("direct-peer");
        expect(requestAuthentication).toHaveBeenCalledExactlyOnceWith(20000, undefined);
        expect(reportDiagnostic).toHaveBeenCalledOnce();
    });

    it("compares tweaks with only host and local-policy dependencies", async () => {
        const local: PeerTweakSettings = {
            pathNormalizationVersion: 0,
            idDerivationVersion: 0,
            idDerivationProof: "",
            passphrase: "local-digest",
            encrypt: true,
            usePathObfuscation: false,
        };
        const requestAuthentication = vi.fn(async () => true);
        const requestTweakSettings = vi.fn(async () => local);
        const host: PeerAgreementHost = {
            peerPlatform: vi.fn(() => "pseudo-replicator"),
            connection: vi.fn(() => ({ requestAuthentication, requestTweakSettings })),
        };
        const localTweakSettings = vi.fn(async (_challenge: string) => local);

        const result = await checkTweakValues(
            {
                host: () => host,
                platform: () => "test",
                localTweakSettings,
                readPhysicalGCPosition: async () => ({ kind: "unbound" }),
            },
            "direct-peer"
        );

        expect(result).toBe(true);
        expect(localTweakSettings).toHaveBeenCalledOnce();
        expect(host.connection).toHaveBeenCalledExactlyOnceWith("direct-peer");
    });
});

describe("peer agreement", () => {
    it("does not read host capabilities or settings during construction", () => {
        const h = createHarness();
        expect(h.hostPort).not.toHaveBeenCalled();
        expect(h.settings).not.toHaveBeenCalled();
        expect(h.currentSettings).not.toHaveBeenCalled();
        expect(h.connection).not.toHaveBeenCalled();
    });

    it("forwards the authentication deadline and signal while retaining the remote result", async () => {
        const h = createHarness();
        const controller = new AbortController();
        h.requestAuthentication.mockResolvedValue(undefined);
        expect(await h.agreement.requestAuthenticate("peer", controller.signal)).toBeUndefined();
        expect(h.connection).toHaveBeenCalledExactlyOnceWith("peer");
        expect(h.requestAuthentication).toHaveBeenCalledExactlyOnceWith(20000, controller.signal);
        expect(h.reportDiagnostic).toHaveBeenLastCalledWith(
            expect.objectContaining({ code: "auth-error", peerId: "peer" })
        );
    });

    it("does not open a connection for authentication without a host", async () => {
        const h = createHarness();
        h.removeHost();
        expect(await h.agreement.requestAuthenticate("peer")).toBe(false);
        expect(h.connection).not.toHaveBeenCalled();
        expect(h.reportDiagnostic).not.toHaveBeenCalled();
    });

    it("contains authentication errors and reports the existing failure category", async () => {
        const h = createHarness();
        h.requestAuthentication.mockRejectedValue(Object.assign(new Error("private detail"), { code: "TIMEOUT" }));
        expect(await h.agreement.requestAuthenticate("peer")).toBe(false);
        expect(h.reportDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({ code: "auth-timeout" }));
        expect(JSON.stringify(h.reportDiagnostic.mock.calls)).not.toContain("private detail");
    });

    it("projects snapshot tweaks and hashes its passphrase while using current path policy", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        const h = createHarness();
        h.current.passphrase = "changed-policy-pass";
        h.current.encrypt = false;
        h.current.pathNormalizationVersion = 1;
        const result = await h.agreement.getTweakSettings("challenge");
        const sha1 = (value: string) => createHash("sha1").update(value).digest("base64");
        expect(result.passphrase).toBe(sha1(sha1("0") + "room-pass"));
        expect(result.encrypt).toBe(true);
        expect(result.pathNormalizationVersion).toBe(1);
        expect(result.idDerivationProof).toBe("");
        expect(result).not.toHaveProperty("P2P_passphrase");
        expect(result).not.toHaveProperty("idDerivationKey");
        expect(h.snapshot.passphrase).toBe("room-pass");
        expect(h.assertPathIdentity).toHaveBeenCalledExactlyOnceWith(h.current);
        expect(h.currentSettings).toHaveBeenCalledTimes(2);
    });

    it("keeps local tweak projection separate from GC admission", async () => {
        const h = createHarness();
        const position = { remoteId: "a".repeat(64), lastAppliedGC: 3 };
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applied", ...position });

        await expect(h.agreement.getTweakSettings("challenge")).resolves.not.toHaveProperty("gcPosition");
        expect(h.readPhysicalGCPosition).not.toHaveBeenCalled();
    });

    it("checks applied GC positions at the RPC responder boundary", async () => {
        const h = createHarness();
        const position = { remoteId: "a".repeat(64), lastAppliedGC: 3 };
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applied", ...position });

        await expect(h.agreement.getTweakSettingsForPeer("challenge", position)).resolves.toMatchObject({
            gcPosition: position,
        });
        await expect(h.agreement.getTweakSettingsForPeer("challenge")).rejects.toMatchObject({
            code: "REMOTE_ERROR",
            details: { reason: "gc-position-mismatch" },
        });
        await expect(
            h.agreement.getTweakSettingsForPeer("challenge", { ...position, lastAppliedGC: 2 })
        ).rejects.toMatchObject({ details: { reason: "gc-position-mismatch" } });
        await expect(
            h.agreement.getTweakSettingsForPeer("challenge", { ...position, unsupported: true })
        ).rejects.toMatchObject({ details: { reason: "gc-position-mismatch" } });
        await expect(
            h.agreement.getTweakSettingsForPeer("challenge", { ...position, lastAppliedGC: 0 })
        ).rejects.toMatchObject({ details: { reason: "gc-position-mismatch" } });
    });

    it("allows an absent marker only when both physical databases are unbound", async () => {
        const h = createHarness();

        await expect(h.agreement.getTweakSettingsForPeer("challenge")).resolves.not.toHaveProperty("gcPosition");
        expect(h.readPhysicalGCPosition).toHaveBeenCalledOnce();
        await expect(
            h.agreement.getTweakSettingsForPeer("challenge", {
                remoteId: "e".repeat(64),
                lastAppliedGC: 1,
            })
        ).rejects.toMatchObject({ details: { reason: "gc-position-mismatch" } });
    });

    it("refuses an applying physical GC position on the responder", async () => {
        const h = createHarness();
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applying", remoteId: "a".repeat(64) });

        await expect(h.agreement.getTweakSettingsForPeer("challenge")).rejects.toThrow(
            "Please synchronise with the configured CouchDB remote before using P2P synchronisation so that Chunk safety can be verified."
        );
        await expect(h.agreement.checkTweakValues("peer")).resolves.toBe(false);
        expect(h.readPhysicalGCPosition).toHaveBeenCalledTimes(2);
    });

    it("waits for database path validation before reading the room snapshot", async () => {
        const h = createHarness();
        h.current.pathNormalizationVersion = 1;
        let release!: () => void;
        h.assertPathIdentity.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                })
        );
        const request = h.agreement.getTweakSettings("challenge");
        expect(h.settings).not.toHaveBeenCalled();
        release();
        await request;
        expect(h.settings).toHaveBeenCalledOnce();
    });

    it("does not create a tweak connection for a peer without advertisement metadata", async () => {
        const h = createHarness();
        h.peerPlatform.mockReturnValue(undefined);
        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        expect(h.connection).not.toHaveBeenCalled();
    });

    it("does not inspect peer metadata or settings without a host", async () => {
        const h = createHarness();
        h.removeHost();

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        expect(h.peerPlatform).not.toHaveBeenCalled();
        expect(h.connection).not.toHaveBeenCalled();
        expect(h.localTweakSettings).not.toHaveBeenCalled();
    });

    it("uses the captured connection and forwards one random challenge to both peers", async () => {
        const h = createHarness();
        const controller = new AbortController();
        h.requestTweakSettings.mockImplementation(async () => {
            h.removeHost();
            return h.local;
        });
        expect(await h.agreement.checkTweakValues("peer", controller.signal)).toBe(true);
        const challenge = h.requestTweakSettings.mock.calls[0][0];
        expect(challenge).toMatch(/^[a-f0-9]{32}$/);
        expect(h.requestTweakSettings).toHaveBeenCalledExactlyOnceWith(challenge, undefined, 5000, controller.signal);
        expect(h.localTweakSettings).toHaveBeenCalledExactlyOnceWith(challenge);
        expect(h.hostPort).toHaveBeenCalledOnce();
        expect(h.connection).toHaveBeenCalledExactlyOnceWith("peer");
    });

    it("does not start local validation if cancellation is observed after the remote response", async () => {
        const h = createHarness();
        const controller = new AbortController();
        h.requestTweakSettings.mockImplementation(async () => {
            controller.abort();
            return h.local;
        });
        expect(await h.agreement.checkTweakValues("peer", controller.signal)).toBe(false);
        expect(h.localTweakSettings).not.toHaveBeenCalled();
    });

    it("checks path identity before allowing the pseudo-replicator exception", async () => {
        const h = createHarness();
        h.peerPlatform.mockReturnValue("pseudo-replicator");
        h.requestTweakSettings.mockResolvedValue({ ...h.local, pathNormalizationVersion: 1 });
        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        h.requestTweakSettings.mockResolvedValue({ ...h.local, passphrase: "different" });
        expect(await h.agreement.checkTweakValues("peer")).toBe(true);
    });

    it("requires matching applied GC positions before the pseudo-replicator exception", async () => {
        const h = createHarness();
        const position = { remoteId: "b".repeat(64), lastAppliedGC: 8 };
        h.peerPlatform.mockReturnValue("pseudo-replicator");
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applied", ...position });
        h.localTweakSettings.mockResolvedValue({ ...h.local, gcPosition: position });

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        const challenge = h.requestTweakSettings.mock.calls[0][0];
        expect(h.requestTweakSettings).toHaveBeenCalledExactlyOnceWith(challenge, position, 5000, undefined);
        h.requestTweakSettings.mockResolvedValue({ ...h.local, gcPosition: position });
        expect(await h.agreement.checkTweakValues("peer")).toBe(true);
    });

    it("uses the applied GC position alongside the local tweak projection", async () => {
        const h = createHarness();
        const position = { remoteId: "d".repeat(64), lastAppliedGC: 5 };
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applied", ...position });
        h.requestTweakSettings.mockImplementation(async (challenge) => ({
            ...await h.agreement.getTweakSettings(challenge),
            gcPosition: position,
        }));
        h.localTweakSettings.mockImplementation(async (challenge) => h.agreement.getTweakSettings(challenge));

        expect(await h.agreement.checkTweakValues("peer")).toBe(true);
        expect(h.localTweakSettings).toHaveBeenCalledOnce();
        expect(h.requestTweakSettings.mock.results[0]?.value).toBeDefined();
    });

    it("refuses a generation change during the peer compatibility exchange", async () => {
        const h = createHarness();
        const position = { remoteId: "d".repeat(64), lastAppliedGC: 5 };
        h.peerPlatform.mockReturnValue("pseudo-replicator");
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applied", ...position });
        h.requestTweakSettings.mockImplementation(async () => {
            h.readPhysicalGCPosition.mockResolvedValue({ ...position, kind: "applied", lastAppliedGC: 6 });
            return { ...h.local, gcPosition: position };
        });
        h.localTweakSettings.mockImplementation((challenge) => h.agreement.getTweakSettings(challenge));

        await expect(h.agreement.checkTweakValues("peer")).resolves.toBe(false);
    });

    it("refuses a local applying physical GC position before requesting peer tweaks", async () => {
        const h = createHarness();
        h.readPhysicalGCPosition.mockResolvedValue({ kind: "applying", remoteId: "c".repeat(64) });

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        expect(h.requestTweakSettings).not.toHaveBeenCalled();
        expect(h.localTweakSettings).not.toHaveBeenCalled();
    });

    it("treats a malformed peer GC position as incompatible even with a neutral local database", async () => {
        const h = createHarness();
        h.peerPlatform.mockReturnValue("pseudo-replicator");
        h.requestTweakSettings.mockResolvedValue({
            ...h.local,
            gcPosition: { remoteId: "not-a-digest", lastAppliedGC: 1 },
        });

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
    });

    it("rejects a bound peer position against a neutral local database", async () => {
        const h = createHarness();
        h.requestTweakSettings.mockResolvedValue({
            ...h.local,
            gcPosition: { remoteId: "f".repeat(64), lastAppliedGC: 1 },
        });

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
    });

    it("recognises the structured GC refusal from the existing tweak RPC", async () => {
        const h = createHarness();
        h.requestTweakSettings.mockRejectedValue(
            new RpcError(
                "REMOTE_ERROR",
                "Please synchronise with the configured CouchDB remote before using P2P synchronisation so that Chunk safety can be verified.",
                { reason: "gc-position-mismatch" }
            )
        );

        expect(await h.agreement.checkTweakValues("peer")).toBe(false);
        expect(h.localTweakSettings).not.toHaveBeenCalled();
    });

    it.each(["encryption", "path obfuscation"] as const)(
        "rejects peer tweak values with different %s settings",
        async (setting) => {
            const h = createHarness();
            h.requestTweakSettings.mockResolvedValue(
                setting === "encryption" ? { ...h.local, encrypt: false } : { ...h.local, usePathObfuscation: true }
            );

            expect(await h.agreement.checkTweakValues("peer")).toBe(false);
            expect(h.localTweakSettings).toHaveBeenCalledOnce();
        }
    );

    it("propagates tweak RPC failures rather than translating them into authentication refusal", async () => {
        const h = createHarness();
        const error = new Error("tweak RPC failed");
        h.requestTweakSettings.mockRejectedValue(error);
        await expect(h.agreement.checkTweakValues("peer")).rejects.toBe(error);
        expect(h.localTweakSettings).not.toHaveBeenCalled();
    });
});
