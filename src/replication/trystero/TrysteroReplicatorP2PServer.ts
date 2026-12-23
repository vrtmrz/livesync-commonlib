import { reportP2PDiagnostic } from "@lib/p2p/p2pDiagnostics";
import { parsePeerPatterns } from "./peerPatterns";
import { type Room, joinRoom } from "@trystero-p2p/nostr";
import { LOG_LEVEL_INFO, LOG_LEVEL_NOTICE, type P2PSyncSetting } from "@lib/common/types";
import { LOG_LEVEL_VERBOSE, Logger } from "@lib/common/logger";
import {
    DIRECTION_RESPONSE,
    resolveCurrentP2PSettings,
    type ReplicatorHostEnv,
    type FullFilledDeviceInfo,
    ResponsePreventedError,
    type Request,
    type Response,
    type Payload,
    DIRECTION_REQUEST,
    type Advertisement,
    type BindableObject,
    type BindableFunction,
} from "./types";
import { StoredMapLike } from "@lib/dataobject/StoredMap";
import { TrysteroReplicatorP2PClient } from "./TrysteroReplicatorP2PClient";
import { TrysteroRpcRoom } from "./TrysteroRpcRoom";
import { createHostingDB } from "./ProxiedDB";
import { EVENT_PLATFORM_UNLOADED } from "@lib/events/coreEvents";
import { Computed } from "octagonal-wheels/dataobject/Computed";
import type { JsonLike, RpcRequestContext, RpcRoom, RpcWireMessage, TransportAdapter } from "@lib/rpc";
import { resolveTrysteroRpcOptions } from "@lib/rpc/transports/TrysteroTransport";
import { subscribeTrysteroPeerEvents } from "@lib/rpc/transports/trysteroRoomEvents";
import { toRpcMethodName } from "./rpcCompat";
import { generateJoinRoomOptions } from "@lib/rpc/transports/trysteroUtils";
import { subscribeConnectionStatus, subscribeFailureDiagnosis } from "@lib/rpc/transports/DiagRTCPeerConnections";
import { type DiagRTCStats } from "@lib/rpc/transports/DiagRTCPeerConnections.types";
import type { SimpleStore } from "@lib/common/utils";
import { asRpcErrorShape } from "@lib/rpc/errors";
import type { P2PPeerAcceptance } from "./replicationTypes";
export type { P2PPeerAcceptance } from "./replicationTypes";
import {
    createPeerAdmission,
    type AcceptanceDecision,
    type RevokeAcceptanceDecision,
} from "./TrysteroReplicatorP2PServer/peerAdmission";
export type { AcceptanceDecision, RevokeAcceptanceDecision } from "./TrysteroReplicatorP2PServer/peerAdmission";

/** Room creation is borrowed; the Server still owns each joined room and its RPC bindings. */
export interface P2PServerOptions {
    createRoom?: typeof joinRoom;
}

export type PeerInfo = Advertisement & {
    isAccepted: boolean | undefined;
    isTemporaryAccepted: boolean | undefined;
};
export type P2PServerInfo = {
    isConnected: boolean;
    knownAdvertisements: PeerInfo[];
    serverPeerId: string;
    roomId: string;
    diag: DiagRTCStats;
};

