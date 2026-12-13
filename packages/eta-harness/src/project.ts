import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The markers a checkout leaves at its root: git's, and jj's. */
const REPO_MARKERS = [".git", ".jj"] as const;

/** The project root memory scanning uses: the nearest checkout (git or jj), or cwd outside one. */
export function projectRootOf(cwd: string): string {
  const start = resolve(cwd);
  let dir = start;
  for (;;) {
    if (REPO_MARKERS.some((marker) => existsSync(join(dir, marker))))
      return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/** The project's `AGENTS.md`, as an absolute path, when it is a file. */
export function agentsFileOf(cwd: string): string | undefined {
  const path = join(projectRootOf(cwd), "AGENTS.md");
  try {
    return statSync(path).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}
