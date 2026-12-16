/**
 * A fake `hc` binary (and, on request, a fake `docker`) for end-to-end checks of
 * what the fleet scripts do with a given `hc ls --json` reply. Everything lives
 * in a temp dir with a temp HOME; every call is logged, and nothing is launched.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// `hc ls ... --label ...` prints FAKE_HC_LS_LABELED, any other `hc ls` prints FAKE_HC_LS.
const FAKE_HC = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HC_LOG"
if [ "$1" = "ls" ]; then
  f="$FAKE_HC_LS"
  case " $* " in *" --label "*) f="$FAKE_HC_LS_LABELED" ;; esac
  if [ -f "$f" ]; then cat "$f"; fi
  exit "\${FAKE_HC_EXIT:-0}"
fi
printf '%s\\n' '{"address":"term-fake","first_message":{"sent":true}}'
exit "\${FAKE_HC_EXIT:-0}"
`;

// `docker ps` lists one fleet lane container; every call is logged.
const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "ps" ]; then printf '2026-01-01 10:00:00 +0000 UTC\\tfleet-lane-demo\\n'; fi
exit 0
`;

export type FakeHcRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  hcCalls: string[];
  dockerCalls: string[];
  /** The `readBack` files (relative to the temp HOME) after the run; null when missing. */
  homeAfter: Record<string, string | null>;
};

export type FakeHcOptions = {
  /** What `hc ls --json` prints; null prints nothing. Ignored when `hcOnPath` is false. */
  ls: string | null;
  /** What `hc ls` prints when its args contain `--label`. Omitted: the same as `ls`; null prints nothing. */
  lsLabeled?: string | null;
  /** Exit code of the fake hc. */
  exitCode?: number;
  /** false: no hc on PATH at all (hc not runnable). */
  hcOnPath?: boolean;
  /** true: a fake `docker` is first on PATH (see FAKE_DOCKER). */
  docker?: boolean;
  /** Files to create in the temp work dir (the child's cwd). */
  workFiles?: Record<string, string>;
  /** Files to create under the temp HOME, for example `.fleet/fleets/demo.json`. */
  homeFiles?: Record<string, string>;
  /** Files under the temp HOME to read back after the run (see FakeHcRun.homeAfter). */
  readBack?: string[];
  /** Extra environment for the child, for example FLEET_MAX_LANES. */
  env?: Record<string, string>;
};

function writeFiles(dir: string, files: Record<string, string> | undefined): void {
  for (const [rel, text] of Object.entries(files ?? {})) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

function readLog(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

/** Runs `node <script> ...args` from a temp work dir with a temp HOME and the fake hc first on PATH. */
export function runWithFakeHc(scriptRel: string, args: string[], opts: FakeHcOptions): FakeHcRun {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fake-hc-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    for (const d of [bin, path.join(home, ".fleet"), work]) fs.mkdirSync(d, { recursive: true });
    writeFiles(work, opts.workFiles);
    writeFiles(home, opts.homeFiles);
    const log = path.join(root, "hc-calls.log");
    const dockerLog = path.join(root, "docker-calls.log");
    const lsFile = path.join(root, "ls.json");
    const lsLabeledFile = opts.lsLabeled === undefined ? lsFile : path.join(root, "ls-labeled.json");
    if (opts.ls !== null) fs.writeFileSync(lsFile, opts.ls);
    if (opts.lsLabeled !== undefined && opts.lsLabeled !== null) fs.writeFileSync(lsLabeledFile, opts.lsLabeled);
    const fakes: [string, string, boolean][] = [
      ["hc", FAKE_HC, opts.hcOnPath !== false],
      ["docker", FAKE_DOCKER, opts.docker === true],
    ];
    for (const [name, script, wanted] of fakes) {
      if (!wanted) continue;
      fs.writeFileSync(path.join(bin, name), script);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    const env: NodeJS.ProcessEnv = {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      FLEET_HOME: path.join(home, ".fleet"),
      FAKE_HC_LOG: log,
      FAKE_HC_LS: lsFile,
      FAKE_HC_LS_LABELED: lsLabeledFile,
      FAKE_HC_EXIT: String(opts.exitCode ?? 0),
      FAKE_DOCKER_LOG: dockerLog,
      ...opts.env,
    };
    const r = spawnSync(process.execPath, [path.join(FACTORY, scriptRel), ...args.map((a) => a.replaceAll("{work}", work))], {
      cwd: work,
      env,
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    });
    const homeAfter: Record<string, string | null> = {};
    for (const rel of opts.readBack ?? []) {
      const file = path.join(home, rel);
      homeAfter[rel] = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    }
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", hcCalls: readLog(log), dockerCalls: readLog(dockerLog), homeAfter };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
