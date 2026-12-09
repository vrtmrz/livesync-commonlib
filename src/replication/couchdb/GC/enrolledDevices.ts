import { assertLocalGCRemote, readLocalGCPosition, type GCDeviceIdentity } from "@lib/replication/GC/localGenerationState.ts";
import { isConflictError } from "@lib/common/utils.doc.ts";
import { throwIfAborted } from "@lib/common/cancellation.ts";
import { GCLockConflictError, GCStateError } from "@lib/replication/GC/errors.ts";
import { physicalDatabaseId } from "@lib/pouchdb/physicalDatabaseId.ts";
import { assertCouchDBGCRemoteAccepted, type CouchDBGCSettings } from "./remoteAcceptance.ts";
import {
    COUCHDB_GC_CONTROL_ID,
    isGCDeviceIdentity,
    readCouchDBGCControl,
    isSameGCMember,
    type CouchDBGCControl,
    type GCControlExpectation,
} from "./controlDocument.ts";

/** The remote identity and optional observed state required to change device membership. */
export interface GCMembershipContext extends CouchDBGCSettings {
    remote: PouchDB.Database;
    remoteId: string;
    local?: PouchDB.Database;
    /** Control revision observed when the membership action was offered. */
    expectedControl?: GCControlExpectation;
    /** Cancel the write when the host no longer owns the selected target. */
    signal?: AbortSignal;
}

type MembershipOperation = "enrol" | "rejoin" | "remove";

/** Reject a stale observation or a control document locked for collection. */
function assertMembershipCanChange(
    control: CouchDBGCControl | undefined,
    expectedControl: GCControlExpectation | undefined
): void {
    if (expectedControl !== undefined) {
        const changed = expectedControl.exists ? control?._rev !== expectedControl.rev : control !== undefined;
        if (changed) {
            throw new GCLockConflictError("The Coordinated GC status changed. Please refresh and try again.");
        }
    }
    if (control && control.state !== "open") {
        throw new GCLockConflictError("Coordinated GC membership is locked during collection.");
    }
}

/** Plan the membership edit, returning no replacement for an exact enrolment. */
function nextMembership(
    members: readonly GCDeviceIdentity[],
    member: GCDeviceIdentity,
    operation: MembershipOperation
): GCDeviceIdentity[] | undefined {
    const existing = members.find(({ deviceId }) => deviceId === member.deviceId);
    const exact = existing && isSameGCMember(existing, member);
    if (operation === "remove") {
        if (!exact) {
            throw new GCStateError("This Coordinated GC member is no longer enrolled.");
        }
    } else if (exact) {
        return undefined;
    } else {
        const conflictsWithDevice = operation === "enrol" ? existing !== undefined : existing === undefined;
        if (conflictsWithDevice || members.some(({ databaseId }) => databaseId === member.databaseId)) {
            throw new GCStateError("The Coordinated GC device or database ID conflicts with membership.");
        }
    }
    const remaining = members.filter(({ deviceId }) => deviceId !== member.deviceId);
    return operation === "remove" ? remaining : [...remaining, { deviceId: member.deviceId, databaseId: member.databaseId }];
}

/** Apply a membership change only to the revision the caller observed. */
async function changeMembership(context: GCMembershipContext, member: GCDeviceIdentity, operation: MembershipOperation) {
    if (!isGCDeviceIdentity(member)) {
        throw new GCStateError("A valid Coordinated GC device and database ID are required.");
    }
    const { remote, remoteId, local, expectedControl, signal } = context;
    throwIfAborted(signal);
    await assertCouchDBGCRemoteAccepted(remote, remoteId, context);
    if (local) {
        assertLocalGCRemote(await readLocalGCPosition(local), remoteId, await physicalDatabaseId(local));
    }
    const control = await readCouchDBGCControl(remote);
    assertMembershipCanChange(control, expectedControl);
    const next = nextMembership(control?.members ?? [], member, operation);
    if (!next) {
        return;
    }
    // The control may have been read from a replacement database at the same URL.
    await assertCouchDBGCRemoteAccepted(remote, remoteId, context);
    throwIfAborted(signal);
    try {
        await remote.put({
            _id: COUCHDB_GC_CONTROL_ID,
            state: "open",
            completedGeneration: 0,
            ...control,
            members: next,
        });
    } catch (error) {
        if (error && typeof error === "object" && isConflictError(error)) {
            throw new GCLockConflictError("The Coordinated GC membership changed during the update.", {
                cause: error,
                status: 409,
            });
        }
        throw error;
    }
}

/** Enrol the device or create the remote's initial control record. */
export const enrolGCDevice = (context: GCMembershipContext, member: GCDeviceIdentity) =>
    changeMembership(context, member, "enrol");
/** Replace an existing membership with the current physical database after rebuilding. */
export const rejoinGCDevice = (context: GCMembershipContext, member: GCDeviceIdentity) =>
    changeMembership(context, member, "rejoin");
/** Withdraw the selected device from the remote's Coordinated GC membership. */
export const removeGCDevice = (context: GCMembershipContext, member: GCDeviceIdentity) =>
    changeMembership(context, member, "remove");
