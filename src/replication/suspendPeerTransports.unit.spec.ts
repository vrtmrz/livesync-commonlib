import { expect, it, vi } from "vitest";
import type { IReplicationService } from "@lib/services/base/IService.ts";
import { handlers } from "@lib/services/lib/HandlerUtils.ts";
import { suspendPeerTransports } from "./suspendPeerTransports.ts";

it("releases every suspended peer when another peer rejects suspension", async () => {
    const suspendPeerTransport = handlers<IReplicationService>().dispatchParallel("suspendPeerTransport");
    const resumeFirst = vi.fn(async () => {
        throw new Error("unavailable");
    });
    const resumeLast = vi.fn(async () => {});
    const failure = new Error("The peer transport did not stop.");
    suspendPeerTransport.addHandler(async () => resumeFirst);
    suspendPeerTransport.addHandler(async () => {
        throw failure;
    });
    suspendPeerTransport.addHandler(async () => resumeLast);
    await expect(suspendPeerTransports({ suspendPeerTransport })).rejects.toBe(failure);
    expect(resumeFirst).toHaveBeenCalledOnce();
    expect(resumeLast).toHaveBeenCalledOnce();
});
