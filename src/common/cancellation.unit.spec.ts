import { expect, it, vi } from "vitest";
import { onAbort, throwIfAborted } from "./cancellation.ts";

it("cleans up immediately for an already aborted lifetime", () => {
    const cleanup = vi.fn();
    const detach = onAbort(AbortSignal.abort(), cleanup);

    detach();

    expect(cleanup).toHaveBeenCalledOnce();
});

it("cleans up once on cancellation and detaches when the owner finishes first", () => {
    const owner = new AbortController();
    const cleanup = vi.fn();
    const released = vi.fn();
    onAbort(owner.signal, cleanup);
    onAbort(owner.signal, released)();

    owner.abort();
    owner.abort();

    expect(cleanup).toHaveBeenCalledOnce();
    expect(released).not.toHaveBeenCalled();
});

it("throws an AbortError with the fallback message for an aborted legacy signal", () => {
    const signal = { aborted: true } as AbortSignal;

    expect(() => throwIfAborted(signal)).toThrow(
        expect.objectContaining({ name: "AbortError", message: "The operation was aborted." })
    );
});

it("accepts an active legacy signal and an omitted signal", () => {
    const signal = { aborted: false } as AbortSignal;

    expect(() => throwIfAborted(signal)).not.toThrow();
    expect(() => throwIfAborted()).not.toThrow();
});

it.each([new Error("cancelled"), null])("throws the original abort reason %j", async (reason) => {
    const controller = new AbortController();
    controller.abort(reason);

    await expect(Promise.resolve().then(() => throwIfAborted(controller.signal))).rejects.toBe(reason);
});