/** Peer callbacks bound to one room session rather than the global event hub. */
export interface P2PSessionPeerHandlers {
    onAdvertisement(peer: Advertisement): void | Promise<void>;
    onPeerLeft(peerId: string): void;
}
export const EVENT_SERVER_STATUS = "p2p-server-status";
export const EVENT_MAKE_DECISION = "make-decision-p2p-peer";
export const EVENT_REVOKE_DECISION = "revoke-decision-p2p-peer";
export const EVENT_ADVERTISEMENT_RECEIVED = "p2p-advertisement-received";
export const EVENT_DEVICE_LEAVED = "p2p-device-leaved";
export const EVENT_REQUEST_STATUS = "p2p-request-status";
export const EVENT_P2P_REQUEST_FORCE_OPEN = "p2p-request-force-open";
export const EVENT_P2P_CONNECTED = "p2p-connected";
export const EVENT_P2P_DISCONNECTED = "p2p-disconnected";
export const EVENT_P2P_REPLICATOR_STATUS = "p2p-replicator-status";
export const EVENT_P2P_REPLICATOR_PROGRESS = "p2p-replicator-progress";
declare global {
    interface LSEvents {
        [EVENT_SERVER_STATUS]: P2PServerInfo;
        [EVENT_MAKE_DECISION]: AcceptanceDecision;
        [EVENT_REVOKE_DECISION]: RevokeAcceptanceDecision;
        [EVENT_ADVERTISEMENT_RECEIVED]: Advertisement;
        [EVENT_DEVICE_LEAVED]: string;
        [EVENT_REQUEST_STATUS]: undefined;
        [EVENT_P2P_REQUEST_FORCE_OPEN]: undefined;
        [EVENT_P2P_CONNECTED]: undefined;
        [EVENT_P2P_DISCONNECTED]: undefined;
    }
}

export class TrysteroReplicatorP2PServer {
    _env: ReplicatorHostEnv;
    _room?: Room;
    _serverPeerId: string;
    _activeRoomId: string = "";
    ___send?: (data: Payload, peerId?: string) => Promise<void>;
    assignedFunctions = new Map<string, BindableFunction>();
    clients: Map<string, TrysteroReplicatorP2PClient<this>> = new Map();
    _bindingObjects: BindableObject[] = [];
    _rpcRoom?: RpcRoom;

    protected _peerStatusEventCleanup: (() => void) | undefined = undefined;
    protected _peerFailureAnalysisCleanup: (() => void) | undefined = undefined;
    private _platformUnloadCleanup: (() => void) | undefined;
    private _sessionPeerHandlers: P2PSessionPeerHandlers | undefined;
    private _hostLifetimeEnded = false;
    private _roomErrorUnsubscribe: (() => void) | undefined = undefined;
    /** Release hook for a room whose identity is still resolving; close() awaits it. */
    private _pendingRoomRelease: (() => Promise<void>) | undefined = undefined;
    private _advertisementUnsubscribe: (() => void) | undefined = undefined;
    /** Bumped by close/start so a superseded start cannot bind a stale room. */
    private _lifecycleGeneration = 0;
    /** True only after services and the beforeAdvertisement callback are registered. */
    private _roomReady = false;
    private readonly createRoom: typeof joinRoom;
    private readonly peerAdmission: ReturnType<typeof createPeerAdmission> = createPeerAdmission({
        isEnabled: () => this.isEnabled,
        advertisement: (peerId) => this._knownAdvertisements.get(peerId),
        currentSettings: () => this.currentSettings,
        acceptedPeers: () => this.acceptedPeers,
        temporaryAcceptedPeers: () => this.temporaryAcceptedPeers,
        confirm: () => this.confirm,
        dispatchConnectionStatus: () => this.dispatchConnectionStatus(),
        acceptablePatterns: () => this._acceptablePeers,
        deniedPatterns: () => this._shouldDenyPeers,
        promptPeerAcceptance: (peerId) => this._confirmUserToAccept(peerId),
        evaluatePeerAcceptance: (peerId) => this.evaluatePeerAcceptance(peerId),
        confirmUserToAccept: (peerId) => this.confirmUserToAccept(peerId),
    });

    protected _peerConnectionEventCleanup() {
        if (this._peerStatusEventCleanup) {
            this._peerStatusEventCleanup();
            this._peerStatusEventCleanup = undefined;
        }
        if (this._peerFailureAnalysisCleanup) {
            this._peerFailureAnalysisCleanup();
            this._peerFailureAnalysisCleanup = undefined;
        }
    }

    _diagStats: DiagRTCStats = {
        totalNewConnections: 0,
        totalFailedConnections: 0,
        totalSuccessfulConnections: 0,
        totalClosedConnections: 0,
        details: {},
    };

    get isDisposed() {
        return !this._room;
    }
    get isServing() {
        return this._room !== undefined;
    }

