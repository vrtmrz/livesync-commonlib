import { reactiveSource, type ReactiveSource } from "octagonal-wheels/dataobject/reactive";

type Position = number | string;
type ChangeFeed = ReactiveSource<Position | null | undefined>;
export type OutgoingStatus = "unverified" | "pending" | "confirmed" | "unknown";
export type DispatchReplicationState = (
    ...args: [type: "push-confirmed", payload: { seq: Position }] | [type: "remote-reset"] | [type: "push-denied"]
) => void;

/** A failed feed reports null. An active feed with no observed changes reports undefined. */
export function resolveOutgoingStatus(
    latest: Position | null | undefined,
    confirmed: Position | undefined,
    pushDenied: boolean
): OutgoingStatus {
    if (pushDenied || latest === null) return "unknown";
    if (confirmed === undefined) return latest === undefined ? "unverified" : "pending";
    if (latest === undefined || latest === confirmed) return "confirmed";
    // Only numeric positions are ordered. Opaque tokens must match exactly.
    return typeof latest === "number" && typeof confirmed === "number" && latest < confirmed ? "confirmed" : "pending";
}

interface OutgoingStatusContext {
    readonly state: ReactiveSource<OutgoingStatus>;
    source?: ChangeFeed;
    confirmed?: Position;
    pushDenied: boolean;
    generation: number;
}

function refresh(ctx: OutgoingStatusContext) {
    ctx.state.value = resolveOutgoingStatus(ctx.source?.value, ctx.confirmed, ctx.pushDenied);
}

/** Retire in-flight confirmations without losing pending work or a previous denial. */
function invalidate(ctx: OutgoingStatusContext) {
    ctx.generation++;
    ctx.confirmed = undefined;
    if (ctx.state.value === "confirmed") ctx.state.value = "unverified";
}

/** Capture the current destination before starting a transfer. */
function captureDispatcher(ctx: OutgoingStatusContext): DispatchReplicationState {
    const started = ctx.generation;
    return (...[type, payload]) => {
        if (started !== ctx.generation) return;
        if (type === "remote-reset") return invalidate(ctx);
        // PouchDB can checkpoint a rejected revision and skip it on subsequent runs.
        if (ctx.pushDenied) return;
        if (type === "push-denied") {
            ctx.pushDenied = true;
        } else {
            const { seq } = payload;
            if (typeof ctx.confirmed === "number" && typeof seq === "number" && seq < ctx.confirmed) return;
            ctx.confirmed = seq;
        }
        refresh(ctx);
    };
}

/** One ReplicatorService owns this context and its subscription to the current database. */
export function createOutgoingStatus() {
    const state = reactiveSource<OutgoingStatus>("unverified");
    const ctx: OutgoingStatusContext = { state, pushDenied: false, generation: 0 };
    const onChange = () => refresh(ctx);
    return {
        state,
        invalidate: () => invalidate(ctx),
        observe(next?: ChangeFeed) {
            ctx.source?.offChanged(onChange);
            invalidate(ctx);
            ctx.source = next;
            next?.onChanged(onChange);
            refresh(ctx);
        },
        get dispatchState() {
            return captureDispatcher(ctx);
        },
    };
}
