import { getRelaySockets, setRelayConnectivity } from "@trystero-p2p/nostr";

/** The facade borrows relay controls; it does not own another socket registry. */
export interface RelayControl {
    getSockets(): Record<string, { close(): void }>;
    pauseReconnection(): void;
    resumeReconnection(): void;
}

/** Read the current Trystero registry only when disconnection starts. */
function readRelaySockets(): ReturnType<RelayControl["getSockets"]> {
    return getRelaySockets();
}

/**
 * Default operations retain Trystero's existing shared relay ownership.
 * Trystero 0.27 replaced the manual-reconnection helpers with unified
 * connectivity modes: `offline` closes relay sockets and holds
 * reconnection, while `online` reconnects immediately under manual control,
 * matching the previous pause/resume intent.
 */
export const defaultRelayControl: RelayControl = {
    getSockets: readRelaySockets,
    pauseReconnection: () => {
        setRelayConnectivity("offline");
    },
    resumeReconnection: () => {
        setRelayConnectivity("online");
    },
};

export type RelayDisconnectionContext = {
    relay: Pick<RelayControl, "getSockets" | "pauseReconnection">;
    pauseServe(): Promise<void>;
};

/**
 * Capture sockets before pausing reconnection, close that snapshot, and start
 * the host's existing asynchronous stop operation without awaiting it. A read,
 * pause, or close failure retains its original synchronous propagation order.
 */
export function disconnectRelay({ relay, pauseServe }: RelayDisconnectionContext): void {
    const sockets = Object.entries(relay.getSockets());
    relay.pauseReconnection();
    for (const [, socket] of sockets) {
        socket.close();
    }
    void pauseServe();
}
