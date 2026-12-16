/**
 * A fake `hc` binary (and, on request, a fake `docker`) for end-to-end checks of
 * what the fleet scripts do with given `hc ... --json` replies. Everything lives
 * in a temp dir with a temp HOME; every call is logged, and nothing is launched.
 * `herdr-app` and `osascript` are always faked too (logged only), so a run never
 * docks a pane or shows a desktop notification on the host.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// `hc ls ... --label ...` prints FAKE_HC_LS_LABELED, any other `hc ls` prints FAKE_HC_LS.
// `hc <cmd>` with a folder FAKE_HC_REPLIES/<cmd> prints that folder's next answer (1, 2, ...; then `last` again).
// Any other command prints the default `hc run` reply.
const FAKE_HC = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HC_LOG"
if [ "$1" = "ls" ]; then
  f="$FAKE_HC_LS"
  case " $* " in *" --label "*) f="$FAKE_HC_LS_LABELED" ;; esac
  if [ -f "$f" ]; then cat "$f"; fi
  exit "\${FAKE_HC_EXIT:-0}"
fi
d="$FAKE_HC_REPLIES/$1"
if [ -n "$1" ] && [ -d "$d" ]; then
  n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))
  printf '%s' "$n" > "$d/count"
  f="$d/$n"
  if [ ! -f "$f" ]; then f="$d/last"; fi
  cat "$f"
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

// `herdr-app` (dock a pane) and `osascript` (desktop notification): logged, nothing else.
const fakeDesktop = (name: string) => `#!/bin/sh
printf '%s %s\\n' '${name}' "$*" >> "$FAKE_DESKTOP_LOG"
exit 0
`;

export type FakeHcRun = {
  status: number | null;
  stdout: string;
  stderr: string;
  hcCalls: string[];
  dockerCalls: string[];
  /** `herdr-app ...` and `osascript ...` calls, each line starting with the command name. */
  desktopCalls: string[];
  /** The `readBack` files (relative to the temp HOME) after the run; null when missing. */
  homeAfter: Record<string, string | null>;
};

/** The `hc` commands whose answers a check can set (see FakeHcOptions.replies). */
export type FakeHcCommand = "run" | "get" | "wait" | "read";

export type FakeHcOptions = {
  /** What `hc ls --json` prints; null prints nothing. Ignored when `hcOnPath` is false. */
  ls: string | null;
  /** What `hc ls` prints when its args contain `--label`. Omitted: the same as `ls`; null prints nothing. */
  lsLabeled?: string | null;
  /**
   * What `hc run`, `hc get`, `hc wait` or `hc read` prints. A list gives one answer per call, in order, and
   * then repeats its last answer. A command left out prints the default `hc run` reply (sent: true).
   */
  replies?: Partial<Record<FakeHcCommand, string | string[]>>;
  /** Exit code of the fake hc. */
  exitCode?: number;
  /** false: no hc on PATH at all (hc not runnable). */
  hcOnPath?: boolean;
  /** true: a fake `docker` is first on PATH (see FAKE_DOCKER). */
  docker?: boolean;
  /**
   * true: run a temp copy of the factory scripts (fleet/, shims/, package.json), so files a script writes
   * next to itself (fleet/reviews/, fleet/.launch.lock) never land in this checkout.
   */
  isolate?: boolean;
  /** Files to create in the temp factory copy (needs `isolate`), for example a finished review report. */
  factoryFiles?: Record<string, string>;
  /** true: `git init` the temp work dir first (spec-review asks git for the spec's repo root). */
  gitInit?: boolean;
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

/** Copies the factory's tracked script files (not live data such as fleet/workspaces.json) to `dest`. */
function copyFactory(dest: string): void {
  const keep = (rel: string) => /^(fleet\/[^/]+\.(ts|mjs)|fleet\/governor\.json|fleet\/[^/]+\.example\.json|shims\/[^/]+\.ts|package\.json)$/.test(rel);
  const files = ["fleet", "shims"].flatMap((dir) =>
    fs.existsSync(path.join(FACTORY, dir)) ? fs.readdirSync(path.join(FACTORY, dir)).map((name) => `${dir}/${name}`) : [],
  );
  for (const rel of [...files, "package.json"]) {
    if (!keep(rel) || !fs.existsSync(path.join(FACTORY, rel))) continue;
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.copyFileSync(path.join(FACTORY, rel), path.join(dest, rel));
  }
}

function writeReplies(dir: string, replies: FakeHcOptions["replies"]): void {
  for (const [cmd, answer] of Object.entries(replies ?? {})) {
    const answers = Array.isArray(answer) ? answer : [answer];
    const cmdDir = path.join(dir, cmd);
    fs.mkdirSync(cmdDir, { recursive: true });
    answers.forEach((text, i) => fs.writeFileSync(path.join(cmdDir, String(i + 1)), `${text}\n`));
    fs.writeFileSync(path.join(cmdDir, "last"), `${answers.at(-1) ?? ""}\n`);
  }
}

/** Runs `node <script> ...args` from a temp work dir with a temp HOME and the fake hc first on PATH. */
export function runWithFakeHc(scriptRel: string, args: string[], opts: FakeHcOptions): FakeHcRun {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fake-hc-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    const replies = path.join(root, "replies");
    for (const d of [bin, path.join(home, ".fleet"), work, replies]) fs.mkdirSync(d, { recursive: true });
    writeFiles(work, opts.workFiles);
    writeFiles(home, opts.homeFiles);
    writeReplies(replies, opts.replies);
    const factory = opts.isolate ? path.join(root, "factory") : FACTORY;
    if (opts.isolate) copyFactory(factory);
    if (opts.factoryFiles && !opts.isolate) throw new Error("factoryFiles needs isolate: true");
    writeFiles(factory, opts.factoryFiles);
    const log = path.join(root, "hc-calls.log");
    const dockerLog = path.join(root, "docker-calls.log");
    const desktopLog = path.join(root, "desktop-calls.log");
    const lsFile = path.join(root, "ls.json");
    const lsLabeledFile = opts.lsLabeled === undefined ? lsFile : path.join(root, "ls-labeled.json");
    if (opts.ls !== null) fs.writeFileSync(lsFile, opts.ls);
    if (opts.lsLabeled !== undefined && opts.lsLabeled !== null) fs.writeFileSync(lsLabeledFile, opts.lsLabeled);
    const fakes: [string, string, boolean][] = [
      ["hc", FAKE_HC, opts.hcOnPath !== false],
      ["docker", FAKE_DOCKER, opts.docker === true],
      ["herdr-app", fakeDesktop("herdr-app"), true],
      ["osascript", fakeDesktop("osascript"), true],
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
      FAKE_HC_REPLIES: replies,
      FAKE_HC_EXIT: String(opts.exitCode ?? 0),
      FAKE_DOCKER_LOG: dockerLog,
      FAKE_DESKTOP_LOG: desktopLog,
      ...opts.env,
    };
    if (opts.gitInit) spawnSync("git", ["init", "-q", work], { env, encoding: "utf8" });
    const fill = (a: string) => a.replaceAll("{work}", work).replaceAll("{factory}", factory);
    const r = spawnSync(process.execPath, [path.join(factory, scriptRel), ...args.map(fill)], {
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
    return {
      status: r.status,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      hcCalls: readLog(log),
      dockerCalls: readLog(dockerLog),
      desktopCalls: readLog(desktopLog),
      homeAfter,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
