import { LOG_LEVEL_VERBOSE, Logger } from "octagonal-wheels/common/logger";
import { SETTING_KEY_JOINED_DEVICE_NAME } from "@lib/common/models/shared.const.ts";
import type { IConfigService } from "@lib/services/base/IService.ts";

/** Longest joined-device name retained, counted in Unicode code points. */
export const JOINED_DEVICE_NAME_MAX_LENGTH = 64;

// Control characters, line separators, and bidirectional overrides could disturb the surrounding text of a list.
const UNSAFE_CHARACTERS = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

/**
 * Reduce a chosen or recorded device name to one bounded line of display text.
 *
 * Names are recorded by other devices, so a host must not assume that a remote
 * value was normalised before it was written.
 *
 * @returns The normalised name, or an empty string when the value is not text or has no visible content.
 */
export function normaliseJoinedDeviceName(value: unknown): string {
    if (typeof value !== "string") return "";
    const singleLine = value.replace(UNSAFE_CHARACTERS, " ").replace(/\s+/gu, " ").trim();
    return [...singleLine].slice(0, JOINED_DEVICE_NAME_MAX_LENGTH).join("").trim();
}

/**
 * Read the name which this device records on a central remote.
 *
 * The name is only descriptive. A failed read must not stop synchronisation or
 * erase the recorded name, so it is reported separately from an unset name.
 *
 * @returns The name, an empty string when no name is set, or `undefined` when the value could not be read.
 */
export async function readJoinedDeviceName(config: Pick<IConfigService, "getValue">): Promise<string | undefined> {
    try {
        return normaliseJoinedDeviceName(await config.getValue(SETTING_KEY_JOINED_DEVICE_NAME, ""));
    } catch (error) {
        Logger("Could not read the name of this device. The recorded name is unchanged.", LOG_LEVEL_VERBOSE);
        Logger(error, LOG_LEVEL_VERBOSE);
        return undefined;
    }
}

/**
 * Keep this device's name while reconstruction selects another local database.
 *
 * Device-local values are scoped by the database suffix, which reconstruction can
 * change. The same device continues in the new database, so its name must follow.
 * The earlier value stays in place in case reconstruction does not finish. A
 * failure to copy this descriptive value must not stop reconstruction.
 */
export async function keepJoinedDeviceName(
    config: Pick<IConfigService, "getValue" | "setValue" | "delete">,
    selectDatabase: () => Promise<void>
): Promise<void> {
    const name = await readJoinedDeviceName(config);
    await selectDatabase();
    if (name === undefined || name === (await readJoinedDeviceName(config))) return;
    try {
        if (name === "") {
            await config.delete(SETTING_KEY_JOINED_DEVICE_NAME);
        } else {
            await config.setValue(SETTING_KEY_JOINED_DEVICE_NAME, name);
        }
    } catch (error) {
        Logger("Could not keep the name of this device for the selected database.", LOG_LEVEL_VERBOSE);
        Logger(error, LOG_LEVEL_VERBOSE);
    }
}
