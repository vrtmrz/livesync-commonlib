import { describe, expect, it, vi } from "vitest";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import { DEFAULT_SETTINGS, type FilePathWithPrefix } from "@lib/common/types";
import { clearOfflineScannerLastSeen } from "./fileStatus";

describe("clearOfflineScannerLastSeen", () => {
    it("refuses to write old observations to a store selected while waiting for the save lock", async () => {
        const writing = promiseWithResolvers<void>();
        const finishWrite = promiseWithResolvers<void>();
        const original = {
            get: vi.fn(async () => ({ "first.md": 100, "second.md": 200, "keep.md": 300 })),
            set: vi.fn(async () => {
                writing.resolve();
                await finishWrite.promise;
            }),
        };
        const replacement = {
            get: vi.fn(async () => ({ "replacement.md": 400 })),
            set: vi.fn(async () => {}),
        };
        let active: typeof original | typeof replacement = original;
        const host = {
            services: {
                setting: { currentSettings: () => DEFAULT_SETTINGS },
                keyValueDB: {
                    get kvDB() {
                        return active;
                    },
                },
            },
        } as unknown as Parameters<typeof clearOfflineScannerLastSeen>[0];

        const first = clearOfflineScannerLastSeen(host, "first.md" as FilePathWithPrefix);
        await writing.promise;
        const second = clearOfflineScannerLastSeen(host, "second.md" as FilePathWithPrefix);
        const settled = Promise.allSettled([second]);
        active = replacement;
        finishWrite.resolve();

        await first;
        expect(await settled).toEqual([{ status: "rejected", reason: expect.any(Error) }]);
        expect(original.set).toHaveBeenCalledExactlyOnceWith("fileStatusMap", { "second.md": 200, "keep.md": 300 });
        expect(replacement.get).not.toHaveBeenCalled();
        expect(replacement.set).not.toHaveBeenCalled();
    });
});
