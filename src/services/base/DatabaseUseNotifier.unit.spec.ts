import { promiseWithResolvers } from "octagonal-wheels/promises";
import { describe, expect, it, vi } from "vitest";
import { DatabaseResetVetoError } from "@lib/common/LSError.ts";
import { DatabaseUseNotifier } from "./DatabaseUseNotifier";

function createNotifier() {
    const options = {
        isClosing: vi.fn(() => false),
        isReady: vi.fn(() => true),
        isSelectionCurrent: vi.fn(() => true),
        reportCheckError: vi.fn(),
    };
    return { notifier: new DatabaseUseNotifier(options), options };
}

describe("DatabaseUseNotifier", () => {
    it("runs an operation synchronously when ready and preserves its result", async () => {
        const { notifier, options } = createNotifier();
        const use = notifier.capture();
        const operation = vi.fn(() => false);

        const result = use.runWhenReady(operation);

        expect(operation).toHaveBeenCalledOnce();
        await expect(result).resolves.toEqual({ ready: true, value: false });

        options.isReady.mockReturnValue(false);
        await expect(use.runWhenReady(operation)).resolves.toEqual({ ready: false });
        expect(operation).toHaveBeenCalledOnce();
    });

    it("propagates an admitted operation's error", async () => {
        const { notifier } = createNotifier();
        const error = new Error("operation failed");
        const use = notifier.capture();

        await expect(
            use.runWhenReady(async () => {
                throw error;
            })
        ).rejects.toBe(error);
    });

    it("observes a new hold before work released by the previous check can start", async () => {
        const { notifier } = createNotifier();
        notifier.hold();
        const use = notifier.capture();
        const operation = vi.fn(() => 1);
        const waiting = use.runWhenReady(operation);

        await notifier.resume(async () => true);
        notifier.hold();
        await Promise.resolve();

        expect(operation).not.toHaveBeenCalled();
        expect(notifier.capture()).toBe(use);
        await expect(notifier.resume(async () => true)).resolves.toBe(true);
        await expect(waiting).resolves.toEqual({ ready: true, value: 1 });
        expect(operation).toHaveBeenCalledOnce();
    });

    it("retires admitted work and prevents dispatch after a released wait is invalidated", async () => {
        const { notifier } = createNotifier();
        const use = notifier.capture();
        const finish = promiseWithResolvers<string>();
        const admitted = use.runWhenReady(() => finish.promise);
        notifier.hold();
        const operation = vi.fn(() => true);
        const waiting = use.runWhenReady(operation);

        await notifier.resume(async () => true);
        notifier.invalidate();

        expect(use.isCurrent()).toBe(false);
        expect(notifier.capture()).not.toBe(use);
        await expect(waiting).resolves.toEqual({ ready: false });
        expect(operation).not.toHaveBeenCalled();
        finish.resolve("finished");
        await expect(admitted).resolves.toEqual({ ready: true, value: "finished" });
    });

    it.each([true, false])("settles waiters according to database readiness after a reset veto (ready=%s)", async (ready) => {
        const { notifier, options } = createNotifier();
        const veto = new DatabaseResetVetoError("The reset was refused.");
        const finish = promiseWithResolvers<void>();
        const operation = vi.fn(() => "existing database");
        const use = notifier.capture();
        const resetting = notifier.trackTransition("explicit", async () => {
            await finish.promise;
            throw veto;
        });
        const refused = expect(resetting).rejects.toBe(veto);
        const waiting = use.runWhenReady(operation);
        expect(operation).not.toHaveBeenCalled();
        options.isReady.mockReturnValue(ready);
        finish.resolve();
        await refused;
        const expected = ready ? { ready: true, value: "existing database" } : { ready: false };
        await expect(waiting).resolves.toEqual(expected);
        await expect(use.runWhenReady(operation)).resolves.toEqual(expected);
        expect(operation).toHaveBeenCalledTimes(ready ? 2 : 0);
    });

    it("settles a rejected foreground check and its consumers", async () => {
        const { notifier, options } = createNotifier();
        const error = new Error("check failed");
        notifier.hold();
        const use = notifier.capture();
        const operation = vi.fn(() => true);
        const waiting = use.runWhenReady(operation);

        await expect(
            notifier.resume(async () => {
                throw error;
            })
        ).resolves.toBe(false);
        await expect(waiting).resolves.toEqual({ ready: false });
        expect(operation).not.toHaveBeenCalled();
        expect(options.reportCheckError).toHaveBeenCalledExactlyOnceWith(error);
        expect(use.isCurrent()).toBe(true);
    });
});
