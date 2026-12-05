import type { GcLocalBinding } from "./localBinding.ts";

/** The applied generation of a physical database that has imported GC tombstones. */
export type AppliedGCPosition = { remoteId: string; lastAppliedGC: number };

/** The position used to decide whether a physical database may exchange documents. */
export type PhysicalGCPosition =
    | { kind: "unbound" }
    | { kind: "applying"; remoteId: string }
    | ({ kind: "applied" } & AppliedGCPosition);

/** The local-only checkpoint header shared by the CouchDB and P2P providers. */
export type LocalGCCheckpoint = GcLocalBinding & {
    _rev: string;
    lastAppliedGC: number;
    applyingGeneration?: number;
    rechecks: unknown;
};