    async ensureLeaved() {
        if (this._room) {
            this._roomErrorUnsubscribe?.();
            this._roomErrorUnsubscribe = undefined;
            try {
                await this._room?.leave();
            } catch (ex) {
                Logger(
                    `Some error has been occurred while leaving the room, but possibly can be ignored`,
                    LOG_LEVEL_VERBOSE
                );
                this.logTransportError(ex);
            }
            this._room = undefined;
            this._env.events.emitEvent(EVENT_P2P_DISCONNECTED);
        }
    }
    /**
     * Release a not-yet-published room owned by an in-flight start. Real
     * Trystero reserves (appId, roomId) until leave settles, so close() must
     * await this instead of waiting for getSelf() to settle. The release runs
     * at most once per pending room.
     */
    private async releasePendingRoom(): Promise<void> {
        const release = this._pendingRoomRelease;
        if (!release) return;
        // The hook stays installed until the memoised release settles, so
        // concurrent callers share the same in-flight leave.
        await release();
    }

    async setRoom(room: Room) {
        this._roomErrorUnsubscribe?.();
        this._roomErrorUnsubscribe = undefined;
        await this._room?.leave();
        this._room = room;
    }

    private _transportReleasePromise: Promise<void> | undefined = undefined;

    /**
     * Share one in-flight transport release across overlapping operations so
     * a slow pending leave is awaited by every waiter instead of being
     * bypassed (the pending hook is already cleared), and each room is left
     * at most once through this path.
     */
    private releaseTransportResources(): Promise<void> {
        if (!this._transportReleasePromise) {
            const release = this.doReleaseTransportResources().finally(() => {
                if (this._transportReleasePromise === release) {
                    this._transportReleasePromise = undefined;
                }
            });
            this._transportReleasePromise = release;
        }
        return this._transportReleasePromise;
    }

    /** Release every transport binding except lifecycle cancellation itself. */
    private async doReleaseTransportResources(): Promise<void> {
        await this.releasePendingRoom();
        this._advertisementUnsubscribe?.();
        this._advertisementUnsubscribe = undefined;
        this._sendAdvertisement = undefined;
        this._roomReady = false;
        this.assignedFunctions.clear();
        this.clients.forEach((client) => client.close());
        this.clients.clear();
        this._rpcRoom?.close();
        this._rpcRoom = undefined;
        // Trystero owns the underlying WebRTC peer and may share it across rooms.
        // Leaving the room detaches this room's RPC and advertisement bindings safely.
        await this.ensureLeaved();
        this._activeRoomId = "";
        this._knownAdvertisements.clear();
        this._peerConnectionEventCleanup();
    }

    private logTransportReleaseFailure(error: unknown): void {
        Logger(`Some error has been occurred while shutting down the server`, LOG_LEVEL_INFO);
        this.logTransportError(error);
    }

    /** Release the previous transport for a new start without cancelling that start. */
    private async releaseForRestart(): Promise<void> {
        try {
            await this.releaseTransportResources();
            await this.dispatchConnectionStatus();
        } catch (ex) {
            this.logTransportReleaseFailure(ex);
        }
    }

    async shutdown() {
        try {
            await this.close();
        } catch (ex) {
            this.logTransportReleaseFailure(ex);
        }
    }

    /** Release subscriptions whose lifetime is the host object rather than one transport join. */
    dispose(): void {
        this._hostLifetimeEnded = true;
        this._platformUnloadCleanup?.();
        this._platformUnloadCleanup = undefined;
        this._sessionPeerHandlers = undefined;
    }

    async dispatchConnectionStatus() {
        if (this._hostLifetimeEnded) return;
        const adsTasks = [...this.knownAdvertisements].map(async (e) => {
            const isAccepted = await this.acceptedPeers.get(e.name);
            const isTemporaryAccepted = this.temporaryAcceptedPeers.get(e.peerId);
            return {
                ...e,
                isAccepted,
                isTemporaryAccepted,
            };
        });
        const ads = await Promise.all(adsTasks);
        if (this._hostLifetimeEnded) return;
        this._env.events.emitEvent(EVENT_SERVER_STATUS, {
            isConnected: this.isServing,
            knownAdvertisements: ads,
            serverPeerId: this.serverPeerId,
            roomId: this._activeRoomId,
            diag: this._diagStats,
        });
    }

