import { joinDelimitedList, splitDelimitedList } from "octagonal-wheels/string";
import type { CustomRegExpSource, CustomRegExpSourceList } from "./models/shared.type.util";
import type { ObsidianLiveSyncSettings } from "./models/setting.type";
import { SETTING_VERSION_FILE_REGEXP_LISTS } from "./models/setting.const";

// The no-op regular expression is followed by an unmatched ")" so the full
// format header cannot be the start of a valid legacy expression.
const FILE_REGEXP_LIST_HEADER = "(?:LSRLV2){0})";

export const FILE_REGEXP_SETTING_DELIMITERS = {
    syncOnlyRegEx: "|[]|",
    syncIgnoreRegEx: "|[]|",
    syncInternalFilesIgnorePatterns: ",",
    syncInternalFilesTargetPatterns: ",",
    syncInternalFileOverwritePatterns: ",",
} as const;

type FileRegExpListDelimiter = (typeof FILE_REGEXP_SETTING_DELIMITERS)[keyof typeof FILE_REGEXP_SETTING_DELIMITERS];
export const FILE_REGEXP_SETTING_KEYS = Object.keys(
    FILE_REGEXP_SETTING_DELIMITERS
) as (keyof typeof FILE_REGEXP_SETTING_DELIMITERS)[];

function isFileRegExpListDelimiter(delimiter: string): delimiter is FileRegExpListDelimiter {
    return delimiter === "|[]|" || delimiter === ",";
}

/** Keep the format's minimum schema version on a settings snapshot about to be serialised. */
export function ensureFileRegExpListSchemaVersion(settings: Partial<ObsidianLiveSyncSettings>): void {
    const { settingVersion } = settings;
    if (Number.isSafeInteger(settingVersion) && settingVersion >= SETTING_VERSION_FILE_REGEXP_LISTS) {
        return;
    }
    if (FILE_REGEXP_SETTING_KEYS.some((key) => String(settings[key] ?? "").startsWith(FILE_REGEXP_LIST_HEADER))) {
        settings.settingVersion = SETTING_VERSION_FILE_REGEXP_LISTS;
    }
}

export function constructCustomRegExpList<D extends string>(
    items: CustomRegExpSource[],
    delimiter: D
): CustomRegExpSourceList<D> {
    const sources = items.map((item) => String(item));
    if (isFileRegExpListDelimiter(delimiter) && sources.length > 0) {
        return (FILE_REGEXP_LIST_HEADER + JSON.stringify(sources)) as CustomRegExpSourceList<D>;
    }
    return joinDelimitedList(sources, delimiter) as CustomRegExpSourceList<D>;
}

export function splitCustomRegExpList<D extends string>(
    list: CustomRegExpSourceList<D>,
    delimiter: D
): CustomRegExpSource[] {
    const source = String(list ?? "");
    if (!isFileRegExpListDelimiter(delimiter) || !source.startsWith(FILE_REGEXP_LIST_HEADER)) {
        return splitDelimitedList(source, delimiter) as CustomRegExpSource[];
    }
    const items: unknown = JSON.parse(source.slice(FILE_REGEXP_LIST_HEADER.length));
    if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) {
        throw new SyntaxError("Expected an array of strings in the file regular expression list.");
    }
    return items.filter((item) => item.length > 0) as CustomRegExpSource[];
}

export function migrateFileRegExpList<D extends FileRegExpListDelimiter>(
    list: CustomRegExpSourceList<D>,
    delimiter: D
): CustomRegExpSourceList<D> {
    if (String(list).startsWith(FILE_REGEXP_LIST_HEADER)) {
        return list;
    }
    return constructCustomRegExpList(splitCustomRegExpList(list, delimiter), delimiter);
}
