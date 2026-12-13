/**
 * A command the panel shows is pasted into a terminal: it has to run there as it reads, with
 * paths that hold spaces and quotes, in the machine's own shell.
 */
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hostProgram } from "../src/program";

const AWKWARD = "/tmp/Jo Ann's data/eta-host main.ts";

describe("the command to paste", () => {
  it.skipIf(process.platform === "win32")(
    "runs in sh with its words as they are",
    () => {
      const program = hostProgram({
        main: AWKWARD,
        // A shell builtin/on-PATH echo: `/bin/echo` does not exist on every machine (NixOS).
        execPath: "echo",
        platform: "darwin",
        home: "/home/me",
        ownHome: "/home/me",
      });
      const ran = spawnSync("sh", ["-c", `${program} restore`], {
        encoding: "utf8",
      });
      expect(ran.stdout.trim()).toBe(`${AWKWARD} restore`);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the home the host was started with",
    () => {
      const program = hostProgram({
        main: "/$bunfs/root/eta-host",
        execPath: "/usr/bin/env",
        platform: "linux",
        home: "/tmp/Jo Ann",
        ownHome: "/home/me",
      });
      const ran = spawnSync("sh", ["-c", program], { encoding: "utf8" });
      expect(ran.stdout).toContain("HOME=/tmp/Jo Ann\n");
    },
  );

  it.runIf(process.platform === "win32")(
    "runs in PowerShell with its words as they are",
    () => {
      const program = hostProgram({
        main: "B:/~BUN/root/eta-host.exe",
        execPath: process.execPath,
        platform: "win32",
        home: "C:\\Users\\me",
        ownHome: "C:\\Users\\me",
      });
      const ran = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `${program} -e "console.log(Bun.argv.slice(1).join('|'))" "it's" 'a b'`,
        ],
        { encoding: "utf8" },
      );
      expect(ran.stdout.trim()).toBe("it's|a b");
    },
  );

  it.skipIf(process.platform === "win32")(
    "carries the home a host was started with when it is not the account's own",
    () => {
      const program = fileURLToPath(
        new URL("../src/program.ts", import.meta.url),
      );
      const said = spawnSync(
        process.execPath,
        [
          "-e",
          `import { hostProgram } from ${JSON.stringify(program)}; console.log(hostProgram());`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, HOME: "/tmp/eta-other-home" },
        },
      );
      expect(said.stdout.trim()).toMatch(/^HOME=\/tmp\/eta-other-home /);
    },
  );
});
