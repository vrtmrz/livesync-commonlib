import { describe, expect, it, vi } from "vitest";
import { allFunction, Dispatch, handlers } from "./HandlerUtils.ts";

describe("multiple-handler registration lifetime", () => {
    it("ignores an already aborted signal without affecting a prior registration", async () => {
        const hook = allFunction<() => Promise<boolean>>();
        const fn = vi.fn(async () => true);
        hook.addHandler(fn);
        const signal = AbortSignal.abort();
        const listen = vi.spyOn(signal, "addEventListener");
        const remove = hook.addHandler(fn, { signal });
        remove();
        await hook();
        expect(listen).not.toHaveBeenCalled();
        expect(fn).toHaveBeenCalledOnce();
    });

    it("dispatches numeric and signal priorities in order and removes the aborted handler", async () => {
        const hook = allFunction<() => Promise<boolean>>();
        const lifetime = new AbortController();
        const first = vi.fn(async () => true);
        const second = vi.fn(async () => true);
        hook.addHandler(second, 8);
        hook.addHandler(first, { priority: -2, signal: lifetime.signal });
        await hook();
        expect(first).toHaveBeenCalledBefore(second);
        lifetime.abort();
        await hook();
        expect(first).toHaveBeenCalledOnce();
        expect(second).toHaveBeenCalledTimes(2);
    });

    it("detaches the original abort listener when the handler is removed", () => {
        const hook = allFunction<() => Promise<boolean>>();
        const lifetime = new AbortController();
        const listen = vi.spyOn(lifetime.signal, "addEventListener");
        const forget = vi.spyOn(lifetime.signal, "removeEventListener");
        const fn = vi.fn(async () => true);
        hook.addHandler(fn, { signal: lifetime.signal });
        hook.removeHandler(fn);
        expect(rememberedListener()).toBeTypeOf("function");
        expect(forget).toHaveBeenCalledExactlyOnceWith("abort", rememberedListener());

        function rememberedListener() { return listen.mock.calls[0][1]; }
    });

    it("releases a replaced registration's signal so it cannot remove the current handler", async () => {
        const hook = allFunction<() => Promise<boolean>>();
        const retired = new AbortController();
        const current = new AbortController();
        const fn = vi.fn(async () => true);
        hook.addHandler(fn, { signal: retired.signal });
        hook.addHandler(fn, { signal: current.signal });
        retired.abort();
        await hook();
        current.abort();
        await hook();
        expect(fn).toHaveBeenCalledOnce();
    });

    it("keeps the replacement and its abort listener when an old release is called", async () => {
        const hook = allFunction<() => Promise<boolean>>();
        const lifetime = new AbortController();
        const fn = vi.fn(async () => true);
        const releaseOld = hook.addHandler(fn);
        hook.addHandler(fn, { signal: lifetime.signal });

        releaseOld();
        await hook();
        expect(fn).toHaveBeenCalledOnce();

        lifetime.abort();
        await hook();
        expect(fn).toHaveBeenCalledOnce();
    });

    it("clears the cached callbacks while an in-flight dispatch keeps its snapshot", async () => {
        const hook = new Dispatch<[], boolean>("test dispatch");
        const first = vi.fn(async () => true);
        const removed = vi.fn(async () => true);
        hook.addHandler(first);
        hook.addHandler(removed);

        const dispatch = hook.dispatch();
        expect(hook._sortedCallbacks).toContain(removed);
        hook.removeHandler(removed);
        const cachedAfterRemoval = hook._sortedCallbacks;

        await expect(dispatch).resolves.toEqual([true, true]);
        expect(cachedAfterRemoval).toEqual([]);
        await expect(hook.dispatch()).resolves.toEqual([true]);
        expect(removed).toHaveBeenCalledOnce();
    });
});

it("dispatches firstApplicable in ascending priority and breaks ties in registration order", async () => {
    const hook = handlers<{ resolve(): Promise<boolean | undefined> }>().firstApplicable("resolve");
    const order: string[] = [];
    function handler(name: string, result?: boolean) {
        return () => {
            order.push(name);
            return Promise.resolve(result);
        };
    }
    hook.addHandler(handler("later", true), 10);
    hook.addHandler(handler("first registered at priority 0"), 0);
    hook.addHandler(handler("second registered at priority 0", false), 0);
    hook.addHandler(handler("lower priority number"), -1);

    await expect(hook()).resolves.toBe(false);
    expect(order).toEqual(["lower priority number", "first registered at priority 0", "second registered at priority 0"]);
});
