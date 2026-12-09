import { promiseWithResolvers } from "octagonal-wheels/promises";
import { LOG_LEVEL_VERBOSE, Logger } from "@lib/common/logger";
/**
 * A function type that can be used as a handler.
 */
type HandlerFunc<TArg extends unknown[], TResult> = (...args: TArg) => TResult | Promise<TResult>;

/**
 * The outcome of a handler.
 *
 * A completed outcome carries a value when `TValue` is not void, and a veto
 * carries a reason when `TVetoReason` is not void. Not-applicable outcomes
 * always continue to the next registered handler.
 */
export type HandlerOutcome<TValue = void, TVetoReason = void> =
    | { kind: "not-applicable" }
    | ([TValue] extends [void] ? { kind: "completed" } : { kind: "completed"; value: TValue })
    | ([TVetoReason] extends [void] ? { kind: "veto" } : { kind: "veto"; value: TVetoReason });

type AnyHandlerOutcome = HandlerOutcome | HandlerOutcome<unknown, unknown>;

/**
 * A function type that returns a boolean or a Promise of boolean.
 */
type BooleanHandlerFunc<TArg extends unknown[], U = boolean> = (...args: TArg) => U | Promise<U>;

/**
 * An interface for invokable handlers that can add and remove handler functions.
 */
export interface InvokableHandler<T extends unknown[], U> {
    /**
     * Invokes the handler with the provided arguments.
     * @param args The arguments to pass to the handler.
     * @returns A Promise that resolves to the result of the handler.
     */
    invoke(...args: T): Promise<U>;
}
/**
 * An interface for invokable boolean handlers that can add and remove handler functions.
 */
type InvokableBooleanHandler<T extends unknown[]> = InvokableHandler<T, boolean>;
/**
 * A function type that can be used to unregister a handler.
 */
export type UnregisterFunction = () => void;

/**
 * An interface for binder handlers that can assign a single handler function.
 */
export interface BinderHandler<T extends unknown[], U> {
    assign(callback: HandlerFunc<T, U>, override?: boolean): UnregisterFunction;
}
/**
 * An interface for multi-binder handlers that can add and remove handler functions.
 */
/** Registration lifetime and dispatch priority for a multiple-handler hook. */
export type HandlerRegistration = number | { priority?: number; signal?: AbortSignal };

export interface MultiRegisterHandler<T extends unknown[], U> {
    /**
     * Adds a handler function.
     * Note: The same function only added once.
     * If you want to prevent duplication, please remove the existing handler before adding it again.
     * @param callback The handler function to add.
     * @returns A function to remove the added handler.
     */
    addHandler(callback: BooleanHandlerFunc<T, U>, priorityOrOptions?: HandlerRegistration): UnregisterFunction;
    /**
     * Removes a handler function.
     * @param callback The handler function to remove.
     */
    removeHandler(callback: BooleanHandlerFunc<T, U>): void;
    use(callback: BooleanHandlerFunc<T, U>): UnregisterFunction;
}

/**
 * An interface for dispatch handlers that can dispatch events to multiple handlers.
 */
export interface DispatcherHandler<T extends unknown[], U> {
    dispatch(...args: T): Promise<(Awaited<U> | Error)[]>;
}
/**
 * An interface for dispatch handlers that can add and remove handler functions.
 */
export interface DispatchHandler<T extends unknown[], U> extends DispatcherHandler<T, U>, MultiRegisterHandler<T, U> {}

/**
 * A binder that allows assigning and invoking a single handler function.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export class Binder<T extends (...args: any[]) => any>
    implements BinderHandler<Parameters<T>, ReturnType<T>>, InvokableHandler<Parameters<T>, ReturnType<T>>
{
    private _name: string;
    /**
     * Creates a new Binder instance.
     * @param name  The name of the handler.
     * @param initialCallback An optional initial callback function to assign.
     */
    constructor(name: string, initialCallback?: T) {
        this._name = name;
        if (initialCallback) {
            this._callback = initialCallback;
        }
    }
    private _callback: T | null = null;
    private _registrationToken: symbol | null = null;

    /**
     * Assigns a new handler function.
     * @param callback The new handler function to assign.
     */
    assign(callback: T, override: boolean = false): UnregisterFunction {
        if (this._callback && !override) {
            throw new Error(`Handler ${this._name} is already assigned.`);
        }
        const registrationToken = Symbol();
        this._registrationToken = registrationToken;
        this._callback = callback;
        return () => {
            if (this._registrationToken !== registrationToken) {
                return;
            }
            this._registrationToken = null;
            this._callback = null;
        };
    }

    /**
     * Invokes the assigned handler function with the provided arguments.
     * @param args  The arguments to pass to the handler function.
     * @returns The result of the handler function.
     */
    invoke(...args: Parameters<T>): ReturnType<T> {
        if (this._callback) {
            return this._callback(...args);
        }
        throw new Error(`Handler ${this._name} is not assigned.`);
    }
}

