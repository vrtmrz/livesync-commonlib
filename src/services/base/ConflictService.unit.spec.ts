import { describe, expect, it, vi } from "vitest";
import type { FilePathWithPrefix } from "@lib/common/types";
import { EVENT_CONFLICT_DETECTED, EVENT_CONFLICT_RESOLVED } from "@lib/events/coreEvents";
import { InjectableConflictService } from "../implements/injectable/InjectableConflictService";
import { createServiceContext } from "./ServiceBase";

const a = "a.md" as FilePathWithPrefix;
const b = "b.md" as FilePathWithPrefix;

describe("ConflictService observations", () => {
    it("publishes only transitions and counts paths independently of the check queue", () => {
        const service = new InjectableConflictService(createServiceContext());
        const emit = vi.spyOn(service.context.events, "emitEvent");
        service.reportConflictStatus(a, false);
        expect(service.unresolvedConflictCount.value).toBeUndefined();
        service.reportConflictStatus(a, true);
        service.reportConflictStatus(a, true);
        service.reportConflictStatus(b, true);
        expect(service.unresolvedConflictCount.value).toBe(2);
        service.reportConflictStatus(a, false);
        service.reportConflictStatus(a, false);
        expect(service.unresolvedConflictCount.value).toBe(1);
        expect(service.conflictProcessQueueCount.value).toBe(0);
        expect(emit.mock.calls).toEqual([
            [EVENT_CONFLICT_DETECTED, a],
            [EVENT_CONFLICT_DETECTED, b],
            [EVENT_CONFLICT_RESOLVED, a],
        ]);
    });

    it("prefers live reports to stale scan results in both directions", async () => {
        const service = new InjectableConflictService(createServiceContext());
        async function* paths() {
            service.reportConflictStatus(a, false);
            service.reportConflictStatus(b, true);
            yield a;
        }
        const result = await service.scanConflictStatus(paths(), new AbortController().signal);
        expect(result).toEqual(new Set([b]));
        expect(service.unresolvedConflictCount.value).toBe(1);
    });

    it("discards a replaced database's scan without losing new observations", async () => {
        const service = new InjectableConflictService(createServiceContext());
        service.reportConflictStatus(a, true);
        async function* paths() {
            yield a;
            service.resetConflictStatus();
            expect(service.unresolvedConflictCount.value).toBeUndefined();
            service.reportConflictStatus(b, true);
        }
        expect(await service.scanConflictStatus(paths(), new AbortController().signal)).toBeUndefined();
        expect(service.unresolvedConflictCount.value).toBe(1);
        service.reportConflictStatus(b, false);
        expect(service.unresolvedConflictCount.value).toBe(0);
    });

    it("keeps live observations across a failed scan and clears them on a successful empty scan", async () => {
        const service = new InjectableConflictService(createServiceContext());
        async function* paths() {
            yield a;
            service.reportConflictStatus(b, true);
            throw new Error("scan failed");
        }
        const { signal } = new AbortController();
        await expect(service.scanConflictStatus(paths(), signal)).rejects.toThrow("scan failed");
        expect(service.unresolvedConflictCount.value).toBe(1);
        await service.scanConflictStatus((async function* () {})(), signal);
        expect(service.unresolvedConflictCount.value).toBe(0);
    });
});
