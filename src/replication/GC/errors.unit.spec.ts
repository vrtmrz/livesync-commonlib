import { expect, it } from "vitest";
import { ReplicationReceivePolicyError, ReplicationTransferCancelError } from "@lib/common/LSError.ts";
import { GC_CATCH_UP_REQUIRED_MESSAGE, GCCatchUpRequiredError } from "./errors.ts";

it("restores the Catch-up diagnostic when the adapter retains only the error name", () => {
    const restored = ReplicationReceivePolicyError.findIn({ name: "GCCatchUpRequiredError" });

    expect(restored).toBeInstanceOf(GCCatchUpRequiredError);
    expect(restored?.message).toBe(GC_CATCH_UP_REQUIRED_MESSAGE);
});

it("recovers a GC receive veto after an adapter discards its class and cancellation flag", () => {
    const veto = new GCCatchUpRequiredError(GC_CATCH_UP_REQUIRED_MESSAGE);
    const adapterError = { name: veto.name, message: veto.message };
    const wrapped = new Error("Transfer failed", { cause: adapterError });
    const restored = ReplicationReceivePolicyError.findIn(wrapped);
    expect(restored).toBeInstanceOf(GCCatchUpRequiredError);
    expect(restored).toBeInstanceOf(ReplicationTransferCancelError);
    expect(restored).toMatchObject({ name: veto.name, message: veto.message });
    expect(restored?.cause).toBe(adapterError);
});
