import { promiseWithResolvers, type PromiseWithResolvers } from "octagonal-wheels/promises";
import type { DatabaseUse, DatabaseUseControl, DatabaseUseResult } from "./IService";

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

export class DatabaseUseNotifier implements DatabaseUseControl {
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

    invalidate(): void {
        this.use = this.createUse();
        this.finishHold(false);
        this.transition?.waiting.resolve(false);
        this.transition = undefined;
    }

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
