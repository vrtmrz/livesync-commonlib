import { splitPathNamespace } from "@lib/common/pathNamespace.ts";
import { getWebCrypto } from "@lib/mods.ts";
import {
    type AnyEntry,
    type DocumentID,
    type EntryHasPath,
    type FilePath,
    type FilePathWithPrefix,
    FLAGMD_REDFLAG,
    FLAGMD_REDFLAG2,
    FLAGMD_REDFLAG3,
    PREFIX_OBFUSCATED,
    PREFIXMD_LOGFILE,
    FLAGMD_REDFLAG2_HR,
    FLAGMD_REDFLAG3_HR,
    PREFIXMD_LOGFILE_UC,
} from "@lib/common/types.ts";
import { memorizeFuncWithLRUCache } from "@lib/common/utils.ts";
import { uint8ArrayToHexString, writeString } from "./convert.ts";
import { CHeader } from "@lib/common/models/fileaccess.const";
import { computeKeyedId } from "@lib/common/idDerivation.ts";
// --- path utilities
export function isValidFilenameInWidows(filename: string): boolean {
    // eslint-disable-next-line no-control-regex
    const regex = /[\u0000-\u001f]|[\\":?<>|*#]/g;
    if (regex.test(filename)) return false;
    const win = /(\\|\/)(COM\d|LPT\d|CON|PRN|AUX|NUL|CLOCK$)($|\.)/gi;
    if (win.test(filename)) return false;
    return true;
}
export function isValidFilenameInDarwin(filename: string): boolean {
    // eslint-disable-next-line no-control-regex
    const regex = /[\u0000-\u001f]/g;
    return !regex.test(filename);
}
export function isValidFilenameInLinux(filename: string): boolean {
    // eslint-disable-next-line no-control-regex
    const regex = /[\u0000-\u001f]/g;
    return !regex.test(filename);
}
export function isValidFilenameInAndroid(filename: string): boolean {
    // In principle, Android can handle the path as like Linux, but most devices mount the storage in VFAT.
    // eslint-disable-next-line no-control-regex
    const regex = /[\u0000-\u001f]|[\\":?<>|*#]/g;
    return !regex.test(filename);
}

export function isFilePath(path: FilePath | FilePathWithPrefix): path is FilePath {
    return expandFilePathPrefix(path)[0] === "";
}
export function stripAllPrefixes(prefixedPath: FilePathWithPrefix): FilePath {
    // A file path has one namespace; further colons belong to its name.
    return stripPrefix(prefixedPath);
}
export function addPrefix(path: FilePath | FilePathWithPrefix, prefix: string): FilePathWithPrefix {
    if (prefix && path.startsWith(prefix)) return path;
    return `${prefix ?? ""}${path}` as FilePathWithPrefix;
}
export function expandFilePathPrefix(path: FilePathWithPrefix | FilePath): [string, FilePathWithPrefix] {
    const [prefix, body] = splitPathNamespace(path);
    return [prefix, body as FilePathWithPrefix];
}
/** Match a leading URI scheme, case-insensitively. Supply the scheme name without its colon. */
export function isSpecificSchemePath(path: string, scheme: string): boolean {
    return (
        scheme.length > 0 &&
        path[scheme.length] === ":" &&
        path.slice(0, scheme.length).toLowerCase() === scheme.toLowerCase()
    );
}

export function expandDocumentIDPrefix(id: DocumentID): [string, FilePathWithPrefix] {
    for (const prefix of [CHeader, PREFIX_OBFUSCATED]) {
        if (id.startsWith(prefix)) {
            return [prefix, id.substring(prefix.length) as FilePathWithPrefix];
        }
    }
    return expandFilePathPrefix(id as string as FilePathWithPrefix);
}

const _hashString = memorizeFuncWithLRUCache(async (key: string) => {
    const buff = writeString(key);
    const webcrypto = await getWebCrypto();
    // Derive the obfuscated document ID from this input.
    const digest = await webcrypto.subtle.digest("SHA-256", buff);
    return uint8ArrayToHexString(new Uint8Array(digest));
});

function hashString(key: string) {
    return _hashString(key);
}

export async function path2id_base(
    filenameSrc: FilePathWithPrefix | FilePath,
    obfuscatePassphrase: string | false,
    caseInsensitive: boolean,
    idDerivationKey?: string
): Promise<DocumentID> {
    if (filenameSrc.startsWith(PREFIX_OBFUSCATED)) return `${filenameSrc}` as DocumentID;
    let filename = `${filenameSrc}`;
    const newPrefix = obfuscatePassphrase ? PREFIX_OBFUSCATED : "";
    if (caseInsensitive) {
        filename = filename.toLowerCase();
    }

    let x = filename;
    if (x.startsWith("_")) x = "/" + x;

    if (!obfuscatePassphrase) {
        return (newPrefix + x) as DocumentID;
    }

    // obfuscating...
    const [prefix, body] = expandFilePathPrefix(x as FilePathWithPrefix);
    // Already Hashed
    if (body.startsWith(PREFIX_OBFUSCATED)) return (newPrefix + x) as DocumentID;
    const out = idDerivationKey
        ? await computeKeyedId(idDerivationKey, "document", filename)
        : await hashString(`${await hashString(obfuscatePassphrase)}:${filename}`);
    return (prefix + newPrefix + out) as DocumentID;
}

export function id2path_base(id: DocumentID, entry?: EntryHasPath): FilePathWithPrefix {
    if (entry && entry?.path) {
        return id2path_base(entry.path as string as DocumentID);
    }
    if (id.startsWith(PREFIX_OBFUSCATED)) throw new Error("Entry has been obfuscated!");
    const [prefix, body] = expandDocumentIDPrefix(id);
    if (body.startsWith(PREFIX_OBFUSCATED)) throw new Error("Entry has been obfuscated!");
    if (body.startsWith("/")) {
        return body.substring(1) as FilePathWithPrefix;
    }
    return (prefix + body) as FilePathWithPrefix;
}

export function getPath(entry: AnyEntry) {
    return id2path_base(entry._id, entry);
}
export function getPathWithoutPrefix(entry: AnyEntry) {
    const f = getPath(entry);
    return stripAllPrefixes(f);
}
export function stripPrefix(prefixedPath: FilePathWithPrefix): FilePath {
    return expandFilePathPrefix(prefixedPath)[1] as FilePath;
}

export function shouldBeIgnored(filename: string): boolean {
    if (filename == FLAGMD_REDFLAG) {
        return true;
    }
    if (filename == FLAGMD_REDFLAG2) {
        return true;
    }
    if (filename == FLAGMD_REDFLAG2_HR) {
        return true;
    }
    if (filename == FLAGMD_REDFLAG3) {
        return true;
    }
    if (filename == FLAGMD_REDFLAG3_HR) {
        return true;
    }
    if (filename.startsWith(PREFIXMD_LOGFILE)) {
        return true;
    }
    if (filename.startsWith(PREFIXMD_LOGFILE_UC)) {
        return true;
    }
    return false;
}
export function isPlainText(filename: string): boolean {
    if (filename.endsWith(".md")) return true;
    if (filename.endsWith(".txt")) return true;
    if (filename.endsWith(".svg")) return true;
    if (filename.endsWith(".html")) return true;
    if (filename.endsWith(".csv")) return true;
    if (filename.endsWith(".css")) return true;
    if (filename.endsWith(".js")) return true;
    if (filename.endsWith(".xml")) return true;
    if (filename.endsWith(".canvas")) return true;
    return false;
}
export function shouldSplitAsPlainText(filename: string): boolean {
    if (filename.endsWith(".md")) return true;
    if (filename.endsWith(".txt")) return true;
    if (filename.endsWith(".canvas")) return true;
    return false;
}

export { isAccepted, isAcceptedAll } from "./ignoreRules.ts";
