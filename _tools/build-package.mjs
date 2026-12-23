#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";

import { build } from "esbuild";
import { assertIos15Compatible } from "./ios-compatibility.mjs";
import { extractImportSpecifiers } from "./package-boundary.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const packageDirectory = resolve(root, ".package");
const outputDirectory = resolve(packageDirectory, "dist");
const sourceDirectory = resolve(root, "src");
const sourceManifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const inventory = JSON.parse(await readFile(resolve(root, "docs/migration/downstream-imports.json"), "utf8"));

async function collectFiles(directory, predicate = () => true) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) files.push(...(await collectFiles(path, predicate)));
        else if (entry.isFile() && predicate(path)) files.push(path);
    }
    return files;
}

async function compileTypeScriptModules() {
    const modulePaths = await collectFiles(sourceDirectory, (path) => {
        const relativePath = relative(sourceDirectory, path).split(sep).join("/");
        return (
            path.endsWith(".ts") &&
            !path.endsWith(".d.ts") &&
            !/(?:\.unit)?\.(?:spec|test)\.ts$/u.test(path) &&
            !relativePath.startsWith("cli/")
        );
    });
    await build({
        bundle: false,
        entryPoints: modulePaths,
        format: "esm",
        outbase: sourceDirectory,
        outdir: outputDirectory,
        platform: "node",
        target: "es2022",
        tsconfig: resolve(root, "tsconfig.json"),
    });
}

async function bundleInlineWorker() {
    const workerResult = await build({
        bundle: true,
        entryPoints: [resolve(sourceDirectory, "worker/bg.worker.ts")],
        external: ["crypto"],
        format: "iife",
        platform: "browser",
        target: "es2022",
        write: false,
    });
    const workerCode = workerResult.outputFiles[0].text;
    // The host bundler sees only a string once this script is embedded.
    assertIos15Compatible(workerCode, "bg.worker.ts (inline Worker)", "script");
    const inlineWorkerPlugin = {
        name: "commonlib-inline-worker",
        setup(buildContext) {
            buildContext.onResolve({ filter: /bg\.worker\.ts\?worker&inline$/ }, () => ({
                namespace: "commonlib-inline-worker",
                path: "bg.worker.ts",
            }));
            buildContext.onLoad({ filter: /.*/, namespace: "commonlib-inline-worker" }, () => ({
                contents: `const workerSource = ${JSON.stringify(workerCode)};
export default function createWorker() {
    const blob = new Blob([workerSource], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    try {
        return new Worker(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}`,
                loader: "js",
            }));
        },
    };

    await build({
        bundle: true,
        entryPoints: [resolve(sourceDirectory, "worker/bgWorker.ts")],
        external: ["crypto"],
        format: "esm",
        outfile: resolve(outputDirectory, "worker/bgWorker.js"),
        packages: "external",
        platform: "browser",
        plugins: [inlineWorkerPlugin],
        target: "es2022",
        tsconfig: resolve(root, "tsconfig.json"),
    });
}

async function sourceTargetForAlias(specifier) {
    const sourcePathWithExtension = specifier.slice("@lib/".length);
    if (sourcePathWithExtension.endsWith(".json")) return sourcePathWithExtension;
    const sourcePath = sourcePathWithExtension.replace(/\.(?:ts|js)$/u, "");
    if (sourcePath.endsWith(".svelte")) return `${sourcePath}.js`;
    const directTarget = `${sourcePath}.js`;
    if (await pathExists(resolve(outputDirectory, directTarget))) return directTarget;
    const indexTarget = `${sourcePath}/index.js`;
    if (await pathExists(resolve(outputDirectory, indexTarget))) return indexTarget;
    return directTarget;
}

function relativeModuleSpecifier(fromPath, targetRelativePath) {
    let path = relative(dirname(fromPath), resolve(outputDirectory, targetRelativePath)).split(sep).join("/");
    if (!path.startsWith(".")) path = `./${path}`;
    return path;
}

async function pathExists(path) {
    try {
        await readFile(path);
        return true;
    } catch {
        return false;
    }
}

async function rewriteSpecifier(fromPath, specifier) {
    if (specifier.startsWith("@lib/")) {
        return relativeModuleSpecifier(fromPath, await sourceTargetForAlias(specifier));
    }
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) return specifier;
    if (specifier.includes("?")) return specifier;
    if (/\.(?:ts|tsx|mts|cts)$/u.test(specifier)) return specifier.replace(/\.(?:ts|tsx|mts|cts)$/u, ".js");

    const existingTarget = resolve(dirname(fromPath), specifier);
    if (await pathExists(existingTarget)) return specifier;
    const directTarget = resolve(dirname(fromPath), `${specifier}.js`);
    if (await pathExists(directTarget)) return `${specifier}.js`;
    const indexTarget = resolve(dirname(fromPath), specifier, "index.js");
    if (await pathExists(indexTarget)) return `${specifier.replace(/\/$/u, "")}/index.js`;
    return specifier;
}