    constructor(env: ReplicatorHostEnv, _serverPeerId = "", options: P2PServerOptions = {}) {
        this._env = env;
        this._serverPeerId = _serverPeerId;
        this.createRoom = options.createRoom ?? joinRoom;
        this._platformUnloadCleanup = this._env.events.onEvent(EVENT_PLATFORM_UNLOADED, () => {
            void this.shutdown();
        });
        // The existing namespace contains boolean peer decisions; the host store also serves other data.
        this.acceptedPeers = new StoredMapLike<boolean>(
            this._env.simpleStore as SimpleStore<boolean>,
            "p2p-device-decisions"
        );
    }

    /** Attach callbacks owned by the current room session and return their disposer. */
    setSessionPeerHandlers(handlers: P2PSessionPeerHandlers): () => void {
        this._sessionPeerHandlers = handlers;
        return () => {
            if (this._sessionPeerHandlers === handlers) {
                this._sessionPeerHandlers = undefined;
            }
        };
    }
    /** Persist or retain a session decision, then await the existing status notification. */
    async makeDecision(decision: AcceptanceDecision) {
        await this.peerAdmission.makeDecision(decision);
    }

    /** Revoke both decision scopes before awaiting the existing status notification. */
    async revokeDecision(decision: RevokeAcceptanceDecision) {
        await this.peerAdmission.revokeDecision(decision);
    }

    get room() {
        return this._room;
    }
    get serverPeerId() {
        return this._serverPeerId;
    }

    get db() {
        return this._env.db;
    }
    get confirm() {
        return this._env.confirm;
    }
    get settings() {
        return this._env.settings;
    }

    /** Latest admission and enablement policy for this room. */
    get currentSettings() {
        return resolveCurrentP2PSettings(this._env);
    }

    get isEnabled() {
        return this.currentSettings.P2P_Enabled;
    }

    get deviceInfo(): FullFilledDeviceInfo {
        return {
            currentPeerId: this._serverPeerId,
            name: this._env.deviceName,
            platform: this._env.platform,
            version: "0.0.0",
        };
    }

    _sendAdvertisement?: (data: Advertisement, peerId?: string) => Promise<void>;
    sendAdvertisement(peerId?: string) {
        if (!this.isEnabled) return;
        const devInfo = this.deviceInfo;
        const data = {
            peerId: devInfo.currentPeerId,
            name: devInfo.name,
            platform: devInfo.platform,
        };
        if (this._sendAdvertisement) {
            Logger(`peerId: ${this.serverPeerId} Sending Advertisement to ${peerId ?? "All"}`, LOG_LEVEL_VERBOSE);
            // Trystero 0.27 rejects targeted sends to disconnected peers; a
            // peer which left after joining must not surface as an unhandled rejection.
            void this._sendAdvertisement(data, peerId).catch((error: unknown) => this.logTransportError(error));
        }
    }

    _knownAdvertisements = new Map<string, Advertisement>();
    get knownAdvertisements() {
        return [...this._knownAdvertisements.values()];
    }

    onAdvertisement(data: Advertisement, peerId: string) {
        if (this._hostLifetimeEnded) return;
        if (!this.isEnabled) return;
        Logger(`Advertisement from ${peerId}`, LOG_LEVEL_VERBOSE);
        if (peerId === this.serverPeerId) return;
        if (data.peerId === this.serverPeerId) return;
        if (data.peerId !== peerId) return;
        const isNewPeer = !this._knownAdvertisements.has(peerId);
        this._knownAdvertisements.set(peerId, data);
        if (isNewPeer)
            reportP2PDiagnostic(this._env.reportDiagnostic, { category: "peer", code: "peer-advertised", peerId });
        void this.dispatchConnectionStatus();
        void Promise.resolve()
            .then(() => this._sessionPeerHandlers?.onAdvertisement(data))
            .catch((error: unknown) => Logger(error, LOG_LEVEL_VERBOSE));
        void this._env.events.emitEvent(EVENT_ADVERTISEMENT_RECEIVED, data);
    }

