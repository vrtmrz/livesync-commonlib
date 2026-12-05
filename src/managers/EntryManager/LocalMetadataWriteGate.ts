type Operation<T> = () => T | PromiseLike<T>;
type Release = () => void;
type WaiterKind = "metadata-write" | "gc-transition";

interface Waiter {
    kind: WaiterKind;
    resolve: (release: Release) => void;
}

/**
 * Allows independent Metadata writes to overlap while giving a generation transition
 * an exclusive interval over the same local database handle.
 */
class LocalMetadataWriteGate {
    private activeMetadataWrites = 0;
    private activeGCTransition = false;
    private readonly waiting: Waiter[] = [];

    async withMetadataWrite<T>(operation: Operation<T>): Promise<T> {
        return await this.withPermit("metadata-write", operation);
    }

    async withGCTransition<T>(operation: Operation<T>): Promise<T> {
        return await this.withPermit("gc-transition", operation);
    }

    private async withPermit<T>(kind: WaiterKind, operation: Operation<T>): Promise<T> {
        const release = await this.acquire(kind);
        try {
            return await operation();
        } finally {
            release();
        }
    }

    private acquire(kind: WaiterKind): Promise<Release> {
        if (this.canStart(kind)) return Promise.resolve(this.start(kind));
        return new Promise((resolve) => {
            this.waiting.push({ kind, resolve });
            this.drain();
        });
    }

    private canStart(kind: WaiterKind): boolean {
        if (this.waiting.length > 0 || this.activeGCTransition) return false;
        return kind === "metadata-write" || this.activeMetadataWrites === 0;
    }

    private start(kind: WaiterKind): Release {
        if (kind === "gc-transition") {
            this.activeGCTransition = true;
        } else {
            this.activeMetadataWrites++;
        }

        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (kind === "gc-transition") {
                this.activeGCTransition = false;
            } else {
                this.activeMetadataWrites--;
            }
            this.drain();
        };
    }

    private drain(): void {
        if (this.activeGCTransition || this.activeMetadataWrites > 0 || this.waiting.length === 0) return;

        if (this.waiting[0].kind === "gc-transition") {
            const waiter = this.waiting.shift()!;
            waiter.resolve(this.start(waiter.kind));
            return;
        }

        while (this.waiting[0]?.kind === "metadata-write") {
            const waiter = this.waiting.shift()!;
            waiter.resolve(this.start(waiter.kind));
        }
    }
}

const gatesByDatabase = new WeakMap<object, LocalMetadataWriteGate>();

function gateFor(database: object): LocalMetadataWriteGate {
    let gate = gatesByDatabase.get(database);
    if (!gate) {
        gate = new LocalMetadataWriteGate();
        gatesByDatabase.set(database, gate);
    }
    return gate;
}

/** Run a normal Metadata mutation while allowing other normal mutations to overlap. */
export function withLocalMetadataWrite<T>(database: object, operation: Operation<T>): Promise<T> {
    return gateFor(database).withMetadataWrite(operation);
}

/** Exclude normal Metadata mutations for the full local generation transition. */
export function withLocalGCTransition<T>(database: object, operation: Operation<T>): Promise<T> {
    return gateFor(database).withGCTransition(operation);
}
