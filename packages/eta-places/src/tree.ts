/**
 * A directory handed over whole: every file under it, with its path relative to the directory.
 *
 * `publish_artifact` reads the directory it publishes with this, on the machine its session runs
 * on: the host for its own sessions, a daemon for the sessions it holds (which then sends the
 * files to the host). The rules are the same on both, so a directory is refused for the same
 * reasons wherever it is: symbolic links are refused rather than followed, since a tree that has
 * one is a tree whose contents depend on where it was read; `.git`, `.jj`, `node_modules` and
 * `.DS_Store` are someone's tooling and left out; and the limits are checked against the sizes the
 * filesystem reports before anything is read, so a huge tree is refused without being loaded.
 */
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

/** What a directory may hold, and how a refusal names it ("a site"). */
export interface TreeLimits {
  /** Files in it (directories do not count). */
  files: number;
  /** Their total size in bytes, as stored, not as encoded for a wire. */
  bytes: number;
  /** What the directory is, as a refusal says it: "a site may have at most 5000 files". */
  label: string;
  /** Said after "<path> is not a directory: ". */
  hint?: string | undefined;
}

/** A refusal the caller can act on: what is wrong with the directory, said plainly. */
export class TreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TreeError";
  }
}

/** A file found under the directory, not read yet. */
export interface TreeEntry {
  /** A relative path with `/` separators. */
  name: string;
  /** Where it is on this machine. */
  path: string;
  /** Its size as the filesystem reported it. */
  size: number;
}

/** Somebody's tooling, not the content. */
const SKIPPED = new Set([".git", ".jj", "node_modules", ".DS_Store"]);

export const mib = (bytes: number): string =>
  `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;

/** A filesystem failure, said as a refusal. */
async function ask<T>(what: string, pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    throw new TreeError(
      `${what}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The files under a directory, sorted by name, within limits. A relative `path` is taken against
 * `cwd`. The directory itself may be reached through a link; what is inside it may not.
 */
export async function listTree(
  cwd: string,
  path: string,
  limits: TreeLimits,
  signal?: AbortSignal,
): Promise<TreeEntry[]> {
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  const root = await ask(`cannot read ${path}`, realpath(absolute));
  const info = await ask(`cannot read ${path}`, stat(root));
  if (!info.isDirectory()) {
    throw new TreeError(
      `${path} is not a directory${limits.hint === undefined ? "" : `: ${limits.hint}`}`,
    );
  }
  const found: TreeEntry[] = [];
  let declared = 0;
  const walk = async (directory: string, prefix: string): Promise<void> => {
    signal?.throwIfAborted();
    const entries = await ask(
      `cannot read ${prefix === "" ? path : prefix}`,
      readdir(directory, { withFileTypes: true }),
    );
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (SKIPPED.has(entry.name)) continue;
      const name = `${prefix}${entry.name}`;
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink())
        throw new TreeError(`symbolic links cannot be published: ${name}`);
      if (entry.isDirectory()) {
        await walk(full, `${name}/`);
        continue;
      }
      if (found.length >= limits.files)
        throw new TreeError(
          `${limits.label} may have at most ${limits.files} files`,
        );
      const size = (await ask(`cannot read ${name}`, lstat(full))).size;
      declared += size;
      if (declared > limits.bytes)
        throw new TreeError(
          `${limits.label} may be at most ${mib(limits.bytes)} in all`,
        );
      found.push({ name, path: full, size });
    }
  };
  await walk(root, "");
  return found;
}

/** One file of a listed tree, read. */
export async function readTreeFile(
  entry: TreeEntry,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return new Uint8Array(
    await ask(`cannot read ${entry.name}`, readFile(entry.path, { signal })),
  );
}