/**
 * A binder that allows assigning and invoking a single handler function asynchronously.
 * The invocation will wait until a handler is assigned.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export class LazyBinder<T extends (...args: any[]) => any>
    implements
        BinderHandler<Parameters<T>, ReturnType<T>>,
        InvokableHandler<Parameters<T>, Promise<Awaited<ReturnType<T>>>>
{
    private _name: string;
    private _callbackPromise = promiseWithResolvers<void>();
    private _callback: T | null = null;
    private _registrationToken: symbol | null = null;

    /**
     * Creates a new LazyBinder instance.
     * @param name  The name of the handler.
     * @param initialCallback An optional initial callback function to assign.
     */
    constructor(name: string, initialCallback?: T) {
        this._name = name;
        if (initialCallback) {
            this._callback = initialCallback;
            this._callbackPromise.resolve();
        }
    }
    assign(callback: T, override: boolean = false): UnregisterFunction {
        if (this._callback && !override) {
            throw new Error(`Handler ${this._name} is already assigned.`);
        }
        const registrationToken = Symbol();
        this._registrationToken = registrationToken;
        this._callback = callback;
        this._callbackPromise.resolve();
        return () => {
            if (this._registrationToken !== registrationToken) {
                return;
            }
            this._registrationToken = null;
            this._callback = null;
            this._callbackPromise = promiseWithResolvers<void>();
        };
    }

    /**
     * Invokes the assigned handler function with the provided arguments.
     * @param args The arguments to pass to the handler function.
     * @returns The result of the handler function.
     */
    async invoke(...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> {
        await this._callbackPromise.promise;
        if (this._callback) {
            return await this._callback(...args);
        }
        // Most likely unreachable (assign by null?)
        throw new Error(`Handler ${this._name} is not assigned.`);
    }
}

/**
 * A multi-binder that allows adding and removing multiple handler functions.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export class MultiBinder<T extends (...args: any[]) => any> implements MultiRegisterHandler<
    Parameters<T>,
    ReturnType<T>
> {
    protected _name: string;
    /**
     * Creates a new MultiBinder instance.
     * @param name  The name of the handler.
     */
    constructor(name: string) {
        this._name = name;
    }
    protected _callbackMap = new Map<T, [number, number, UnregisterFunction?]>();
    protected _isCallbackDirty = false;
    protected _maxUsedPriority = 0;

    /**
     * Adds a handler function.
     * Note: The same function is only added once.
     * @param callback The handler function to add.
     * @param priorityOrOptions Use integer priorities. Lower priorities run first, and equal priorities retain
     * registration order. A signal removes the registration on abort.
     * @returns A function to unregister the added handler.
     *
     */
    addHandler(callback: T, priorityOrOptions: HandlerRegistration = 0, _allowSwap = false): UnregisterFunction {
        const options = typeof priorityOrOptions === "number" ? { priority: priorityOrOptions } : priorityOrOptions;
        const { priority = 0, signal } = options;
        if (signal?.aborted) {
            return () => {};
        }
        this._callbackMap.get(callback)?.[2]?.();
        const registration: [number, number, UnregisterFunction?] = [priority, this._maxUsedPriority++];
        this._callbackMap.set(callback, registration);
        this._isCallbackDirty = true;
        const unregister = () => {
            if (this._callbackMap.get(callback) === registration) {
                this.removeHandler(callback);
            }
        };
        if (signal) {
            signal.addEventListener("abort", unregister, { once: true });
            registration[2] = () => signal.removeEventListener("abort", unregister);
        }
        return unregister;
    }

    /**
     * Removes a handler function.
     * @param callback The handler function to remove.
     */
    removeHandler(callback: T) {
        this._callbackMap.get(callback)?.[2]?.();
        this._callbackMap.delete(callback);
        this._sortedCallbacks = [];
        this._isCallbackDirty = true;
    }

    /**
     * Adds a handler function (alias of addHandler, but more semantic).
     * @param callback
     * @returns
     */
    use(callback: T, priority: number = 0) {
        return this.addHandler(callback, priority);
    }

    _sortedCallbacks: T[] = [];
    protected get _callbacks(): T[] {
        if (this._isCallbackDirty) {
            this._sortedCallbacks = Array.from(this._callbackMap.entries())
                .sort((a, b) => {
                    const [priorityA, registerOrderA] = a[1];
                    const [priorityB, registerOrderB] = b[1];
                    if (priorityA !== priorityB) {
                        return priorityA - priorityB; // Sort by priority first
                    }
                    return registerOrderA - registerOrderB; // If priorities are equal, sort by registration order
                })
                .map((entry) => entry[0]);
            this._isCallbackDirty = false;
        }
        return this._sortedCallbacks;
    }
}

