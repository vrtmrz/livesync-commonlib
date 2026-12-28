import { describe, expect, it } from "vitest";
import { reactiveSource } from "octagonal-wheels/dataobject/reactive";
import { createOutgoingStatus, resolveOutgoingStatus } from "./outgoingStatus.ts";

function fixture() {
    const changes = reactiveSource<number | string | null | undefined>(undefined);
    const status = createOutgoingStatus();
    status.observe(changes);
    return { changes, status, state: status.state, dispatch: status.dispatchState };
}

describe("resolveOutgoingStatus", () => {
    it.each([
        [undefined, undefined, "unverified"],
        [undefined, 0, "confirmed"],
        [0, undefined, "pending"],
        [2, 1, "pending"],
        [2, 2, "confirmed"],
        [2, 3, "confirmed"],
        ["2", 2, "pending"],
        [null, 2, "unknown"],
    ] as const)("compares the observed position %s with the checkpoint %s", (latest, confirmed, expected) => {
        expect(resolveOutgoingStatus(latest, confirmed, false)).toBe(expected);
        expect(resolveOutgoingStatus(latest, confirmed, true)).toBe("unknown");
    });
});

describe("outgoing status", () => {
    it("keeps a denied push unknown across later checkpoints and ordinary reconnects", () => {
        const { changes, state, dispatch, status } = fixture();
        changes.value = 1;
        dispatch("push-denied");
        expect(state.value).toBe("unknown");
        dispatch("push-confirmed", { seq: 1 });
        changes.value = 2;
        status.invalidate();
        status.dispatchState("push-confirmed", { seq: 2 });
        status.dispatchState("push-denied");
        expect(state.value).toBe("unknown");
    });

    it("cannot confirm a failed feed until the database is reopened", () => {
        const { changes, state, dispatch, status } = fixture();
        dispatch("push-confirmed", { seq: 0 });
        changes.value = null;
        expect(state.value).toBe("unknown");
        dispatch("push-confirmed", { seq: 2 });
        expect(state.value).toBe("unknown");
        status.observe(reactiveSource<number | string | null | undefined>(undefined));
        expect(state.value).toBe("unverified");
        dispatch("push-denied");
        status.dispatchState("push-confirmed", { seq: 0 });
        expect(state.value).toBe("confirmed");
    });

    it("keeps newer changes pending and handles late feed and checkpoint notifications", () => {
        const { changes, state, dispatch } = fixture();
        expect(state.value).toBe("unverified");
        changes.value = 2;
        dispatch("push-confirmed", { seq: 1 });
        expect(state.value).toBe("pending");
        dispatch("push-confirmed", { seq: 4 });
        changes.value = 3;
        dispatch("push-confirmed", { seq: 2 });
        expect(state.value).toBe("confirmed");
        changes.value = 5;
        expect(state.value).toBe("pending");
    });
    it("does not infer order from opaque sequence prefixes", () => {
        const { changes, state, dispatch } = fixture();
        changes.value = "12-b";
        dispatch("push-confirmed", { seq: "12-a" });
        expect(state.value).toBe("pending");
        dispatch("push-confirmed", { seq: "12-b" });
        expect(state.value).toBe("confirmed");
    });
    it("retires both sources on replacement and preserves pending edits on remote reset", () => {
        const { changes, state, dispatch, status } = fixture();
        changes.value = 1;
        dispatch("remote-reset");
        dispatch("push-confirmed", { seq: 1 });
        expect(state.value).toBe("pending");
        const second = status.dispatchState;
        second("push-confirmed", { seq: 1 });
        expect(state.value).toBe("confirmed");
        status.observe(reactiveSource<number | string | null | undefined>(undefined));
        second("push-confirmed", { seq: 2 });
        changes.value = 2;
        expect(state.value).toBe("unverified");
    });
});
