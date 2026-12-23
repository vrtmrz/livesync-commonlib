import type { Room } from "@trystero-p2p/nostr";

type PeerHandler = (peerId: string) => void;

/**
 * Subscribe one consumer to Trystero peer events.
 *
 * Trystero 0.27 supports multiple independent listeners and returns an
 * unsubscribe function per subscription, so no room-level multiplexing is
 * needed. Join subscriptions replay peers that connected before this call:
 * the consumers of this adapter (RPC handshakes and advertisements) must
 * also reach peers which joined while this room session was still starting
 * (identity resolution is asynchronous in 0.27). Leave events have no
 * replay equivalent.
 */
export function subscribeTrysteroPeerEvents(
    room: Room,
    handlers: { onJoin?: PeerHandler; onLeave?: PeerHandler }
): () => void {
    const unsubscribes: Array<() => void> = [];
    if (handlers.onJoin) {
        const onJoin = handlers.onJoin;
        unsubscribes.push(
            room.onPeerJoin(({ peerId }) => {
                onJoin(peerId);
            }, { replay: true })
        );
    }
    if (handlers.onLeave) {
        const onLeave = handlers.onLeave;
        unsubscribes.push(
            room.onPeerLeave(({ peerId }) => {
                onLeave(peerId);
            })
        );
    }
    return () => {
        for (const unsubscribe of unsubscribes) {
            unsubscribe();
        }
    };
}