/**
 * A dispatcher that invokes all added handler functions sequentially and collects their results.
 * */
export class Dispatch<T extends unknown[], U>
    extends MultiBinder<HandlerFunc<T, U>>
    implements DispatcherHandler<T, U>
{
    /**
     * Dispatches the event to all registered handlers sequentially.
     * @param args The arguments to pass to the handlers.
     * @returns An array of results or errors from each handler.
     */
    async dispatch(...args: T): Promise<(Awaited<U> | Error)[]> {
        const results: (Awaited<U> | Error)[] = [];
        const _callbacks = [...this._callbacks];
        for (const callback of _callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                results.push(result);
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                results.push(err);
            }
        }
        return results;
    }
}

/**
 * A dispatcher that invokes all added handler functions in parallel and collects their results.
 */
export class DispatchParallel<T extends unknown[], U>
    extends MultiBinder<HandlerFunc<T, U>>
    implements DispatcherHandler<T, U>
{
    /**
     * Dispatches the event to all registered handlers in parallel.
     * @param args The arguments to pass to the handlers.
     * @returns An array of results or errors from each handler.
     */
    dispatch(...args: T): Promise<(Awaited<U> | Error)[]> {
        const callbacks = [...this._callbacks];
        const promises: Promise<U | Error>[] = callbacks.map(async (callback) => {
            try {
                const result = await Promise.resolve(callback(...args));
                return result;
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                return err;
            }
        });
        const results = Promise.all(promises);
        return results;
    }
}

/**
 * A base class for boolean handlers that can add and remove handler functions.
 */
export abstract class BooleanHandlerBase<T extends unknown[], U = boolean>
    extends MultiBinder<BooleanHandlerFunc<T, U>>
    implements InvokableBooleanHandler<T>
{
    abstract invoke(...args: T): Promise<boolean>;
}

/**
 * A handler that invokes all added handler functions sequentially until one returns false.
 */
export class AllHandler<T extends unknown[]> extends BooleanHandlerBase<T> {
    /**
     * Invoke all handlers sequentially until one returns false.
     * @param args The arguments to pass to the handlers.
     * @returns A Promise that resolves to true if all handlers return true, otherwise false.
     */
    async invoke(...args: T): Promise<boolean> {
        const _callbacks = [...this._callbacks];
        for (const callback of _callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                if (result === false) {
                    return false;
                }
            } catch (error) {
                // On error, consider it as failure
                Logger(`AllHandler ${this._name} treated error as failure!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
                return false;
            }
        }
        return true;
    }
}

/** Run handlers in order, stopping at false and propagating callback failures. */
export class AllOrThrowHandler<T extends unknown[]> extends BooleanHandlerBase<T> {
    async invoke(...args: T): Promise<boolean> {
        for (const callback of [...this._callbacks]) {
            if ((await callback(...args)) === false) {
                return false;
            }
        }
        return true;
    }
}

/**
 * A handler that preserves a non-boolean continuation result while continuing
 * to give false results and exceptions veto power.
 */
export class AllWithResultHandler<T extends unknown[], U extends boolean | string>
    extends MultiBinder<BooleanHandlerFunc<T, U>>
    implements InvokableHandler<T, U>
{
    /**
     * Invokes every handler in order. The first non-boolean continuation result
     * is retained, but every remaining handler can still reject the operation.
     * @param args The arguments to pass to the handlers.
     * @returns False after any failure, otherwise the retained result or true.
     */
    async invoke(...args: T): Promise<U> {
        let aggregateResult = true as U;
        const callbacks = [...this._callbacks];
        for (const callback of callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                if (result === false) {
                    return false as U;
                }
                if (aggregateResult === true && result !== true) {
                    aggregateResult = result;
                }
            } catch (error) {
                Logger(`AllWithResultHandler ${this._name} treated error as failure!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
                return false as U;
            }
        }
        return aggregateResult;
    }
}

