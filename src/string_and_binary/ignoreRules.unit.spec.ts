import { describe, expect, it, vi } from "vitest";
import { isAccepted, isAcceptedAll } from "./path";

describe("Git ignore rules", () => {
    it.each([
        { rules: ["*.log"], path: "notes/.TRACE.LOG", accepted: false },
        { rules: ["/*.log"], path: "notes/trace.log", accepted: undefined },
        { rules: ["/*.log"], path: "trace.log", accepted: false },
        { rules: ["notes/{1..3}.md"], path: "notes/2.md", accepted: undefined },
        { rules: ["notes/[1-3].md"], path: "notes/2.md", accepted: false },
        { rules: ["build", "!build/keep.md"], path: "build/keep.md", accepted: false },
        { rules: ["build/*", "!build/keep.md"], path: "build/keep.md", accepted: true },
        { rules: ["!.gitkeep"], path: "notes/.gitkeep", accepted: true },
        { rules: ["build/"], path: "build", accepted: undefined },
        { rules: [" draft.md"], path: " draft.md", accepted: false },
        { rules: ["draft\\ "], path: "draft ", accepted: false },
        { rules: ["\\#draft.md"], path: "#draft.md", accepted: false },
        { rules: ["?.md"], path: "猫.md", accepted: undefined },
        { rules: ["???.md"], path: "猫.md", accepted: false },
        { rules: ["É.md"], path: "é.md", accepted: undefined },
        { rules: ["./"], path: "ending./file.md", accepted: undefined },
    ])("matches $path with $rules", ({ path, rules, accepted }) => {
        expect(isAccepted(path, rules)).toBe(accepted);
    });

    it("applies the nearer rule file and gives the first configured name priority in the same folder", async () => {
        const rules = new Map([
            ["/.gitignore", ["!same.md", "notes/restore.md", "blocked/"]],
            ["/.dockerignore", ["same.md", "docker.log"]],
            ["notes/.gitignore", ["!restore.md", "/only.md"]],
            ["blocked/.dockerignore", ["!keep.md"]],
        ]);
        const read = vi.fn(async (path: string) => rules.get(path) ?? false);

        await expect(isAcceptedAll("same.md", [".gitignore", ".dockerignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("same.md", [".dockerignore", ".gitignore"], read)).resolves.toBe(false);
        await expect(isAcceptedAll("notes/restore.md", [".gitignore", ".dockerignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("notes/docker.log", [".gitignore", ".dockerignore"], read)).resolves.toBe(false);
        await expect(isAcceptedAll("notes/only.md", [".gitignore", ".dockerignore"], read)).resolves.toBe(false);
        await expect(isAcceptedAll("notes/sub/only.md", [".gitignore", ".dockerignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("blocked/keep.md", [".gitignore", ".dockerignore"], read)).resolves.toBe(false);
        expect(read).not.toHaveBeenCalledWith("blocked/.dockerignore");
    });

    it("scopes rules to literal folder names and preserves directory-only rules with trailing spaces", async () => {
        const nestedRules = ["\uFEFF# comment", "", "/", "/outline.md", "scratch/   "];
        const read = async (path: string) => (path === "draft[1]/.gitignore" ? nestedRules : false);

        await expect(isAcceptedAll("draft[1]/outline.md", [".gitignore"], read)).resolves.toBe(false);
        await expect(isAcceptedAll("draft[1]/sub/outline.md", [".gitignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("draft[1]/sub/scratch/data.md", [".gitignore"], read)).resolves.toBe(false);
        await expect(isAcceptedAll("draft[1]/scratch", [".gitignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("draft[1]/other.md", [".gitignore"], read)).resolves.toBe(true);
    });

    it("lets a reachable rule file reopen an excluded child folder", async () => {
        const rules = new Map([
            ["/.gitignore", ["notes/deep/"]],
            ["notes/.gitignore", ["!/deep/"]],
            ["notes/deep/.gitignore", ["*.tmp"]],
        ]);
        const read = async (path: string) => rules.get(path) ?? false;

        await expect(isAcceptedAll("notes/deep/keep.md", [".gitignore"], read)).resolves.toBe(true);
        await expect(isAcceptedAll("notes/deep/scratch.tmp", [".gitignore"], read)).resolves.toBe(false);
    });
});
