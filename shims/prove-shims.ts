#!/usr/bin/env node
/**
 * Shim proof harness (cutover step 1 of the TypeScript migration; deleted with
 * the shims in step 2).
 *
 * For every old `.mjs` path it proves that the tracked thin shim behaves like
 * its `.ts` file:
 *   1. Shape: the shim text is exactly `shimSource(...)` (no logic), and the
 *      shim and its `.ts` file have the same executable bit.
 *   2. CLI parity: each case runs through `<name>.mjs` and through `<name>.ts`
 *      in the same fresh temp home, cwd, env and stdin. stdout, stderr and the
 *      exit code must be byte-equal (after masking only the fields a case names
 *      as live, such as a clock or RAM reading). Each case also checks that the
 *      `.ts` run printed what it should, so a main-module check that silently
 *      did not fire (exit 0, no output) fails here.
 *   3. Symlink parity: cases marked `viaSymlink` also run through a temp
 *      symlink to the repo root, like `~/.software-factory`.
 *   4. Import parity: importing the shim from a non-shim `.mjs` entry gives the
 *      same export names as importing the `.ts` file, does not run the CLI, and
 *      leaves `process.argv[1]` alone (even with a decoy `.ts` sibling).
 *   5. Inventory: every tracked `.mjs` file is a known shim, and every known shim is tracked.
 *
 * Usage:
 *   node shims/prove-shims.ts                  # all shims; a missing .ts fails
 *   node shims/prove-shims.ts --allow-pending  # report shims whose .ts does not exist yet as PENDING
 *   node shims/prove-shims.ts --only fleet/state.mjs [--only ...]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { shimSource } from "./forward-entry.ts";
import { SHIM_CASES, type CaseDirs, type ShimCase, type ShimSpec } from "./shim-cases.ts";

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = path.join(FACTORY, "shims", "forward-entry.ts");
const NODE = process.execPath;

const argv = process.argv.slice(2);
const ALLOW_PENDING = argv.includes("--allow-pending");
const ONLY = argv.flatMap((a, i) => (a === "--only" && argv[i + 1] ? [argv[i + 1] as string] : []));

type RunResult = { status: number | null; signal: string | null; stdout: string; stderr: string };

const failures: string[] = [];
let passed = 0;
let pending = 0;

function fail(msg: string): void {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
}

function ok(msg: string): void {
  passed++;
  console.log(`  ok   ${msg}`);
}

function posixRel(from: string, to: string): string {
  const rel = path.relative(from, to).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function isExecutable(file: string): boolean {
  return (fs.statSync(file).mode & 0o111) !== 0;
}

function tsPathOf(shimRel: string): string {
  return path.join(FACTORY, `${shimRel.slice(0, -".mjs".length)}.ts`);
}

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "prove-shims-"));
const LINK_ROOT = path.join(TMP_ROOT, "factory-link");
fs.symlinkSync(FACTORY, LINK_ROOT, "dir");

function freshDirs(caseId: string, repoRoot: string): CaseDirs {
  const root = path.join(TMP_ROOT, "cases", caseId);
  fs.rmSync(root, { recursive: true, force: true });
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(path.join(home, ".fleet"), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  return { root, home, work, repo: repoRoot };
}

function childEnv(dirs: CaseDirs): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dirs.home,
    FLEET_HOME: path.join(dirs.home, ".fleet"),
    FLEET_SLOTS_DIR: path.join(dirs.home, ".fleet", "slots"),
    // Only node, git and the base system tools: no `hc`, `docker` or `gh`, so
    // every run sees the same (absent) live fleet.
    PATH: `${path.dirname(NODE)}:/usr/bin:/bin`,
    NO_COLOR: "1",
  };
  for (const k of ["HC_TERMINAL_ID", "FLEET_STATE_FILE", "FLEET_ID", "FLEET_GUARD_LIBRARY_ONLY", "FORCE_COLOR", "PLAYWRIGHT_DIR", "FLEET_MAX_LANES"]) {
    delete env[k];
  }
  return env;
}

function subst(arg: string, dirs: CaseDirs): string {
  return arg.replaceAll("{home}", dirs.home).replaceAll("{work}", dirs.work).replaceAll("{repo}", dirs.repo);
}

function runSteps(entry: string, c: ShimCase, caseId: string, repoRoot: string): RunResult[] {
  const dirs = freshDirs(caseId, repoRoot);
  c.setup?.(dirs);
  const out: RunResult[] = [];
  for (const step of c.steps) {
    const r = spawnSync(NODE, [entry, ...step.args.map((a) => subst(a, dirs))], {
      cwd: step.cwd === "repo" ? repoRoot : dirs.work,
      env: { ...childEnv(dirs), ...(step.env ?? {}) },
      input: step.stdin ?? "",
      encoding: "utf8",
      timeout: c.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    out.push({ status: r.status, signal: r.signal, stdout: mask(r.stdout, c), stderr: mask(r.stderr, c) });
  }
  return out;
}

function mask(text: string, c: ShimCase): string {
  let t = text ?? "";
  for (const re of c.mask ?? []) t = t.replace(re, "<masked>");
  return t;
}

function firstDiff(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `at byte ${i}: mjs=${JSON.stringify(a.slice(i, i + 80))} ts=${JSON.stringify(b.slice(i, i + 80))}`;
}

function compareRuns(label: string, viaShim: RunResult[], viaTs: RunResult[]): boolean {
  for (let i = 0; i < viaTs.length; i++) {
    const a = viaShim[i];
    const b = viaTs[i];
    if (!a || !b) return (fail(`${label}: step ${i} missing`), false);
    for (const k of ["status", "signal", "stdout", "stderr"] as const) {
      if (a[k] !== b[k]) {
        const detail = typeof a[k] === "string" && typeof b[k] === "string" ? firstDiff(a[k], b[k]) : `mjs=${a[k]} ts=${b[k]}`;
        return (fail(`${label}: step ${i} ${k} differs ${detail}`), false);
      }
    }
  }
  return true;
}

function checkShape(spec: ShimSpec): boolean {
  const shim = path.join(FACTORY, spec.shim);
  const ts = tsPathOf(spec.shim);
  const name = path.basename(spec.shim, ".mjs");
  const expected = shimSource(name, posixRel(path.dirname(shim), HELPER), isExecutable(ts));
  const actual = fs.readFileSync(shim, "utf8");
  if (actual !== expected) return (fail(`${spec.shim}: shim text is not the canonical forwarder:\n${actual}\n--- expected ---\n${expected}`), false);
  if (isExecutable(shim) !== isExecutable(ts)) return (fail(`${spec.shim}: executable bit differs from ${path.basename(ts)}`), false);
  ok(`${spec.shim}: canonical shim${isExecutable(ts) ? " (+x)" : ""}`);
  return true;
}

function checkCases(spec: ShimSpec): void {
  const tsRel = `${spec.shim.slice(0, -".mjs".length)}.ts`;
  spec.cases.forEach((c, idx) => {
    const id = `${spec.shim.replaceAll("/", "_")}-${idx}`;
    const label = `${spec.shim} ${c.steps.map((s) => s.args.join(" ") || "(no args)").join(" ; ")}`;
    const viaTs = runSteps(path.join(FACTORY, tsRel), c, id, FACTORY);
    const viaShim = runSteps(path.join(FACTORY, spec.shim), c, id, FACTORY);
    const last = viaTs[viaTs.length - 1];
    const combined = last ? last.stdout + last.stderr : "";
    if (c.expect && !c.expect.test(combined)) {
      fail(`${label}: .ts run did not print ${c.expect} (main-module check did not fire?) got ${JSON.stringify(combined.slice(0, 200))}`);
      return;
    }
    if (c.expectStatus !== undefined && last?.status !== c.expectStatus) {
      fail(`${label}: .ts exit ${last?.status} (signal ${last?.signal}), expected ${c.expectStatus}; stderr ${JSON.stringify(last?.stderr.slice(0, 300))}`);
      return;
    }
    if (!compareRuns(label, viaShim, viaTs)) return;
    ok(`${label}: mjs == ts (exit ${last?.status})`);
    if (c.viaSymlink) {
      const linkTs = runSteps(path.join(LINK_ROOT, tsRel), c, id, LINK_ROOT);
      const linkShim = runSteps(path.join(LINK_ROOT, spec.shim), c, id, LINK_ROOT);
      const lastLink = linkTs[linkTs.length - 1];
      if (c.expect && !c.expect.test(lastLink ? lastLink.stdout + lastLink.stderr : "")) {
        fail(`${label}: via symlink the .ts run did not print ${c.expect}`);
        return;
      }
      if (compareRuns(`${label} (via symlink)`, linkShim, linkTs)) ok(`${label}: via symlinked factory root mjs == ts`);
    }
  });
}

function probeImport(target: string): { argv1: string; keys: string[]; lines: number; raw: string; status: number | null } {
  const probeDir = path.join(TMP_ROOT, "probe");
  fs.mkdirSync(probeDir, { recursive: true });
  const probe = path.join(probeDir, "probe.mjs");
  fs.writeFileSync(probe, "const m = await import(process.env.PROBE_URL);\nconsole.log(JSON.stringify({ argv1: process.argv[1], keys: Object.keys(m).sort() }));\n");
  // Decoy: if the shim helper rewrote argv[1] for a non-shim entry, this is what it would point at.
  fs.writeFileSync(path.join(probeDir, "probe.ts"), 'console.log("DECOY RAN");\n');
  const dirs = freshDirs("probe-home", FACTORY);
  const r = spawnSync(NODE, [probe], {
    cwd: dirs.work,
    env: { ...childEnv(dirs), PROBE_URL: pathToFileURL(target).href },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(lines[lines.length - 1] ?? "");
  } catch {
    parsed = null;
  }
  const rec = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const keys = Array.isArray(rec.keys) ? rec.keys.filter((k): k is string => typeof k === "string") : [];
  return { argv1: typeof rec.argv1 === "string" ? rec.argv1 : "", keys, lines: lines.length, raw: r.stdout + r.stderr, status: r.status };
}

function checkImports(spec: ShimSpec): void {
  if (!spec.importable) return;
  const viaShim = probeImport(path.join(FACTORY, spec.shim));
  const viaTs = probeImport(tsPathOf(spec.shim));
  const probe = path.join(TMP_ROOT, "probe", "probe.mjs");
  if (viaShim.status !== 0 || viaTs.status !== 0) return fail(`${spec.shim}: import probe exited ${viaShim.status}/${viaTs.status}: ${viaShim.raw.slice(0, 300)}`);
  if (viaShim.lines !== 1) return fail(`${spec.shim}: importing the shim printed extra output (CLI ran?): ${JSON.stringify(viaShim.raw.slice(0, 300))}`);
  if (viaShim.argv1 !== probe) return fail(`${spec.shim}: importing the shim changed process.argv[1] to ${viaShim.argv1}`);
  if (JSON.stringify(viaShim.keys) !== JSON.stringify(viaTs.keys)) {
    return fail(`${spec.shim}: export names differ: mjs=${viaShim.keys.join(",")} ts=${viaTs.keys.join(",")}`);
  }
  ok(`${spec.shim}: import exposes the same ${viaTs.keys.length} export names and does not run the CLI`);
}

/** Tracked `.mjs` files only, so local untracked files (fleet/reviews/, docs/) never fail the check. */
function listTrackedMjs(): string[] | null {
  const r = spawnSync("git", ["ls-files", "-z", "--", "*.mjs"], { cwd: FACTORY, encoding: "utf8" });
  if (r.status !== 0) return null;
  return r.stdout.split("\0").filter(Boolean);
}

