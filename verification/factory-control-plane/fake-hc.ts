/**
 * A fake `hc` binary for end-to-end checks of what governor.ts and
 * next-milestone.ts do with a given `hc ls --json` reply. It lives in a temp
 * dir, logs every call, and never launches anything.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FAKE_HC = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HC_LOG"
if [ "$1" = "ls" ]; then
  if [ -f "$FAKE_HC_LS" ]; then cat "$FAKE_HC_LS"; fi
  exit "\${FAKE_HC_EXIT:-0}"
fi
printf '%s\\n' '{"address":"term-fake","first_message":{"sent":true}}'
exit "\${FAKE_HC_EXIT:-0}"
`;

export type FakeHcRun = { status: number | null; stdout: string; stderr: string; hcCalls: string[] };

export type FakeHcOptions = {
  /** What `hc ls --json` prints; null prints nothing. Ignored when `hcOnPath` is false. */
  ls: string | null;
  /** Exit code of the fake hc. */
  exitCode?: number;
  /** false: no hc on PATH at all (hc not runnable). */
  hcOnPath?: boolean;
  /** Files to create in the temp work dir (the child's cwd). */
  workFiles?: Record<string, string>;
};

/** Runs `node <script> ...args` from a temp work dir with a temp HOME and the fake hc first on PATH. */
export function runWithFakeHc(scriptRel: string, args: string[], opts: FakeHcOptions): FakeHcRun {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fake-hc-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    for (const d of [bin, path.join(home, ".fleet"), work]) fs.mkdirSync(d, { recursive: true });
    for (const [rel, text] of Object.entries(opts.workFiles ?? {})) fs.writeFileSync(path.join(work, rel), text);
    const log = path.join(root, "hc-calls.log");
    const lsFile = path.join(root, "ls.json");
    if (opts.ls !== null) fs.writeFileSync(lsFile, opts.ls);
    if (opts.hcOnPath !== false) {
      fs.writeFileSync(path.join(bin, "hc"), FAKE_HC);
      fs.chmodSync(path.join(bin, "hc"), 0o755);
    }
    const env: NodeJS.ProcessEnv = {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      FLEET_HOME: path.join(home, ".fleet"),
      FAKE_HC_LOG: log,
      FAKE_HC_LS: lsFile,
      FAKE_HC_EXIT: String(opts.exitCode ?? 0),
    };
    const r = spawnSync(process.execPath, [path.join(FACTORY, scriptRel), ...args.map((a) => a.replaceAll("{work}", work))], {
      cwd: work,
      env,
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    });
    const hcCalls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", hcCalls };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