    acceptedPeers: StoredMapLike<boolean>;

    temporaryAcceptedPeers = new Map<string, boolean>();

    /** Share a peer's in-flight prompt while preserving the overridable prompt entry point. */
    confirmUserToAccept(peerId: string) {
        return this.peerAdmission.confirmUserToAccept(peerId);
    }

    /** Apply one dialogue result without awaiting the original background writes or status work. */
    _confirmUserToAccept(peerId: string) {
        return this.peerAdmission.promptPeerAcceptance(peerId);
    }
    _acceptablePeers = new Computed({
        evaluation: (settings: P2PSyncSetting) => {
            return parsePeerPatterns(`${settings?.P2P_AutoAcceptingPeers ?? ""}`);
        },
    });
    _shouldDenyPeers = new Computed({
        evaluation: (settings: P2PSyncSetting) => {
            return parsePeerPatterns(`${settings?.P2P_AutoDenyingPeers ?? ""}`);
        },
    });

    /**
     * Evaluate peer admission without opening a dialogue or changing a stored
     * decision. Unattended automation uses this boundary before starting RPC.
     */
    async evaluatePeerAcceptance(peerId: string): Promise<P2PPeerAcceptance> {
        return await this.peerAdmission.evaluatePeerAcceptance(peerId);
    }

    /** Keep automatic-decision caching and interactive admission at their existing public boundary. */
    async isAcceptablePeer(peerId: string) {
        return await this.peerAdmission.isAcceptablePeer(peerId);
    }

    async __send(data: Payload, peerId: string) {
        if (!this.isEnabled) return;
        if (!(await this.isAcceptablePeer(peerId))) {
            Logger(`Invalid Message to ${peerId}`, LOG_LEVEL_VERBOSE);
            Logger(data, LOG_LEVEL_VERBOSE);
            return;
        }
        if (this.___send) {
            return await this.___send(data, peerId);
        } else {
            Logger(`Cannot send response, no send function`);
        }
    }

    async processArrivedRPC(data: Payload, peerId: string) {
        if (!this.isEnabled) return;
        if (!data.type.startsWith("!")) {
            const isAcceptable = await this.isAcceptablePeer(peerId);
            if (!isAcceptable) {
                throw new Error(`Not acceptable peer ${peerId}`);
            }
            // Logger(`Peer accepted: ${peerId}`, LOG_LEVEL_VERBOSE);
        } else {
            // Logger(`No acceptable check for ${peerId}`, LOG_LEVEL_VERBOSE);
        }
        if (data.direction === DIRECTION_RESPONSE) {
            this.__onResponse(data, peerId);
        } else if (data.direction === DIRECTION_REQUEST) {
            await this.__onRequest(data, peerId);
        } else {
            throw new Error(`Invalid Message from ${peerId}`);
        }
    }

    private _onPeerJoin(peerId: string) {
        if (this._hostLifetimeEnded) return;
        if (!this._room) {
            Logger(`Received peer join event from ${peerId}, but no active room. Ignoring.`, LOG_LEVEL_VERBOSE);
            //
            return;
        }
        Logger(`Peer joined: ${peerId}`, LOG_LEVEL_VERBOSE);
        // Replayed peers arrive while services are still registering; their
        // advertisement is the broadcast sent when the room becomes ready.
        if (!this._roomReady) return;
        this.sendAdvertisement(peerId);
    }
    private _onPeerLeave(peerId: string) {
        if (this._hostLifetimeEnded) return;
        Logger(`Peer left: ${peerId}`, LOG_LEVEL_VERBOSE);
        reportP2PDiagnostic(this._env.reportDiagnostic, { category: "peer", code: "peer-left", peerId });
        this._knownAdvertisements.delete(peerId);
        void Promise.resolve()
            .then(() => this._sessionPeerHandlers?.onPeerLeft(peerId))
            .catch((error: unknown) => Logger(error, LOG_LEVEL_VERBOSE));
        void this._env.events.emitEvent(EVENT_DEVICE_LEAVED, peerId);
        void this.dispatchConnectionStatus();
    }

