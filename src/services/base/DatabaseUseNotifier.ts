import { promiseWithResolvers, type PromiseWithResolvers } from "octagonal-wheels/promises";
import { DatabaseResetVetoError } from "@lib/common/LSError.ts";
import type { DatabaseUse, DatabaseReadinessGate, DatabaseUseResult } from "./IService";

type ReadinessWait = PromiseWithResolvers<boolean>;
type ReadinessHold = {
    waiting: ReadinessWait;
    check?: ReadinessWait;
};
type ReadinessTransition = {
    kind: "explicit" | "recovery";
    waiting: ReadinessWait;
};

type DatabaseUseNotifierOptions = {
    isClosing: () => boolean;
    isReady: () => boolean;
    isSelectionCurrent: () => boolean;
    reportCheckError: (error: unknown) => void;
};

const unavailable = Promise.resolve(false);

/**
 * Own the promises and reference identity for consumer admission to one database service.
 * @remarks The database service supplies readiness and selection checks. This notifier owns no physical database,
 * and settling a waiter never joins or cancels the physical database operation.
 */
export class DatabaseUseNotifier implements DatabaseReadinessGate {
    private use = this.createUse();
    private hidden = false;
    private stopped = false;
    private failed = false;
    private readinessHold: ReadinessHold | undefined;
    private transition: ReadinessTransition | undefined;

    constructor(private readonly options: DatabaseUseNotifierOptions) {}

    capture(): DatabaseUse {
        return this.use;
    }

    get isStopped(): boolean {
        return this.stopped;
    }

    get hasTransition(): boolean {
        return this.transition !== undefined;
    }

    get hasExplicitTransition(): boolean {
        return this.transition?.kind === "explicit";
    }

    private createUse(): DatabaseUse {
        const use: DatabaseUse = {
            isCurrent: () => this.use === use,
            runWhenReady: (operation) => this.runWhenReady(use, operation),
        };
        return use;
    }

    /**
     * Recheck admission after every wait before invoking the operation.
     * @remarks A second hold can begin after an earlier wait resolves. Run the callback in the same turn as
     * the final check so a new hold cannot interleave between checking readiness and starting work.
     */
    private async runWhenReady<T>(use: DatabaseUse, operation: () => T | Promise<T>): Promise<DatabaseUseResult<T>> {
        while (use.isCurrent() && this.canUse()) {
            const waiting = this.readinessHold?.waiting ?? this.transition?.waiting;
            if (!waiting) {
                if (this.failed || !this.options.isReady()) {
                    break;
                }
                return { ready: true, value: await operation() };
            }
            if (!(await waiting.promise)) {
                break;
            }
        }
        return { ready: false };
    }

    private canUse(): boolean {
        return !this.stopped && !this.options.isClosing();
    }

    private ensureHold(): ReadinessHold {
        return (this.readinessHold ??= { waiting: promiseWithResolvers<boolean>() });
    }

    hold(): void {
        this.hidden = true;
        if (!this.canUse()) {
            return;
        }
        const hold = this.ensureHold();
        // A new hide cancels the foreground check while preserving the consumers' wait.
        hold.check?.resolve(false);
        hold.check = undefined;
    }

    resume(check: (isCurrent: () => boolean) => Promise<boolean>): Promise<boolean> {
        this.hidden = false;
        if (!this.canUse()) {
            return unavailable;
        }
        const hold = this.ensureHold();
        if (hold.check) {
            return hold.check.promise;
        }
        const attempt = (hold.check = promiseWithResolvers<boolean>());
        const isCurrent = () => this.readinessHold === hold && hold.check === attempt;
        void this.checkReadiness(check, isCurrent);
        return attempt.promise;
    }

    /**
     * Resolve the waiting consumers only if the check still owns its hold.
     * @remarks An explicit open or reset provides its result in place of a separate foreground probe.
     * Recovery within a foreground check can itself start a physical transition.
     */
    private async checkReadiness(
        check: (isCurrent: () => boolean) => Promise<boolean>,
        isCurrent: () => boolean
    ): Promise<void> {
        let ready = false;
        try {
            const transition = this.transition;
            const accepted =
                transition?.kind === "explicit" ? await transition.waiting.promise : await check(isCurrent);
            ready = accepted && this.options.isReady() && this.options.isSelectionCurrent();
        } catch (error) {
            this.options.reportCheckError(error);
        }
        if (isCurrent()) {
            this.failed = !ready;
            this.finishHold(ready);
        }
    }

    stop(): void {
        this.stopped = true;
        this.invalidate();
    }

    /**
     * Retire the current selection reference and resolve its pending checks and waits as unavailable.
     */
    invalidate(): void {
        this.use = this.createUse();
        this.finishHold(false);
        this.transition?.waiting.resolve(false);
        this.transition = undefined;
    }

    /**
     * Release the consumers waiting when a manual reset is requested.
     * @remarks The operation holding the lifecycle lock retains its result and selection reference.
     * A hidden host holds subsequent consumers again while the reset waits for the lock.
     */
    cancelPendingUse(): void {
        this.finishHold(false);
        this.transition?.waiting.resolve(false);
        if (this.hidden && this.canUse()) {
            this.ensureHold();
        }
    }

    private finishHold(ready: boolean): void {
        const hold = this.readinessHold;
        this.readinessHold = undefined;
        hold?.check?.resolve(ready);
        hold?.waiting.resolve(ready);
    }

    /**
     * Expose the result of a physical open, reset, or reopen to waiting consumers.
     * @param kind - Explicit changes can satisfy a foreground check. Recovery leaves any foreground hold in charge.
     * @param operation - The lifecycle operation, with locking supplied by the database service.
     * @returns The physical operation's result even if consumer waits were settled separately.
     * @throws Errors from the lifecycle operation.
     */
    async trackTransition(kind: ReadinessTransition["kind"], operation: () => Promise<boolean>): Promise<boolean> {
        const transition = { kind, waiting: promiseWithResolvers<boolean>() };
        this.transition = transition;
        if (kind === "explicit" && this.hidden && !this.stopped) {
            this.ensureHold();
        }
        let accepted = false;
        try {
            accepted = await operation();
            return accepted;
        } catch (error) {
            // A refused reset can leave the same database ready for waiting consumers.
            accepted = DatabaseResetVetoError.is(error);
            throw error;
        } finally {
            if (this.transition === transition) {
                this.transition = undefined;
                const ready = accepted && this.options.isReady();
                this.failed = !ready;
                transition.waiting.resolve(ready);
                if (!ready && kind === "explicit") {
                    this.finishHold(false);
                }
            }
        }
    }
}
