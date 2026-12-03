import ignore, { type Ignore } from "ignore";

interface CompiledRuleFile {
    lines: readonly string[];
    byDirectory: Map<string, Ignore>;
}

const compiledRuleFiles = new WeakMap<readonly string[], CompiledRuleFile>();
const utf8 = new TextEncoder();

function asGitBytes(text: string): string {
    if (!/[\u0080-\uFFFF]/.test(text)) {
        return text;
    }
    // Git's wildmatch uses UTF-8 bytes and folds ASCII case. Represent non-ASCII
    // bytes as single code units outside JavaScript's case-folding ranges.
    return Array.from(utf8.encode(text), (byte) => String.fromCharCode(byte < 0x80 ? byte : 0xe000 + byte - 0x80)).join("");
}

function rebaseRule(line: string, scope: string): string | undefined {
    if (!scope) {
        return line;
    }
    if (line.startsWith("#")) {
        return undefined;
    }
    const negation = line.startsWith("!") ? "!" : "";
    const pattern = line.slice(negation.length);
    const patternWithoutTrailingSpaces = pattern.replace(/ +$/, "");
    if (!patternWithoutTrailingSpaces || patternWithoutTrailingSpaces === "/") {
        return undefined;
    }

    // A leading or interior slash anchors the pattern to its ignore file.
    // A basename-only rule, including a trailing-slash rule, applies at any depth.
    if (pattern.startsWith("/")) {
        return negation + scope + pattern.slice(1);
    }
    const hasInteriorSlash = patternWithoutTrailingSpaces.slice(0, -1).includes("/");
    const prefix = hasInteriorSlash ? scope : scope + "**/";
    return negation + prefix + pattern;
}

function matcherForRuleFile(rules: readonly string[], directory: string): Ignore {
    let compiled = compiledRuleFiles.get(rules);
    if (
        !compiled ||
        (compiled.lines !== rules &&
            (compiled.lines.length !== rules.length || compiled.lines.some((line, index) => line !== rules[index])))
    ) {
        compiled = { lines: Object.isFrozen(rules) ? rules : [...rules], byDirectory: new Map() };
        compiledRuleFiles.set(rules, compiled);
    }
    const { byDirectory } = compiled;
    const cached = byDirectory.get(directory);
    if (cached) {
        return cached;
    }
    const scope = directory ? "/" + directory.replace(/[\\*?[\]]/g, "\\$&") + "/" : "";
    const patterns: string[] = [];
    rules.forEach((line, index) => {
        const rule = index === 0 ? line.replace(/^\uFEFF/, "") : line;
        const rebased = rebaseRule(rule.replace(/\r$/, ""), scope);
        if (rebased !== undefined) {
            patterns.push(asGitBytes(rebased));
        }
    });
    const matcher = ignore({ ignorecase: true }).add(patterns);
    byDirectory.set(directory, matcher);
    return matcher;
}

function isRelativeIgnorePath(path: string): boolean {
    return ignore.isPathValid(path) && !/(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(path);
}

/**
 * Evaluates one rule file against a path relative to that file's directory.
 * Returns true for an explicit inclusion, false for an exclusion, and
 * undefined when the path receives no decision.
 */
export function isAccepted(path: string, rules: readonly string[]): boolean | undefined {
    if (!isRelativeIgnorePath(path)) {
        return false;
    }
    const { ignored, unignored } = matcherForRuleFile(rules, "").test(asGitBytes(path));
    if (ignored) {
        return false;
    }
    return unignored ? true : undefined;
}

/**
 * Applies the configured ignore files to a Vault path using Git's rule syntax.
 * The first configured name has priority when rules at the same depth conflict.
 */
export async function isAcceptedAll(
    path: string,
    ignoreFiles: string[],
    getList: (path: string) => Promise<readonly string[] | false>
): Promise<boolean> {
    if (ignoreFiles.length === 0) {
        return true;
    }
    const relativePath = path.replace(/^\//, "");
    if (!isRelativeIgnorePath(relativePath)) {
        return false;
    }

    const parents = relativePath.replace(/\/$/, "").split("/").slice(0, -1);
    const namesByIncreasingPriority = ignoreFiles.slice().reverse();
    const matcher = ignore({ ignorecase: true });
    let directory = "";
    for (const segment of ["", ...parents]) {
        directory = directory ? directory + "/" + segment : segment;
        if (directory && matcher.ignores(asGitBytes(directory + "/"))) {
            return false;
        }
        for (const name of namesByIncreasingPriority) {
            const rules = await getList(directory + "/" + name);
            if (rules !== false) {
                matcher.add(matcherForRuleFile(rules, directory));
            }
        }
    }
    return !matcher.ignores(asGitBytes(relativePath));
}