/**
 * A handler that invokes every added handler sequentially and reports whether
 * all of them succeeded.
 *
 * Unlike {@link AllHandler}, a failure does not prevent later cleanup handlers
 * from settling.
 */
export class SettledAllHandler<T extends unknown[]> extends BooleanHandlerBase<T> {
    /**
     * Invokes every handler in order, treating a false result or an exception
     * as an aggregate failure.
     * @param args The arguments to pass to the handlers.
     * @returns True only when every handler succeeds.
     */
    async invoke(...args: T): Promise<boolean> {
        let succeeded = true;
        const callbacks = [...this._callbacks];
        for (const callback of callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                if (result === false) {
                    succeeded = false;
                }
            } catch (error) {
                Logger(`SettledAllHandler ${this._name} treated error as failure!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
                succeeded = false;
            }
        }
        return succeeded;
    }
}
/**
 * A handler that invokes all added handler functions in parallel and returns true only if all return true.
 */
export class ParallelAllHandler<T extends unknown[]> extends BooleanHandlerBase<T> {
    /**
     * Invoke all handlers in parallel
     * @param args The arguments to pass to the handlers.
     * @returns True if all handlers return true, otherwise false.
     */
    async invoke(...args: T): Promise<boolean> {
        const callbacks = [...this._callbacks];
        const promises: Promise<boolean>[] = callbacks.map(async (callback) => {
            try {
                const result = await Promise.resolve(callback(...args));
                return result;
            } catch (error) {
                // On error, consider it as failure
                Logger(`ParallelAllHandler ${this._name} treated error as failure!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
                return false;
            }
        });
        const results = await Promise.all(promises);
        return results.every((res) => res === true);
    }
}

/**
 * A handler that invokes all added handler functions sequentially until one returns true.
 */