    onAfterJoinRoom() {
        Logger(`Initializing...`, LOG_LEVEL_VERBOSE);
        const room = this.room;
        if (!room) throw new Error("This server has been already disconnected");
        // Install this room's advertisement sender before creating the RPC
        // room: replayed peer joins during its construction must never send
        // through the previous room's sender.
        this._roomReady = false;
        const advertisementAction = room.makeAction<Advertisement>("ad");
        this._advertisementUnsubscribe?.();
        this._sendAdvertisement = (data, peerId) =>
            advertisementAction.send(data, peerId ? { target: peerId } : undefined);
        this._advertisementUnsubscribe = advertisementAction.onMessage((data, { peerId }) => {
            void this.onAdvertisement(data, peerId);
        });
        const rpcAction = room.makeAction<RpcWireMessage>("rpc2");
        const transport: TransportAdapter = {
            send: (message, peerId) => {
                return rpcAction.send(message, { target: peerId });
            },
            onMessage: (handler) => {
                return rpcAction.onMessage((data, { peerId }) => {
                    handler(data, peerId);
                });
            },
            onPeerJoin: (handler) => {
                return subscribeTrysteroPeerEvents(room, {
                    onJoin: (peerId) => {
                        this._onPeerJoin(peerId);
                        handler(peerId);
                    },
                });
            },
            onPeerLeave: (handler) => {
                return subscribeTrysteroPeerEvents(room, {
                    onLeave: (peerId) => {
                        this._onPeerLeave(peerId);
                        handler(peerId);
                    },
                });
            },
        };
        this._rpcRoom?.close();
        this._rpcRoom = new TrysteroRpcRoom({
            ...resolveTrysteroRpcOptions(this.settings),
            transport,
            canAcceptRequest: async (peerId, method) => {
                if (method === toRpcMethodName("!reqAuth")) return true;
                return (await this.isAcceptablePeer(peerId)) === true;
            },
            onProtocolWarning: (message, peerId) => {
                Logger(`RPC Protocol warning${peerId ? ` from ${peerId}` : ""}: ${message}`, LOG_LEVEL_VERBOSE);
            },
        });
        this._env.events.emitEvent(EVENT_P2P_CONNECTED);
        void this.dispatchConnectionStatus();
    }

    async startService(bindings: BindableObject[] = [], beforeAdvertisement?: () => void) {
        if (!this.isEnabled) {
            Logger(this._env.translate("P2P.NotEnabled"), LOG_LEVEL_NOTICE);
            return;
        }
        const servingDB = createHostingDB(this._env);
        this._bindingObjects = [...bindings, servingDB];
        this._bindingObjects.forEach((b) => {
            this.serveObject(b);
        });
        // Allow a caller to replace an ordinary binding with a specialised
        // handler before peers are told that this room is ready.
        beforeAdvertisement?.();
        this._roomReady = true;
        await Promise.resolve(this.sendAdvertisement());
    }

    /** Subscribe attempt-scoped diagnostic collectors; the returned cleanup only removes this attempt's subscriptions. */
    private subscribeAttemptDiagnostics(): () => void {
        this._peerConnectionEventCleanup();
        const statusCleanup = subscribeConnectionStatus((status) => {
            // Subscribe for statics
            this._diagStats = status;
            void this.dispatchConnectionStatus();
        });
        this._peerStatusEventCleanup = statusCleanup;
        const failureCleanup = subscribeFailureDiagnosis((status) => {
            Logger(`[P2P] Connection failure detected: ${status.userMessage}`, LOG_LEVEL_NOTICE);
        });
        this._peerFailureAnalysisCleanup = failureCleanup;
        return () => {
            if (this._peerStatusEventCleanup === statusCleanup) {
                statusCleanup();
                this._peerStatusEventCleanup = undefined;
            }
            if (this._peerFailureAnalysisCleanup === failureCleanup) {
                failureCleanup();
                this._peerFailureAnalysisCleanup = undefined;
            }
        };
    }