async function rewriteModuleSpecifiers() {
    const modulePaths = await collectFiles(outputDirectory, (path) => path.endsWith(".js") || path.endsWith(".d.ts"));
    const patterns = [
        /(\bfrom\s+)(["'])([^"']+)(\2)/gu,
        /(\bimport\s*)(["'])([^"']+)(\2)/gu,
        /(\bimport\s*\(\s*)(["'])([^"']+)(\2)(\s*\))/gu,
    ];
    for (const path of modulePaths) {
        let source = await readFile(path, "utf8");
        for (const pattern of patterns) {
            const matches = [...source.matchAll(pattern)];
            for (const match of matches.reverse()) {
                const rewritten = await rewriteSpecifier(path, match[3]);
                if (rewritten === match[3]) continue;
                const start = match.index + match[1].length + 1;
                source = `${source.slice(0, start)}${rewritten}${source.slice(start + match[3].length)}`;
            }
        }
        await writeFile(path, source);
    }
}

function exportTarget(sourcePath) {
    return {
        types: `./dist/${sourcePath}.d.ts`,
        import: `./dist/${sourcePath}.js`,
        default: `./dist/${sourcePath}.js`,
    };
}

function compiledCompatibilityPath(sourcePath) {
    return sourcePath === "managers/adapters" || sourcePath === "serviceModules/adapters"
        ? `${sourcePath}/index`
        : sourcePath;
}

function createExports() {
    const exports = {
        ".": exportTarget("index"),
        "./browser": exportTarget("platform/browser/index"),
        "./conflicts": exportTarget("conflicts"),
        "./context": exportTarget("context"),
        "./diagnostics": exportTarget("diagnostics/index"),
        "./hashing": exportTarget("hashing"),
        "./node": exportTarget("platform/node/index"),
        "./p2p": exportTarget("p2p/index"),
        "./replication": exportTarget("replication/index"),
        "./rpc": exportTarget("rpc/index"),
        "./remote-configurations": exportTarget("remoteConfigurations"),
        "./settings": exportTarget("settings"),
        "./storage": exportTarget("storage"),
        "./setup-uri": exportTarget("setupUri"),
        "./ui-commands": exportTarget("uiCommands"),
    };
    for (const sourcePath of inventory.compatibility) {
        exports[`./compat/${sourcePath}`] =
            sourcePath === "worker/bgWorker"
                ? {
                      types: "./dist/worker/bgWorker.d.ts",
                      browser: "./dist/worker/bgWorker.js",
                      node: "./dist/worker/bgWorker.direct.js",
                      default: "./dist/worker/bgWorker.direct.js",
                  }
                : exportTarget(compiledCompatibilityPath(sourcePath));
    }
    exports["./package.json"] = "./package.json";
    return exports;
}

function createTypesVersions(exports) {
    const mappings = {};
    for (const [exportPath, target] of Object.entries(exports)) {
        if (exportPath === "." || exportPath === "./package.json") continue;
        if (typeof target !== "object" || typeof target.types !== "string") {
            throw new Error(`Public export '${exportPath}' has no declaration target.`);
        }
        mappings[exportPath.slice(2)] = [target.types.replace(/^\.\//u, "")];
    }
    // The exports map remains canonical; this mirrors it for legacy TypeScript resolvers.
    return { "*": mappings };
}

async function writePackageManifest() {
    const exports = createExports();
    const manifest = {
        name: sourceManifest.name,
        version: sourceManifest.version,
        description: sourceManifest.description,
        type: "module",
        types: "./dist/index.d.ts",
        license: sourceManifest.license,
        repository: sourceManifest.repository,
        publishConfig: {
            access: "public",
            tag: "next",
        },
        files: ["dist", "docs", "README.md", "LICENSE"],
        sideEffects: [
            "./dist/pouchdb/pouchdb-browser.js",
            "./dist/pouchdb/pouchdb-http.js",
            "./dist/pouchdb/pouchdb-test.js",
        ],
        imports: {
            "#worker": {
                browser: "./dist/worker/bgWorker.js",
                node: "./dist/worker/bgWorker.direct.js",
                default: "./dist/worker/bgWorker.direct.js",
            },
        },
        exports,
        typesVersions: createTypesVersions(exports),
        dependencies: sourceManifest.dependencies,
        peerDependencies: { svelte: sourceManifest.devDependencies.svelte },
        peerDependenciesMeta: { svelte: { optional: true } },
        engines: sourceManifest.engines,
    };
    await writeFile(resolve(packageDirectory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function copyStaticFiles() {
    const jsonPaths = await collectFiles(sourceDirectory, (path) => path.endsWith(".json"));
    for (const path of jsonPaths) {
        const target = resolve(outputDirectory, relative(sourceDirectory, path));
        await mkdir(dirname(target), { recursive: true });
        await cp(path, target);
    }
    const readmePath = (await pathExists(resolve(root, "README.md")))
        ? resolve(root, "README.md")
        : resolve(root, "readme.md");
    await cp(readmePath, resolve(packageDirectory, "README.md"));
    await cp(resolve(root, "LICENSE"), resolve(packageDirectory, "LICENSE"));
    await mkdir(resolve(packageDirectory, "docs"), { recursive: true });
    for (const document of [
        "conflict-resolution.md",
        "database-diagnostics.md",
        "journal-receive-recovery.md",
        "development.md",
        "offline-scanner.md",
        "p2p-transport-lifecycle.md",
        "platform-standard-io.md",
        "platform-storage.md",
        "design_docs/storage_path_resolution.md",
        "adr/2026_11_shared_storage_path_resolution.md",
        "adr/2026_12_inline_note_sunset.md",
        "proven-in-use.md",
        "remote-configurations.md",
        "remote-feature-compatibility.md",
        "releasing.md",
        "service-feature-composition.md",
        "settings-lifecycle.md",
        "setup-uri.md",
        "storage-events-and-reflection.md",
        "unicode-path-identity.md",
    ]) {
        const target = resolve(packageDirectory, "docs", document);
        await mkdir(dirname(target), { recursive: true });
        await cp(resolve(root, "docs", document), target);
    }
}

async function normalisePackagePermissions() {
    const manifest = JSON.parse(await readFile(resolve(packageDirectory, "package.json"), "utf8"));
    const executablePaths = new Set(
        (typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {})).map((path) =>
            path.replace(/^\.\//u, "")
        )
    );

    const visit = async (directory) => {
        await chmod(directory, 0o755);
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const path = resolve(directory, entry.name);
            if (entry.isDirectory()) {
                await visit(path);
                continue;
            }
            if (!entry.isFile()) continue;
            const packagePath = relative(packageDirectory, path).split(sep).join("/");
            await chmod(path, executablePaths.has(packagePath) ? 0o755 : 0o644);
        }
    };

    await visit(packageDirectory);
}

async function validateOutput() {
    const manifest = JSON.parse(await readFile(resolve(packageDirectory, "package.json"), "utf8"));
    const missingTargets = [];
    const visitTarget = async (key, value) => {
        if (typeof value === "string") {
            if (value.startsWith("./") && !(await pathExists(resolve(packageDirectory, value)))) {
                missingTargets.push(`${key}: ${value}`);
            }
            return;
        }
        for (const [condition, target] of Object.entries(value)) await visitTarget(`${key}.${condition}`, target);
    };
    for (const [key, value] of Object.entries(manifest.exports)) await visitTarget(key, value);
    for (const [key, value] of Object.entries(manifest.imports)) await visitTarget(key, value);
    if (missingTargets.length > 0) throw new Error(`Missing package targets:\n${missingTargets.join("\n")}`);

    const modulePaths = await collectFiles(outputDirectory, (path) => path.endsWith(".js") || path.endsWith(".d.ts"));
    const forbidden = [];
    const missingRelativeImports = [];
    for (const path of modulePaths) {
        const source = await readFile(path, "utf8");
        if (source.includes("@lib/") || source.includes('from "@/') || source.includes("?worker")) {
            forbidden.push(relative(packageDirectory, path).split(sep).join("/"));
        }
        for (const specifier of extractImportSpecifiers(source)) {
            if (!specifier.startsWith(".") || specifier.includes("?")) continue;
            if (!(await pathExists(resolve(dirname(path), specifier)))) {
                missingRelativeImports.push(`${relative(packageDirectory, path).split(sep).join("/")}: ${specifier}`);
            }
        }
    }
    if (forbidden.length > 0) throw new Error(`Unresolved source-only imports:\n${forbidden.join("\n")}`);
    if (missingRelativeImports.length > 0) {
        throw new Error(`Missing relative package imports:\n${missingRelativeImports.join("\n")}`);
    }
}

await rm(packageDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });
execFileSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], {
    cwd: root,
    stdio: "inherit",
});
await compileTypeScriptModules();
await bundleInlineWorker();
await copyStaticFiles();
await rewriteModuleSpecifiers();
await writePackageManifest();
await normalisePackagePermissions();
await validateOutput();

console.log(
    `Built ${sourceManifest.name}@${sourceManifest.version} with ${inventory.compatibility.length} explicit compatibility exports.`
);
