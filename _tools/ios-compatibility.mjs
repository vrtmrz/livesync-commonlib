import { getLineInfo, parse } from "acorn";

function formatLocation(code, pos) {
    const { line, column } = getLineInfo(code, pos);
    return `line ${line}, column ${column + 1}`;
}

function fail(code, label, pos, feature) {
    throw new Error(`${label}: ${feature} is not supported in iOS 15 at ${formatLocation(code, pos)}`);
}

function hasLookbehind(pattern) {
    let inClass = false;
    for (let index = 0; index < pattern.length; index++) {
        const char = pattern[index];
        if (char === "\\") {
            index++;
            continue;
        }
        if (inClass) {
            if (char === "]") {
                inClass = false;
            }
            continue;
        }
        if (char === "[") {
            inClass = true;
            continue;
        }
        if (char === "(" && (pattern.startsWith("(?<=", index) || pattern.startsWith("(?<!", index))) {
            return true;
        }
    }
    return false;
}

function literalString(node) {
    if (node?.type === "Literal" && typeof node.value === "string") return node.value;
    if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return "";
}

export function assertIos15Compatible(code, label, sourceType = "module") {
    let ast;
    try {
        ast = parse(code, { ecmaVersion: "latest", sourceType });
    } catch (error) {
        const pos = typeof error?.pos === "number" ? error.pos : 0;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${label}: failed to parse at ${formatLocation(code, pos)}: ${message}`, { cause: error });
    }

    const visit = (node) => {
        if (!node || typeof node !== "object") {
            return;
        }
        if (Array.isArray(node)) {
            node.forEach(visit);
            return;
        }
        if (node.type === "StaticBlock") {
            fail(code, label, node.start, "Class static initialisation block (iOS 16.4+)");
        }
        let regexp = node.regex;
        if (
            (node.type === "CallExpression" || node.type === "NewExpression") &&
            node.callee.type === "Identifier" &&
            node.callee.name === "RegExp"
        ) {
            const [pattern, flags] = node.arguments;
            regexp = { pattern: literalString(pattern), flags: literalString(flags) };
        }
        if (regexp && hasLookbehind(regexp.pattern)) {
            fail(code, label, node.start, "RegExp lookbehind assertion (iOS 16.4+)");
        }
        if (regexp?.flags.includes("v")) {
            fail(code, label, node.start, "RegExp 'v' flag (iOS 17.0+)");
        }
        for (const child of Object.values(node)) {
            visit(child);
        }
    };
    visit(ast);
}