    /**
     * Acquire one room synchronously: create it, register error reporting
     * before any await, and install the scoped pending-release hook. The
     * caller awaits getSelf() itself so ownership can be checked and handed
     * off inline, with no await after the check and no ownership gap.
     */
    private acquireRoomForStart(
        options: ReturnType<typeof generateJoinRoomOptions>,
        roomId: string
    ): { room: Room; unsubscribeRoomError: () => void; releasePendingRoomNow: () => Promise<void> } {
        const room = this.createRoom(options, roomId);
        const unsubscribeRoomError = room.onError((error) => {
            if (!this._hostLifetimeEnded)
                reportP2PDiagnostic(this._env.reportDiagnostic, {
                    category: "relay",
                    code: "room-join-error",
                    reason: "transport-error",
                });
            Logger("Some peer Failed to join Trystero room");
            this.logTransportError(error);
        });
        const releaseRoomErrorSubscription = (): void => {
            unsubscribeRoomError();
            if (this._roomErrorUnsubscribe === unsubscribeRoomError) {
                this._roomErrorUnsubscribe = undefined;
            }
        };
        let pendingReleasePromise: Promise<void> | undefined;
        const releasePendingRoomNow = (): Promise<void> => {
            pendingReleasePromise ??= (async (): Promise<void> => {
                releaseRoomErrorSubscription();
                try {
                    await room.leave().catch((): void => undefined);
                } finally {
                    if (this._pendingRoomRelease === releasePendingRoomNow) {
                        this._pendingRoomRelease = undefined;
                    }
                }
            })();
            return pendingReleasePromise;
        };
        this._pendingRoomRelease = releasePendingRoomNow;
        return { room, unsubscribeRoomError, releasePendingRoomNow };
    }

    async start(bindings: BindableObject[] = [], beforeAdvertisement?: () => void) {
        // Establish this operation's generation before the first await so a
        // close() issued immediately after start() cancels it. Releasing the
        // previous transport below must not bump the generation (that would
        // cancel this very start); only the latest operation may publish.
        const generation = ++this._lifecycleGeneration;
        await this.releaseForRestart();
        if (generation !== this._lifecycleGeneration || this._hostLifetimeEnded) {
            return;
        }
        if (!this.settings.P2P_Enabled) {
            Logger(this._env.translate("P2P.NotEnabled"), LOG_LEVEL_NOTICE);
            return;
        }
        const options = generateJoinRoomOptions(this.settings);
        const roomId = this.settings.P2P_roomID;
        const cleanupAttemptDiagSubscriptions = this.subscribeAttemptDiagnostics();
        let acquired;
        try {
            acquired = this.acquireRoomForStart(options, roomId);
        } catch (error) {
            cleanupAttemptDiagSubscriptions();
            throw error;
        }
        // Trystero 0.27 generates this peer's identity lazily; the peerId is
        // only known once getSelf() resolves. Peers may join during this
        // await, so subscriptions registered at handoff replay existing
        // peers. The room is not published as serving until the check below.
        let peerId: string;
        try {
            peerId = (await acquired.room.getSelf()).peerId;
        } catch (error) {
            await acquired.releasePendingRoomNow();
            cleanupAttemptDiagSubscriptions();
            throw error;
        }
        if (generation !== this._lifecycleGeneration || this._hostLifetimeEnded) {
            await acquired.releasePendingRoomNow();
            cleanupAttemptDiagSubscriptions();
            return;
        }
        // Synchronous handoff with no await after the generation check: the
        // pending hook stays installed until ownership is published here, so
        // a close issued in any earlier gap still releases this room.
        this._room = acquired.room;
        if (this._pendingRoomRelease === acquired.releasePendingRoomNow) {
            this._pendingRoomRelease = undefined;
        }
        this._roomErrorUnsubscribe = acquired.unsubscribeRoomError;
        this._serverPeerId = peerId;
        this._activeRoomId = roomId;
        this.onAfterJoinRoom();
        void this.dispatchConnectionStatus();
        await this.startService(bindings, beforeAdvertisement);
    }

    private logTransportError(error: unknown): void {
        if (this.settings.P2P_iceServers !== undefined) {
            Logger("Managed P2P transport error details were omitted.", LOG_LEVEL_VERBOSE);
            return;
        }
        Logger(error, LOG_LEVEL_VERBOSE);
    }

