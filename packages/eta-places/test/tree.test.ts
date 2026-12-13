/**
 * A directory handed over whole (an artifact, a tool's tree): which of the files in it are the
 * content and which are someone's tooling, on a real temporary filesystem.
 */
import type { TreeLimits } from "../src";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listTree } from "../src";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eta-tree-"));
  made.push(dir);
  return dir;
}

const limits: TreeLimits = { files: 100, bytes: 1_048_576, label: "a site" };

describe("a directory handed over whole", () => {
  it("leaves a jj checkout's internals out, beside git's or on their own", async () => {
    const root = await scratch();
    await mkdir(join(root, "pure", ".jj", "repo"), { recursive: true });
    await writeFile(join(root, "pure", ".jj", "repo", "op_store"), "x");
    await writeFile(join(root, "pure", "index.html"), "<html></html>");
    expect((await listTree(root, "pure", limits)).map((e) => e.name)).toEqual([
      "index.html",
    ]);

    await mkdir(join(root, "colocated", ".git"), { recursive: true });
    await mkdir(join(root, "colocated", ".jj"), { recursive: true });
    await writeFile(join(root, "colocated", ".git", "HEAD"), "ref: x");
    await writeFile(join(root, "colocated", ".jj", "repository"), "x");
    await writeFile(join(root, "colocated", "app.css"), "x");
    expect(
      (await listTree(root, "colocated", limits)).map((e) => e.name),
    ).toEqual(["app.css"]);
  });
});
