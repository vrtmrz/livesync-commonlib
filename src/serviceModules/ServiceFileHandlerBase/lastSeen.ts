import { LOG_LEVEL_VERBOSE } from "octagonal-wheels/common/logger";
import type { FilePathWithPrefix } from "@lib/common/types";
import { ICHeader, ICXHeader, PSCHeader } from "@lib/common/models/fileaccess.const";
import { forgetOfflineScannerLastSeen } from "@lib/serviceFeatures/offlineScanner/fileStatus";
import { convertCase } from "@lib/serviceFeatures/offlineScanner/paths";
import type { FileHandlerContext } from "./context";

/**
 * Test whether the offline scanner compares this path, excluding internal, customisation, and plug-in storage paths.
 */
export function isScannedPath(path: string): boolean {
    return !path.startsWith(ICHeader) && !path.startsWith(ICXHeader) && !path.startsWith(PSCHeader);
}

/**
 * Forget the offline scanner's last-seen records of paths which no longer hold the observed file.
 * @param ctx - Captured services, including the optional key-value store.
 * @param paths - Storage paths emptied by a completed deletion or move.
 * @param destination - A path which now holds the file; a path sharing its comparison key is retained.
 * @remarks Hosts without the store retain the earlier behaviour. This never records a new observation, so it can
 * only make a later scan restore a file instead of deleting it. Failures are logged and never change the result of
 * the file operation.
 */
export async function forgetLastSeen(
    ctx: FileHandlerContext,
    paths: readonly FilePathWithPrefix[],
    destination?: FilePathWithPrefix
): Promise<void> {
    const store = ctx.lastSeenStore;
    if (!store) {
        return;
    }
    const settings = ctx.setting.currentSettings();
    const retained = destination === undefined ? undefined : convertCase(settings, destination);
    const targets = paths.filter((path) => isScannedPath(path) && convertCase(settings, path) !== retained);
    if (targets.length === 0) {
        return;
    }
    try {
        await forgetOfflineScannerLastSeen(store, settings, targets, ctx.host.log);
    } catch (error) {
        ctx.host.log(`Could not forget the last-seen record of ${targets.join(", ")}`, LOG_LEVEL_VERBOSE);
        ctx.host.log(error, LOG_LEVEL_VERBOSE);
    }
}
