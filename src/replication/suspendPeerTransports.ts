import type { IReplicationService } from "@lib/services/base/IService.ts";

type ResumeTransport = () => Promise<void>;

async function resumeTransports(callbacks: readonly ResumeTransport[]): Promise<void> {
    const outcomes = await Promise.allSettled(callbacks.map(async (resume) => await resume()));
    for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
            throw outcome.reason;
        }
    }
}

/** Suspend every registered peer transport and roll back all successful suspensions on failure. */
export async function suspendPeerTransports(
    replication: Pick<IReplicationService, "suspendPeerTransport">
): Promise<ResumeTransport> {
    const outcomes = await replication.suspendPeerTransport();
    const resumes = outcomes.filter((outcome): outcome is ResumeTransport => typeof outcome === "function");
    const failure = outcomes.find((outcome) => outcome instanceof Error);
    if (failure) {
        try {
            await resumeTransports(resumes);
        } finally {
            throw failure;
        }
    }
    return () => resumeTransports(resumes);
}
