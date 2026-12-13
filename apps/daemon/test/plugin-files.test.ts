/** A plugin's identity: content hashing and signature checks. */
import { chmodSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pluginHash, pluginSignature } from "../src";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), "eta-files-")));
  dirs.push(dir);
  return dir;
}

async function tree(files: Record<string, string>): Promise<string> {
  const root = await temp();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe("a plugin's hash", () => {
  it("is the contents: the same files hash the same, wherever they are", async () => {
    const a = await tree({ "a.txt": "1", "b/c.txt": "2" });
    const b = await tree({ "b/c.txt": "2", "a.txt": "1" });
    expect(pluginHash(a)).toBe(pluginHash(b));
  });

  it("moves with a byte, a name or the executable bit, and not with .git", async () => {
    const root = await tree({ "a.txt": "1" });
    const first = pluginHash(root);
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "HEAD"), "ref");
    expect(pluginHash(root)).toBe(first);
    if (process.platform !== "win32") {
      // Windows NTFS has no POSIX executable bit, so chmod 0o755 does not change st_mode & 0o111.
      chmodSync(join(root, "a.txt"), 0o755);
      expect(pluginHash(root)).not.toBe(first);
    }
    expect(pluginHash(await tree({ "a.txt": "2" }))).not.toBe(first);
    expect(pluginHash(await tree({ "b.txt": "1" }))).not.toBe(first);
  });

  it("leaves out .jj at the root, and keeps a nested one", async () => {
    const root = await tree({ "a.txt": "1" });
    const first = pluginHash(root);
    await mkdir(join(root, ".jj"));
    await writeFile(join(root, ".jj", "repo"), "store");
    expect(pluginHash(root)).toBe(first);
    await mkdir(join(root, "sub", ".jj"), { recursive: true });
    await writeFile(join(root, "sub", ".jj", "repo"), "store");
    expect(pluginHash(root)).not.toBe(first);
  });

  it("leaves out a symlink that leaves the plugin, and follows one that stays", async () => {
    const outside = await tree({ secret: "do not send" });
    const root = await tree({ "a.txt": "1" });
    const plain = pluginHash(root);
    await symlink(join(outside, "secret"), join(root, "leak"));
    expect(pluginHash(root)).toBe(plain);
    const plainSig = pluginSignature(root);
    await symlink(join(root, "a.txt"), join(root, "link.txt"));
    expect(pluginHash(root)).not.toBe(plain);
    expect(pluginSignature(root)).not.toBe(plainSig);
  });

  it("survives a symlink loop", async () => {
    const root = await tree({ "a/b.txt": "1" });
    await symlink(join(root, "a"), join(root, "a", "loop"));
    expect(typeof pluginHash(root)).toBe("string");
  });
});

describe("a plugin's signature", () => {
  it("changes when a file does, without reading it", async () => {
    const root = await tree({ "a.txt": "1" });
    const before = pluginSignature(root);
    expect(pluginSignature(root)).toBe(before);
    await writeFile(join(root, "a.txt"), "22");
    expect(pluginSignature(root)).not.toBe(before);
  });
});