function checkInventory(): void {
  const known = new Set(SHIM_CASES.map((s) => s.shim));
  const tracked = listTrackedMjs();
  if (tracked === null) {
    console.log("  skip inventory: not a git checkout");
    return;
  }
  const found = tracked.sort();
  const unknown = found.filter((f) => !known.has(f));
  const missing = [...known].filter((f) => !found.includes(f));
  if (unknown.length) fail(`inventory: .mjs files that are not known shims: ${unknown.join(", ")}`);
  if (missing.length) fail(`inventory: known shims missing from the repo: ${missing.join(", ")}`);
  if (!unknown.length && !missing.length) ok(`inventory: all ${found.length} .mjs files are known shims`);
}

try {
  console.log(`=== Shim proof harness (${FACTORY}) ===`);
  if (!ONLY.length) checkInventory();
  for (const spec of SHIM_CASES) {
    if (ONLY.length && !ONLY.includes(spec.shim)) continue;
    console.log(`\n${spec.shim}`);
    if (!fs.existsSync(tsPathOf(spec.shim))) {
      if (ALLOW_PENDING) {
        pending++;
        console.log(`  PENDING ${path.basename(tsPathOf(spec.shim))} does not exist yet`);
      } else fail(`${spec.shim}: ${path.basename(tsPathOf(spec.shim))} does not exist`);
      continue;
    }
    if (!checkShape(spec)) continue;
    checkCases(spec);
    checkImports(spec);
  }
} finally {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`\nshim proof: ${passed} passed, ${failures.length} failed${pending ? `, ${pending} pending` : ""}`);
process.exit(failures.length ? 1 : 0);
