import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentsFileOf, projectRootOf } from "../src/project";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "eta-project-"));
  const resolved = resolve(root);
  roots.push(resolved);
  return resolved;
}

describe("the project root", () => {
  it("uses the nearest git checkout above cwd", async () => {
    const root = await scratch();
    const outer = join(root, "outer");
    const repo = join(outer, "repo");
    const cwd = join(repo, "packages", "eta", "src");
    await mkdir(join(outer, ".git"), { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    expect(projectRootOf(cwd)).toBe(repo);
  });

  it("recognizes a git worktree whose .git entry is a file", async () => {
    const root = await scratch();
    const worktree = join(root, "worktree");
    const cwd = join(worktree, "packages", "eta");
    await mkdir(cwd, { recursive: true });
    await writeFile(
      join(worktree, ".git"),
      "gitdir: /somewhere/else/.git/worktrees/wt\n",
      "utf8",
    );
    expect(projectRootOf(cwd)).toBe(worktree);
  });

  it("uses cwd outside a checkout", async () => {
    const root = await scratch();
    expect(projectRootOf(root)).toBe(root);
  });

  it("uses the nearest jj checkout when git has nothing beside it", async () => {
    const root = await scratch();
    const outer = join(root, "outer");
    const repo = join(outer, "repo");
    const cwd = join(repo, "packages", "eta", "src");
    await mkdir(join(outer, ".jj"), { recursive: true });
    await mkdir(join(repo, ".jj", "repo"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    expect(projectRootOf(cwd)).toBe(repo);
  });

  it("recognizes a colocated checkout, with git and jj at the same root", async () => {
    const root = await scratch();
    const repo = join(root, "repo");
    const cwd = join(repo, "src");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".jj", "repo"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    expect(projectRootOf(cwd)).toBe(repo);
  });
});

describe("agents.md", () => {
  it("returns the absolute path only when the project root keeps a file", async () => {
    const root = await scratch();
    const repo = join(root, "repo");
    const cwd = join(repo, "src");
    const agents = join(repo, "AGENTS.md");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    expect(agentsFileOf(cwd)).toBeUndefined();

    await writeFile(agents, "PROJECT-SECRET\n", "utf8");
    expect(agentsFileOf(cwd)).toBe(agents);

    await rm(agents);
    await mkdir(agents);
    expect(agentsFileOf(cwd)).toBeUndefined();
  });

  it("resolves AGENTS.md in a git worktree with a .git file", async () => {
    const root = await scratch();
    const worktree = join(root, "worktree");
    const cwd = join(worktree, "src");
    const agents = join(worktree, "AGENTS.md");
    await mkdir(cwd, { recursive: true });
    await writeFile(
      join(worktree, ".git"),
      "gitdir: /somewhere/else/.git/worktrees/wt\n",
      "utf8",
    );
    await writeFile(agents, "WORKTREE-RULES\n", "utf8");
    expect(agentsFileOf(cwd)).toBe(agents);
  });

  it("resolves AGENTS.md directly under cwd outside a git checkout", async () => {
    const root = await scratch();
    const cwd = join(root, "plain");
    const agents = join(cwd, "AGENTS.md");
    await mkdir(cwd, { recursive: true });
    expect(agentsFileOf(cwd)).toBeUndefined();

    await writeFile(agents, "PLAIN-RULES\n", "utf8");
    expect(agentsFileOf(cwd)).toBe(agents);
  });
});
