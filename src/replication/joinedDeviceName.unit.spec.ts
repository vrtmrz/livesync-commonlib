import { describe, expect, it, vi } from "vitest";
import { SETTING_KEY_JOINED_DEVICE_NAME } from "@lib/common/types.ts";
import {
    JOINED_DEVICE_NAME_MAX_LENGTH,
    keepJoinedDeviceName,
    normaliseJoinedDeviceName,
    readJoinedDeviceName,
} from "./joinedDeviceName.ts";

describe("normaliseJoinedDeviceName", () => {
    it.each([
        ["  Home server  ", "Home server"],
        ["書斎の Mac", "書斎の Mac"],
        ["first\r\nsecond\tthird", "first second third"],
        ["safe\u202Eesrever\u2069", "safe esrever"],
        [" \n\u0000 ", ""],
    ])("reduces %j to one line of text", (value, expected) => {
        expect(normaliseJoinedDeviceName(value)).toBe(expected);
    });

    it.each([undefined, null, 42, {}, ["name"]])("treats the non-text value %j as unset", (value) => {
        expect(normaliseJoinedDeviceName(value)).toBe("");
    });

    it("limits the length without splitting a surrogate pair", () => {
        const name = normaliseJoinedDeviceName("💻".repeat(JOINED_DEVICE_NAME_MAX_LENGTH + 1));
        expect(name).toBe("💻".repeat(JOINED_DEVICE_NAME_MAX_LENGTH));
    });
});

describe("readJoinedDeviceName", () => {
    it("reads the normalised device-local value", async () => {
        const getValue = vi.fn(async () => " Laptop ");
        await expect(readJoinedDeviceName({ getValue } as never)).resolves.toBe("Laptop");
        expect(getValue).toHaveBeenCalledWith(SETTING_KEY_JOINED_DEVICE_NAME, "");
    });

    it("distinguishes an unreadable value from an unset name", async () => {
        const unset = { getValue: vi.fn(async () => "") };
        const failing = { getValue: vi.fn().mockRejectedValue(new Error("storage unavailable")) };
        await expect(readJoinedDeviceName(unset as never)).resolves.toBe("");
        await expect(readJoinedDeviceName(failing as never)).resolves.toBeUndefined();
    });
});

describe("keepJoinedDeviceName", () => {
    function createScopedConfig() {
        const values = new Map<string, string>();
        let scope = "old";
        const key = (name: string) => `${scope}-${name}`;
        return {
            values,
            select: vi.fn(async () => void (scope = "new")),
            config: {
                getValue: vi.fn(async (name: string) => values.get(key(name)) ?? ""),
                setValue: vi.fn(async (name: string, value: string) => void values.set(key(name), value)),
                delete: vi.fn(async (name: string) => void values.delete(key(name))),
            },
        };
    }

    it("copies the name to the selected database and retains the earlier value", async () => {
        const { config, select, values } = createScopedConfig();
        values.set(`old-${SETTING_KEY_JOINED_DEVICE_NAME}`, "Laptop");
        await keepJoinedDeviceName(config as never, select);
        expect(values.get(`new-${SETTING_KEY_JOINED_DEVICE_NAME}`)).toBe("Laptop");
        expect(values.get(`old-${SETTING_KEY_JOINED_DEVICE_NAME}`)).toBe("Laptop");
    });

    it("does not revive a stale name for an unnamed device", async () => {
        const { config, select, values } = createScopedConfig();
        values.set(`new-${SETTING_KEY_JOINED_DEVICE_NAME}`, "Stale");
        await keepJoinedDeviceName(config as never, select);
        expect(values.size).toBe(0);
    });

    it("does not write when the selected database already has the same name", async () => {
        const { config, select } = createScopedConfig();
        await keepJoinedDeviceName(config as never, select);
        expect(select).toHaveBeenCalledOnce();
        expect(config.setValue).not.toHaveBeenCalled();
        expect(config.delete).not.toHaveBeenCalled();
    });

    it("selects the database when the name cannot be read or written", async () => {
        const failure = vi.fn().mockRejectedValue(new Error("storage unavailable"));
        const select = vi.fn(async () => undefined);
        const setValue = vi.fn();
        await keepJoinedDeviceName({ getValue: failure, setValue, delete: setValue } as never, select);
        expect(setValue).not.toHaveBeenCalled();
        const getValue = vi.fn().mockResolvedValueOnce("Laptop").mockResolvedValue("");
        await keepJoinedDeviceName({ getValue, setValue: failure } as never, select);
        expect(failure).toHaveBeenCalledTimes(2);
        expect(select).toHaveBeenCalledTimes(2);
    });

    it("propagates a failure to select the database", async () => {
        const { config } = createScopedConfig();
        await expect(
            keepJoinedDeviceName(config as never, () => Promise.reject(new Error("selection failed")))
        ).rejects.toThrow("selection failed");
        expect(config.setValue).not.toHaveBeenCalled();
    });
});