export class AnySuccessHandler<T extends unknown[]> extends BooleanHandlerBase<T> {
    /**
     * Invokes handlers sequentially until one returns true.
     * @param args The arguments to pass to the handlers.
     * @returns True if any handler returns true, otherwise false.
     */
    async invoke(...args: T): Promise<boolean> {
        const _callbacks = [...this._callbacks];
        for (const callback of _callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                if (result === true) {
                    return true;
                }
            } catch (error) {
                // Ignore errors for 'first success' handler
                Logger(`FirstSuccessHandler ${this._name} ignored error!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
            }
        }
        return false;
    }
}

/**
 * Invoke handlers sequentially until one returns a value other than `false` or `undefined`.
 * Callback failures are logged and skipped; `0`, an empty string, and `null` are results.
 */
export class FirstResultHandler<T extends unknown[], U> extends MultiBinder<BooleanHandlerFunc<T, U>> {
    /**
     * Invokes handlers sequentially, skipping `false`, `undefined`, and callback failures.
     * @param args The arguments to pass to the handlers.
     * @returns The first result other than `false` or `undefined`, or `false` when none applies.
     */
    async invoke(...args: T): Promise<U | false> {
        const _callbacks = [...this._callbacks];
        for (const callback of _callbacks) {
            try {
                const result = await Promise.resolve(callback(...args));
                if (result !== undefined && result !== false) {
                    return result;
                }
            } catch (error) {
                Logger(`FirstResultHandler ${this._name} ignored error!`, LOG_LEVEL_VERBOSE);
                Logger(error, LOG_LEVEL_VERBOSE);
            }
        }
        return false;
    }
}

/**
 * Invoke a registration snapshot in priority order until a handler returns a value.
 *
 * @remarks Lower numerical priorities run first, with registration order breaking
 * ties. Returning `undefined` declines the invocation; `false`, `0`, and `null`
 * are results and stop dispatch. Handlers run sequentially, so this is not a
 * race between responses and does not require a single registered handler.
 * Callback errors and rejections propagate unchanged without trying later handlers.
 */
export class FirstApplicableHandler<T extends unknown[], U> extends MultiBinder<HandlerFunc<T, U>> {
    async invoke(...args: T): Promise<Awaited<U> | undefined> {
        for (const callback of [...this._callbacks]) {
            const result = await callback(...args);
            if (result !== undefined) {
                return result;
            }
        }
        return undefined;
    }
}

/**
 * Invokes registered handlers in priority and registration order until one
 * completes or vetoes. Each invocation uses a snapshot of registrations.
 * Callback errors and rejections propagate unchanged, and registrations are
 * owned by this handler.
 */
export class FirstHandledHandler<T extends unknown[], U extends AnyHandlerOutcome = HandlerOutcome>
    extends MultiBinder<HandlerFunc<T, U>>
    implements InvokableHandler<T, U | { kind: "not-applicable" }>
{
    /**
     * Whether at least one callback is currently registered.
     */
    get hasHandlers(): boolean {
        return this._callbackMap.size > 0;
    }

    /**
     * Invokes handlers until one returns a completed or veto outcome.
     * @param args The arguments to pass to the handlers.
     * @returns The first handled outcome, or a not-applicable outcome when no handler applies.
     * @throws Any synchronous callback error or rejected callback value, unchanged.
     */
    async invoke(...args: T): Promise<U | { kind: "not-applicable" }> {
        const callbacks = [...this._callbacks];
        for (const callback of callbacks) {
            const outcome = await Promise.resolve(callback(...args));
            if (outcome.kind !== "not-applicable") {
                return outcome;
            }
        }
        return { kind: "not-applicable" };
    }
}

/**
 * A function type that can be used as a handler with assignable functionality.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export interface HandlerFunction<TFunc extends (...args: any[]) => U | Promise<U>, U = unknown> {
    /**
     * Invokes the handler function with the provided arguments.
     */
    (...args: Parameters<TFunc>): ReturnType<TFunc>;

    /**
     * Assigns a new handler function.
     * @param callback The new handler function to assign.
     * @param override Whether to override the existing handler if one is already assigned.
     * @returns A function that unregisters this registration if it is still current.
     */
    setHandler: (callback: TFunc, override?: boolean) => UnregisterFunction;
}
/**
 * A function type that can be used as a handler with assignable functionality.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export interface LazyHandlerFunction<TFunc extends (...args: any[]) => U | Promise<U>, U = unknown> {
    /**
     * Invokes the handler function with the provided arguments.
     */
    (...args: Parameters<TFunc>): Promise<Awaited<ReturnType<TFunc>>>;

    /**
     * Assigns a new handler function.
     * @param callback The new handler function to assign.
     * @param override Whether to override the existing handler if one is already assigned.
     * @returns A function that unregisters this registration if it is still current.
     */
    setHandler: (callback: TFunc, override?: boolean) => UnregisterFunction;
}
/**
 * A function type that can be used as a multiple handler with add/remove functionality.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export interface MultipleHandlerFunction<TFunc extends (...args: any[]) => U | Promise<U>, U = unknown> {
    /**
     * Invokes the handler function with the provided arguments.
     */
    (...args: Parameters<TFunc>): ReturnType<TFunc>;
    /**
     * Adds a handler function.
     * @param callback The handler function to add.
     * @returns A function to remove the added handler.
     */
    addHandler: (callback: TFunc, priorityOrOptions?: HandlerRegistration) => () => void;
    /**
     * Removes a handler function.
     * @param callback The handler function to remove.
     * @returns
     */
    removeHandler: (callback: TFunc) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches the callback signature accepted by the other multiple-handler helpers.
export type FirstApplicableFunction<TFunc extends (...args: any[]) => Promise<unknown>> = ((
    ...args: Parameters<TFunc>
) => Promise<Awaited<ReturnType<TFunc>> | undefined>) &
    Pick<MultipleHandlerFunction<TFunc>, "addHandler" | "removeHandler">;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches the callback signature accepted by the other multiple-handler helpers.
export type FirstHandledFunction<TFunc extends (...args: any[]) => AnyHandlerOutcome | Promise<AnyHandlerOutcome>> = ((
    ...args: Parameters<TFunc>
) => Promise<Awaited<ReturnType<TFunc>> | { kind: "not-applicable" }>) &
    Pick<MultipleHandlerFunction<TFunc>, "addHandler" | "removeHandler"> & {
        readonly hasHandlers: boolean;
    };

/**
 * A function type that can be used as a value-collecting handler with add/remove functionality.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export type CollectorFunction<TFunc extends (...args: any[]) => U | Promise<U>, U = unknown> = (
    ...args: Parameters<TFunc>
) => Promise<Awaited<U>>;

/**
 * A Handler function type that can have multiple handlers added or removed, and collects their results into an array.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export interface CollectiveHandlerFunction<TFunc extends (...args: any[]) => U[] | Promise<U[]>, U = unknown> {
    /**
     * Invokes the handler function with the provided arguments.
     */
    (...args: Parameters<TFunc>): ReturnType<TFunc>;
    /**
     * Adds a handler function.
     * @param callback The handler function to add.
     * @returns A function to remove the added handler.
     */
    addHandler: (callback: CollectorFunction<TFunc>, priorityOrOptions?: HandlerRegistration) => () => void;
    /**
     * Removes a handler function.
     * @param callback The handler function to remove.
     * @returns
     */
    removeHandler: (callback: CollectorFunction<TFunc>) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export interface BooleanMultipleHandlerFunction<TFunc extends (...args: any[]) => boolean | Promise<boolean>> {
    /**
     * Invokes the handler function with the provided arguments.
     */
    (...args: Parameters<TFunc>): ReturnType<TFunc>;
    /**
     * Adds a handler function.
     * @param callback The handler function to add.
     * @returns A function to remove the added handler.
     */
    addHandler: (callback: TFunc, priorityOrOptions?: HandlerRegistration) => () => void;
    /**
     * Removes a handler function.
     * @param callback The handler function to remove.
     * @returns
     */
    removeHandler: (callback: TFunc) => void;
}

export interface MultiBinderInstance<T extends unknown[], U>
    extends InvokableHandler<T, U>, MultiRegisterHandler<T, U> {}
export interface BooleanMultiBinderInstance<T extends unknown[]>
    extends InvokableBooleanHandler<T>, MultiRegisterHandler<T, boolean> {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant ...
function getMultipleBound<T extends BooleanMultiBinderInstance<any[]>>(
    handler: T
): BooleanMultipleHandlerFunction<T["invoke"]>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant ...
function getMultipleBound<T extends MultiBinderInstance<any[], any>>(handler: T): MultipleHandlerFunction<T["invoke"]>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant ...
function getMultipleBound<T extends DispatchHandler<any[], any>>(handler: T): CollectiveHandlerFunction<T["dispatch"]>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant ...
function getMultipleBound<T extends MultiBinderInstance<any[], any> | DispatchHandler<any[], any>>(handler: T) {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const _handler = "invoke" in handler ? handler.invoke : handler.dispatch;
    const __handler = _handler.bind(handler);
    const func = (...args: Parameters<typeof __handler>): ReturnType<typeof __handler> => {
        return __handler(...args);
    };
    func.addHandler = handler.addHandler.bind(handler);
    func.removeHandler = handler.removeHandler.bind(handler);
    func.use = handler;
    return func as MultipleHandlerFunction<typeof __handler>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function allFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new AllHandler<Parameters<TFunc>>(name ?? "handleAllFunc");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function allOrThrowFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new AllOrThrowHandler<Parameters<TFunc>>(name ?? "allOrThrowFunction");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function allSettledFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new SettledAllHandler<Parameters<TFunc>>(name ?? "allSettledFunction");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function bailFirstFailureFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new AllHandler<Parameters<TFunc>>(name ?? "bailFirstFailureFunction");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function bailFirstFailureWithResultFunction<TFunc extends (...args: any[]) => Promise<boolean | string>>(
    name?: string
): MultipleHandlerFunction<TFunc> {
    const handler = new AllWithResultHandler<Parameters<TFunc>, Awaited<ReturnType<TFunc>>>(
        name ?? "bailFirstFailureWithResultFunction"
    );
    return getMultipleBound(handler) as unknown as MultipleHandlerFunction<TFunc>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function allParallelFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new ParallelAllHandler<Parameters<TFunc>>(name ?? "allParallelFunction");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function anySuccessFunction<TFunc extends (...args: any[]) => Promise<boolean>>(
    name?: string
): BooleanMultipleHandlerFunction<TFunc> {
    const handler = new AnySuccessHandler<Parameters<TFunc>>(name ?? "anySuccessFunction");
    return getMultipleBound(handler);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function firstResultFunction<TFunc extends (...args: any[]) => Promise<unknown>>(
    name?: string
): MultipleHandlerFunction<TFunc> {
    const handler = new FirstResultHandler<Parameters<TFunc>, ReturnType<TFunc>>(name ?? "firstResultFunction");
    return getMultipleBound(handler) as MultipleHandlerFunction<TFunc>;
}

/**
 * Bind an ordered dispatcher which treats only `undefined` as a declined invocation.
 * @param name - The diagnostic name of the handler registration owner.
 * @returns A callable dispatcher with registration and removal methods.
 * @remarks Dispatch order and failure handling follow {@link FirstApplicableHandler}.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function firstApplicableFunction<TFunc extends (...args: any[]) => Promise<unknown>>(
    name?: string
): FirstApplicableFunction<TFunc> {
    const handler = new FirstApplicableHandler<Parameters<TFunc>, Awaited<ReturnType<TFunc>>>(
        name ?? "firstApplicableFunction"
    );
    return getMultipleBound(handler) as FirstApplicableFunction<TFunc>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches the callback signature accepted by the other multiple-handler helpers.
export function firstHandledFunction<TFunc extends (...args: any[]) => AnyHandlerOutcome | Promise<AnyHandlerOutcome>>(
    name?: string
): FirstHandledFunction<TFunc> {
    const handler = new FirstHandledHandler<Parameters<TFunc>, Awaited<ReturnType<TFunc>>>(
        name ?? "firstHandledFunction"
    );
    /**
     * Re-expresses the callback after `Awaited` for the handler's stored type.
     * The callback constraint guarantees the value or promise return shape;
     * TypeScript does not correlate that shape with the generic `Awaited` type.
     */
    const toHandlerCallback = (callback: TFunc): HandlerFunc<Parameters<TFunc>, Awaited<ReturnType<TFunc>>> =>
        callback as unknown as HandlerFunc<Parameters<TFunc>, Awaited<ReturnType<TFunc>>>;
    const bound = (...args: Parameters<TFunc>) => handler.invoke(...args);
    bound.addHandler = (callback: TFunc, priorityOrOptions?: HandlerRegistration) =>
        handler.addHandler(toHandlerCallback(callback), priorityOrOptions);
    bound.removeHandler = (callback: TFunc) => handler.removeHandler(toHandlerCallback(callback));
    Object.defineProperty(bound, "hasHandlers", { get: () => handler.hasHandlers });
    return bound as FirstHandledFunction<TFunc>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function dispatchParallelFunction<TFunc extends (...args: any[]) => Promise<unknown[]>>(
    name?: string
): CollectiveHandlerFunction<TFunc> {
    const handler = new DispatchParallel<Parameters<TFunc>, Awaited<ReturnType<TFunc>>[number]>(
        name ?? "dispatchParallelFunction"
    );
    return getMultipleBound(handler) as CollectiveHandlerFunction<TFunc>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function bindableFunction<TFunc extends (...args: any[]) => any>(name?: string): HandlerFunction<TFunc> {
    const handler = new Binder<TFunc>(name ?? "bindableFunction");
    const func = (...args: Parameters<TFunc>): ReturnType<TFunc> => {
        return handler.invoke(...args);
    };
    func.setHandler = handler.assign.bind(handler);
    return func;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
export function lazyBindableFunction<TFunc extends (...args: any[]) => any>(name?: string): LazyHandlerFunction<TFunc> {
    const handler = new LazyBinder<TFunc>(name ?? "lazyBindableFunction");
    const func = async (...args: Parameters<TFunc>): Promise<Awaited<ReturnType<TFunc>>> => {
        return await handler.invoke(...args);
    };
    func.setHandler = handler.assign.bind(handler);
    return func;
}

// === Helpers === (handlers<T> function) ===

type FunctionKeys<T> = Extract<
    {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        [K in keyof T]: T[K] extends (...args: any[]) => any ? K : never;
    }[keyof T],
    string
>;

type FirstHandledFunctionKeys<T> = Extract<
    {
        [K in keyof T]: [NonNullable<T[K]>] extends [never]
            ? never
            : // eslint-disable-next-line @typescript-eslint/no-explicit-any -- used to identify callable handler properties, including optional ones.
              NonNullable<T[K]> extends (...args: any[]) => AnyHandlerOutcome | Promise<AnyHandlerOutcome>
              ? K
              : never;
    }[keyof T],
    string
>;

export function handlers<T extends object>() {
    return {
        /**
         * Create a handler that invokes all added handler functions sequentially until one returns false.
         * @param name
         * @returns
         */
        all<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameter type is covariant in return type, so cannot be generic.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return allFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /** Stop at a false result; propagate callback errors and rejections unchanged. */
        allOrThrow<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
            return allOrThrowFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /**
         * Create a handler that invokes every added handler sequentially and
         * returns true only if all of them succeed.
         * @param name
         * @returns
         */
        allSettled<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameter type is covariant in return type, so cannot be generic.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return allSettledFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /**
         * Create a handler that invokes all added handler functions in parallel and returns true only if all return true.
         * @param name
         * @returns
         */
        allParallel<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return allParallelFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /**
         * Create a handler that invokes all added handler functions sequentially until one returns false.
         * @param name
         * @returns
         */
        bailFirstFailure<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameter type is covariant in return type, so cannot be generic.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return bailFirstFailureFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /**
         * Create a handler that preserves a non-boolean continuation result, but
         * still invokes later handlers so that false results and exceptions
         * can reject the operation.
         * @param name
         * @returns
         */
        bailFirstFailureWithResult<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameter type is covariant in return type, so cannot be generic.
        ): MultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean | string>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return bailFirstFailureWithResultFunction<Extract<T[K], (...args: any[]) => Promise<boolean | string>>>(
                String(name)
            );
        },
        /**
         * Create a handler that invokes all added handler functions sequentially until one returns true.
         * @param name
         * @returns
         */
        anySuccess<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): BooleanMultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return anySuccessFunction<Extract<T[K], (...args: any[]) => Promise<boolean>>>(String(name));
        },
        /**
         * Create a handler which skips `false`, `undefined`, and logged callback failures.
         * @param name
         * @returns
         */
        firstResult<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): MultipleHandlerFunction<Extract<T[K], (...args: any[]) => Promise<unknown>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return firstResultFunction<Extract<T[K], (...args: any[]) => Promise<unknown>>>(String(name));
        },
        /**
         * Try handlers in priority and registration order until one returns a value.
         * @param name - The callback on `T` whose invocation a handler may decline with `undefined`.
         * @returns The first non-`undefined` result, or `undefined` when every handler declines.
         * @remarks All other values stop dispatch. Callback failures propagate unchanged.
         */
        firstApplicable<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
        ): FirstApplicableFunction<Extract<T[K], (...args: any[]) => Promise<unknown>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
            return firstApplicableFunction<Extract<T[K], (...args: any[]) => Promise<unknown>>>(String(name));
        },
        /**
         * Create a handler that invokes registered handlers until one completes or vetoes.
         * Callback errors and rejections propagate unchanged.
         * @param name The name of the callback on `T`.
         * @returns A bound handler with a live `hasHandlers` property.
         */
        firstHandled<K extends FirstHandledFunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
        ): FirstHandledFunction<
            Extract<NonNullable<T[K]>, (...args: any[]) => AnyHandlerOutcome | Promise<AnyHandlerOutcome>>
        > {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- follows the existing callback-selection pattern.
            return firstHandledFunction<
                Extract<NonNullable<T[K]>, (...args: any[]) => AnyHandlerOutcome | Promise<AnyHandlerOutcome>>
            >(String(name));
        },
        /**
         * Create a handler that invokes all added handler functions in parallel.
         * @param name
         * @returns
         */
        dispatchParallel<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): CollectiveHandlerFunction<Extract<T[K], (...args: any[]) => Promise<unknown[]>>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return dispatchParallelFunction<Extract<T[K], (...args: any[]) => Promise<unknown[]>>>(String(name));
        },
        /**
         * Create a binder handler that can assign a single handler function.
         * @param name
         * @returns
         */
        binder<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): HandlerFunction<Extract<T[K], (...args: any[]) => any>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return bindableFunction<Extract<T[K], (...args: any[]) => any>>(String(name));
        },
        lazyBinder<K extends FunctionKeys<T>>(
            name: K
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
        ): LazyHandlerFunction<Extract<T[K], (...args: any[]) => any>> {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- covariant in return type, so cannot be generic.
            return lazyBindableFunction<Extract<T[K], (...args: any[]) => any>>(String(name));
        },
    };
}
