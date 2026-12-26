import type { FilePathWithPrefix, ObsidianLiveSyncSettings } from "@lib/common/types";

export const EVENT_LAYOUT_READY = "layout-ready";
export const EVENT_PLUGIN_LOADED = "plugin-loaded";
export const EVENT_PLUGIN_UNLOADED = "plugin-unloaded";
export const EVENT_SETTING_SAVED = "setting-saved";
export const EVENT_FILE_RENAMED = "file-renamed";
export const EVENT_FILE_SAVED = "file-saved";
export const EVENT_LEAF_ACTIVE_CHANGED = "leaf-active-changed";

export const EVENT_DATABASE_REBUILT = "database-rebuilt";
/** The replication service has received an explicit transfer stop request. */
export const EVENT_REPLICATION_ABORT_REQUESTED = "replication-abort-requested";

/** Emitted by `AppLifecycleService.markIsReady()` each time it establishes application readiness. */
export const EVENT_APPLICATION_READY = "application-ready";

export const EVENT_LOG_ADDED = "log-added";

export const EVENT_REQUEST_OPEN_SETUP_URI = "request-open-setup-uri";
export const EVENT_REQUEST_COPY_SETUP_URI = "request-copy-setup-uri";
export const EVENT_REQUEST_SHOW_SETUP_QR = "request-show-setup-qr";

export const EVENT_REQUEST_RELOAD_SETTING_TAB = "reload-setting-tab";

export const EVENT_REQUEST_OPEN_PLUGIN_SYNC_DIALOG = "request-open-plugin-sync-dialog";

export const EVENT_FILE_CHANGED = "event-file-changed";

export const EVENT_REQUEST_OPEN_P2P_SETTINGS = "request-open-p2p-settings";
export const EVENT_REQUEST_OPEN_P2P = "request-open-p2p";
export const EVENT_REQUEST_CLOSE_P2P = "request-close-p2p";
export const EVENT_PLATFORM_UNLOADED = "platform-unloaded";

export const EVENT_ON_UNRESOLVED_ERROR = "on-unresolved-error";

export const EVENT_REQUEST_CHECK_REMOTE_SIZE = "request-check-remote-size";
export const EVENT_CONFLICT_CANCELLED = "conflict-cancelled";
/** A previously untracked path has a confirmed conflict. */
export const EVENT_CONFLICT_DETECTED = "conflict-detected";
/** A previously conflicted path has no remaining conflicting revisions. */
export const EVENT_CONFLICT_RESOLVED = "conflict-resolved";

// export const EVENT_FILE_CHANGED = "file-changed";

declare global {
    interface LSEvents {
        [EVENT_PLUGIN_LOADED]: undefined;
        [EVENT_PLUGIN_UNLOADED]: undefined;
        [EVENT_FILE_SAVED]: undefined;
        [EVENT_SETTING_SAVED]: ObsidianLiveSyncSettings;
        [EVENT_LAYOUT_READY]: undefined;
        [EVENT_FILE_CHANGED]: { file: FilePathWithPrefix; automated: boolean };
        [EVENT_FILE_RENAMED]: { newPath: FilePathWithPrefix; old: FilePathWithPrefix };

        [EVENT_DATABASE_REBUILT]: undefined;
        [EVENT_APPLICATION_READY]: undefined;
        [EVENT_REPLICATION_ABORT_REQUESTED]: undefined;
        [EVENT_REQUEST_OPEN_P2P_SETTINGS]: undefined;
        [EVENT_LEAF_ACTIVE_CHANGED]: undefined;
        [EVENT_REQUEST_OPEN_SETUP_URI]: undefined;
        [EVENT_REQUEST_COPY_SETUP_URI]: undefined;
        [EVENT_REQUEST_RELOAD_SETTING_TAB]: undefined;
        [EVENT_REQUEST_OPEN_PLUGIN_SYNC_DIALOG]: undefined;
        [EVENT_REQUEST_SHOW_SETUP_QR]: undefined;
        [EVENT_REQUEST_OPEN_P2P]: undefined;
        [EVENT_REQUEST_CLOSE_P2P]: undefined;
        [EVENT_PLATFORM_UNLOADED]: undefined;
        [EVENT_ON_UNRESOLVED_ERROR]: undefined;
        [EVENT_REQUEST_CHECK_REMOTE_SIZE]: undefined;
        [EVENT_CONFLICT_CANCELLED]: FilePathWithPrefix;
        [EVENT_CONFLICT_DETECTED]: FilePathWithPrefix;
        [EVENT_CONFLICT_RESOLVED]: FilePathWithPrefix;
    }
}