    /**
     * @deprecated Use serveFunction or serveObject instead. This is only for backward compatibility and may be removed in the future.
     * @param type
     * @param func
     */
    serveFunction<T extends JsonLike[], U>(type: string, func: (peerId: string, ...args: T) => U | Promise<U>) {
        // Logger(`Serving function: ${type}`, LOG_LEVEL_VERBOSE);
        this.assignedFunctions.set(type, func);
        this._rpcRoom?.register<T, U>(toRpcMethodName(type), async (peerId: string, ...args: T) => {
            return await Promise.resolve(func.apply(this, [peerId, ...args]));
        });
    }

    /** Serve one function whose finite work can observe caller cancellation. */
    serveCancellationAwareFunction<T extends JsonLike[], U>(
        type: string,
        func: (context: RpcRequestContext, peerId: string, ...args: T) => U | Promise<U>
    ) {
        this._rpcRoom?.registerCancellable<T, U>(
            toRpcMethodName(type),
            async (context, peerId, ...args) => await Promise.resolve(func(context, peerId, ...args))
        );
    }

    serveObject<T>(obj: BindableObject<T>) {
        const keys = Object.keys(obj) as (keyof BindableObject<T>)[];
        keys.forEach((key) => {
            if (key.toString().startsWith("_")) return;
            const func = (obj[key] as (...args: JsonLike[]) => JsonLike).bind(obj);
            // Logger(`Serving function: ${key.toString()}`, LOG_LEVEL_VERBOSE);
            this.assignedFunctions.set(key.toString(), func);
            this._rpcRoom?.register(toRpcMethodName(key.toString()), async (_peerId, ...args) => {
                return await Promise.resolve(func(...args));
            });
        });
    }

    __onResponse(data: Response, peerId: string) {
        const peer = this.clients.get(peerId);
        if (!peer) {
            Logger(`Response from unknown peer ${peerId}`, LOG_LEVEL_VERBOSE);
            return;
        }
        peer.__onResponse(data);
    }

    async __onRequest(data: Request, peerId: string) {
        try {
            const func = this.assignedFunctions.get(data.type);
            if (typeof func !== "function")
                throw new Error(`Cannot serve function ${data.type}, no function provided or I am only a client`);
            const r = (await Promise.resolve(func.apply(this, data.args))) as JsonLike;
            await this.__send({ type: data.type, seq: data.seq, direction: DIRECTION_RESPONSE, data: r }, peerId);
        } catch (e) {
            if (e instanceof ResponsePreventedError) {
                Logger(`Serving function: [FAILED] ${data.type}: Response prevented.`, LOG_LEVEL_VERBOSE);
                return;
            }
            Logger(`Serving function: [FAILED] ${data.type} sending back the failure information`, LOG_LEVEL_VERBOSE);
            Logger(e instanceof Error ? e.message : e, LOG_LEVEL_VERBOSE);

            await this.__send(
                {
                    type: data.type,
                    seq: data.seq,
                    direction: DIRECTION_RESPONSE,
                    data: undefined,
                    // This deprecated path predates RpcRoom, but it has the same
                    // JSON boundary and therefore must not send a native Error.
                    error: asRpcErrorShape(e),
                },
                peerId
            );
        }
    }
    async close() {
        this._lifecycleGeneration += 1;
        // A room still resolving its identity is not published yet; release
        // it now so its (appId, roomId) reservation frees before close returns.
        await this.releaseTransportResources();
        await this.dispatchConnectionStatus();
    }

    getConnection(peerId: string) {
        if (this.clients.has(peerId)) {
            return this.clients.get(peerId)!;
        }
        if (!this._knownAdvertisements.has(peerId)) {
            throw new Error(`Unknown Peer ${peerId}`);
        }
        const client = new TrysteroReplicatorP2PClient(this, peerId);
        this.clients.set(peerId, client);
        return client;
    }

    get rpcRoom() {
        return this._rpcRoom;
    }
}

export { TrysteroReplicatorP2PServer as P2PHost };
