/**
 * A plugin's files as something that can be compared and hashed on the primary host.
 *
 * Its identity is the hash of its contents: paths, whether each is executable, and the bytes. That
 * is what a session's stamp names, so a file that changes reopens the sessions using it. Plugin
 * files are no longer copied to remote daemons; remote sessions access them centrally through Host
 * `eta_plugin`.
 */
import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isWithin, PluginError } from "./plugin-package";

/** What one plugin may hold; past this it is not hashed. */
const PLUGIN_MAX_BYTES = 128 * 1024 * 1024;

interface FileEntry {
  /** Relative to the root, with `/`. */
  path: string;
  /** Where to read it: a symlink inside the plugin is followed. */
  source: string;
  executable: boolean;
  size: number;
  mtimeMs: number;
}

/**
 * The files of a plugin, sorted. A symlink that leaves the plugin is left out (§4.1), and so are
 * `.git` and `.jj`, which are how a directory came here and not part of what it is.
 */
function pluginFiles(root: string): FileEntry[] {
  const files: FileEntry[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (prefix === "" && (name === ".git" || name === ".jj")) continue;
      const path = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      let real = path;
      if (lstatSync(path).isSymbolicLink()) {
        try {
          real = realpathSync(path);
        } catch {
          continue;
        }
        if (!isWithin(root, real)) continue;
      }
      const stat = statSync(real);
      if (stat.isDirectory()) {
        if (seen.has(real)) continue;
        seen.add(real);
        walk(real, rel);
      } else if (stat.isFile()) {
        files.push({
          path: rel,
          source: real,
          executable: (stat.mode & 0o111) !== 0,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  };
  walk(root, "");
  return files;
}

/** What says the files may have changed, without reading them. */
export function pluginSignature(root: string): string {
  return pluginFiles(root)
    .map((file) => `${file.path}:${file.size}:${file.mtimeMs}`)
    .join("\n");
}

/** The hash of a plugin's contents. */
export function pluginHash(root: string): string {
  const files = pluginFiles(root);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > PLUGIN_MAX_BYTES)
    throw new PluginError(
      `it holds ${Math.ceil(total / 1024 / 1024)} MiB, more than the ${PLUGIN_MAX_BYTES / 1024 / 1024} MiB a plugin may`,
    );
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${file.size}\0`);
    hash.update(readFileSync(file.source));
  }
  return hash.digest("hex");
}
