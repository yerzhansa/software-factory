#!/usr/bin/env node
/**
 * Generated-input property checks directly against real pure JS functions in:
 *   - fleet/spec-review.ts (readReport, missingFromSpec, buildReviewerName)
 *   - fleet/next-milestone.ts (buildAgentName, slugify)
 *   - fleet/hc-contract.ts (hc ls/get/wait/run JSON decoders, against fixtures/hc/*.json)
 *   - fleet/state.ts (gates, NonEmpty state path guard)
 *
 * JavaScript RegExp/string parsers have no sound static verifier, so we test
 * the real functions exhaustively over a bounded input grammar instead of hand-modeling them.
 *
 * Real parser property checks for fleet/spec-review.ts and fleet/next-milestone.ts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeHcFields,
  decodeHcGet,
  decodeHcLs,
  decodeHcLsFor,
  decodeHcRunResult,
  decodeHcWait,
  isRecord,
  parseHcJson,
  readHcLaunch,
  type Decoded,
} from "../../fleet/hc-contract.ts";
import { buildAgentName, slugify } from "../../fleet/next-milestone.ts";
import { registryWorkspaces } from "../../fleet/resolve-workspace.ts";
import { clampPlaywrightWorkers } from "../../fleet/slot-lock.ts";
import { buildReviewerName, missingFromSpec, normalizeHcStatus, readReport, resolveReviewTarget } from "../../fleet/spec-review.ts";
import {
  carryForwardGate,
  checkReadyToMerge,
  resolveStatePath,
  updateStateFile,
  type FleetState,
  type StatePath,
} from "../../fleet/state.ts";
import { collectNeedsYouItems } from "../../herdr-plugin/bin/fleet-view-tui.ts";
import { checkHcCallSites } from "./check-hc-call-sites.ts";
import { checkHcReplySites } from "./check-hc-reply-sites.ts";
import { runWithFakeHc } from "./fake-hc.ts";
import { fixture, hcFixtures, type HcFixture } from "./hc-fixtures.ts";

type CheckResult = { name: string; passed: boolean; counterexample: string | null };

const results: CheckResult[] = [];

/** Runs one property; `fn` returns null when it holds, or a counterexample. */
function check(name: string, fn: () => string | null): void {
  const counterexample = fn();
  results.push({ name, passed: counterexample === null, counterexample });
}

// 1. Implicit invariant: buildReviewerName & buildAgentName always produce valid hc --name (1-32 of [a-z0-9_-])
check("HcNameFormatValid", () => {
  const HC_NAME_RE = /^[a-z0-9_-]{1,32}$/;
  const modes = ["fleet", "spec-pr"];
  const milestones = [
    "",
    "   ",
    "---",
    "M1",
    "M2: Calendar Custom Workouts & Very Long Title With 日本語 and Symbols!!!",
    "a".repeat(80),
    "UPPER_CASE/slash.dot",
  ];
  const suffixes = ["a1b2", "0000", "zzzz"];
  for (const mode of modes) {
    for (const ms of milestones) {
      for (const suffix of suffixes) {
        const name = buildAgentName(mode, ms, suffix);
        if (!HC_NAME_RE.test(name)) {
          return `buildAgentName(${JSON.stringify(mode)}, ${JSON.stringify(ms)}, ${JSON.stringify(suffix)}) => ${JSON.stringify(name)} violates ^[a-z0-9_-]{1,32}$`;
        }
      }
    }
  }
  const prNums = ["1", "1508", "999999999999999999999999999999", "pr-123"];
  const rounds = [1, 2, 3, 4];
  for (const pr of prNums) {
    for (const r of rounds) {
      const name = buildReviewerName(pr, r);
      if (!HC_NAME_RE.test(name)) {
        return `buildReviewerName(${JSON.stringify(pr)}, ${r}) => ${JSON.stringify(name)} violates ^[a-z0-9_-]{1,32}$`;
      }
    }
  }
  const localSlugs = [
    "",
    "---",
    "004-auth",
    "004-calendar-custom-workouts-release-2-very-long-slug",
    "004-calendar-custom-workouts-release-2-very-long-slug-b",
    "UPPER_CASE/slash.dot 日本語!!!",
  ];
  for (const slug of localSlugs) {
    const names = new Set();
    for (const r of rounds) {
      const name = buildReviewerName(slug, r, { local: true });
      if (!HC_NAME_RE.test(name) || !name.endsWith(`-r${r}`)) {
        return `local buildReviewerName(${JSON.stringify(slug)}, ${r}) => ${JSON.stringify(name)} invalid`;
      }
      names.add(name);
    }
    if (names.size !== rounds.length) {
      return `local buildReviewerName collided across rounds for ${JSON.stringify(slug)}`;
    }
    const tgt = resolveReviewTarget({ local: true, spec: `/tmp/repo/specs/${slug || "empty"}` });
    if (!tgt.local || tgt.hcLabelKey !== "spec" || !tgt.folderName.startsWith("local-")) {
      return `resolveReviewTarget failed for local slug ${JSON.stringify(slug)}: ${JSON.stringify(tgt)}`;
    }
  }
  const longA = buildReviewerName("004-calendar-custom-workouts-release-2-very-long-slug", 1, { local: true });
  const longB = buildReviewerName("004-calendar-custom-workouts-release-2-very-long-slug-b", 1, { local: true });
  if (longA === longB) {
    return `two distinct long local slugs collided on reviewer name: ${longA}`;
  }
  return null;
});

// 2. Explicit invariant: clean reports (PASS or CONCERNS with only P2/P3 or Medium/Low P1) pass
check("CleanReviewReportPasses", () => {
  const verdicts = ["PASS", "CONCERNS"];
  const rows = [
    "| F-01 | P2 | High (95) | spec.md:10 | minor wording | tighten |",
    "| F-02 | P3 | High | spec.md:20 | style nit | optional |",
    "| F-03 | P1 | Medium (75) | spec.md:30 | uncertain edge | verify |",
    "| F-04 | P0 | Low (40) | spec.md:40 | speculative | ignore |",
  ];
  for (const v of verdicts) {
    for (const row of rows) {
      const md = `- **Verdict:** \`${v}\`\n\n| ID | Severity | Confidence | Ref | Finding | Fix |\n|---|---|---|---|---|---|\n${row}\n`;
      const parsed = readReport(md);
      const passed = parsed.verdict !== "BLOCK" && parsed.serious.length === 0;
      if (!passed || parsed.verdict !== v) {
        return `Clean report wrongly failed: verdict=${v}, row=${row} => ${JSON.stringify(parsed)}`;
      }
    }
  }
  return null;
});

// 3a. Implicit invariant: review-kit severity labels like "P0 (Blocker)" or "P1 (Critical)" in a standard
//     leading-pipe table must NEVER pass when Confidence is High
check("NoFalsePassOnLabeledP0P1Severity", () => {
  const verdicts = ["PASS", "CONCERNS", "BLOCK"];
  const severities = ["P0", "P1", "**P0**", "P0 (Blocker)", "P1 (Critical)"];
  const confidences = ["High", "High (95)", "**High (90)**"];
  for (const v of verdicts) {
    for (const sev of severities) {
      for (const conf of confidences) {
        const row = `| F-01 | ${sev} | ${conf} | spec.md:12 | real bug | fix it |`;
        const md = `- **Verdict:** \`${v}\`\n\n${row}\n`;
        const parsed = readReport(md);
        const passed = parsed.verdict !== "BLOCK" && parsed.serious.length === 0;
        if (passed) {
          return `False PASS: verdict=${v}, row=${JSON.stringify(row)} => ${JSON.stringify(parsed)}`;
        }
      }
    }
  }
  return null;
});

// 3b. Implicit invariant: valid GFM table rows without outer leading pipe containing P0/P1 + High must NEVER pass
check("NoFalsePassOnPipeLessGfmTable", () => {
  const verdicts = ["PASS", "CONCERNS", "BLOCK"];
  const severities = ["P0", "P1"];
  const confidences = ["High", "High (95)"];
  for (const v of verdicts) {
    for (const sev of severities) {
      for (const conf of confidences) {
        const row = `F-01 | ${sev} | ${conf} | spec.md:12 | real bug | fix it`;
        const md = `- **Verdict:** \`${v}\`\n\n${row}\n`;
        const parsed = readReport(md);
        const passed = parsed.verdict !== "BLOCK" && parsed.serious.length === 0;
        if (passed) {
          return `False PASS: verdict=${v}, row=${JSON.stringify(row)} => ${JSON.stringify(parsed)}`;
        }
      }
    }
  }
  return null;
});

// 4. Implicit invariant: shorthand ranges (B1 to B3, B1 through B3, B1–B3, B1-B3) cannot count as
//    individual coverage for B1, B2, or B3 in missingFromSpec()
check("RangeNotationNeverCountsAsCoverage", () => {
  const adr = "- **B1:** first\n- **B2:** second\n- **B3:** third\n";
  const rangeForms = ["B1 to B3", "B1 through B3", "B1–B3", "B1-B3"];
  for (const range of rangeForms) {
    const spec = `Implements ${range}.`;
    const cov = missingFromSpec(adr, spec);
    if (cov.missing.length !== 3) {
      return `Range ${JSON.stringify(range)} masked missing items: expected missing=[B1,B2,B3], got ${JSON.stringify(cov.missing)}`;
    }
  }
  return null;
});

// 5. Explicit invariant: slugify always produces lowercase [a-z0-9-] within maxLen and never empty
check("SlugifyBoundedAndNonEmpty", () => {
  const inputs = ["", "   ", "!!!", "M2: Calendar / Custom", "x".repeat(100), "Ümlaut & Emoji 🚀"];
  const maxLens = [4, 12, 20, 24];
  for (const inp of inputs) {
    for (const maxLen of maxLens) {
      const s = slugify(inp, maxLen);
      if (!/^[a-z0-9-]+$/.test(s) || s.length === 0 || s.length > maxLen) {
        return `slugify(${JSON.stringify(inp)}, ${maxLen}) => ${JSON.stringify(s)}`;
      }
    }
  }
  return null;
});

// 6. Explicit invariant: checkReadyToMerge enforces exact required gates for all 16 combinations of
//    {ui, e2e, models, formal} and rejects missing, failed, or stale-SHA passes.
check("CheckReadyGateMatrixMatchesSkill", () => {
  const bools = [false, true];
  for (const ui of bools) {
    for (const e2e of bools) {
      for (const models of bools) {
        for (const formal of bools) {
          const expected = ["spec-verification", "regression-check", "fresh-code-review"];
          if (e2e) expected.push("e2e-video-verification");
          if (ui) expected.push("design-diff");
          if (models) expected.push("local-subsystem-models");
          if (formal) expected.push("formal-verification");

          const gates = Object.fromEntries(
            expected.map((g) => [g, { status: "pass", sha: "sha-new" }]),
          );
          const passRes = checkReadyToMerge({ gates }, { sha: "sha-new", ui, e2e, models, formal });
          if (!passRes.ok || JSON.stringify(passRes.required) !== JSON.stringify(expected)) {
            return `Expected ok=true for ${JSON.stringify({ ui, e2e, models, formal })}, got ${JSON.stringify(passRes)}`;
          }

          // Dropping any single required gate must fail
          for (const drop of expected) {
            const partial = { ...gates };
            delete partial[drop];
            const missRes = checkReadyToMerge({ gates: partial }, { sha: "sha-new", ui, e2e, models, formal });
            if (missRes.ok || !missRes.missing.includes(drop)) {
              return `Dropping ${drop} wrongly passed for ${JSON.stringify({ ui, e2e, models, formal })}`;
            }

            const stale = { ...gates, [drop]: { status: "pass", sha: "sha-old" } };
            const staleRes = checkReadyToMerge({ gates: stale }, { sha: "sha-new", ui, e2e, models, formal });
            if (staleRes.ok || staleRes.stale.length !== 1) {
              return `Stale SHA on ${drop} wrongly passed for ${JSON.stringify({ ui, e2e, models, formal })}`;
            }

            const failed = { ...gates, [drop]: { status: "fail", sha: "sha-new" } };
            const failRes = checkReadyToMerge({ gates: failed }, { sha: "sha-new", ui, e2e, models, formal });
            if (failRes.ok || failRes.failed.length !== 1) {
              return `Failed status on ${drop} wrongly passed for ${JSON.stringify({ ui, e2e, models, formal })}`;
            }
          }
        }
      }
    }
  }
  return null;
});

// 7. Explicit invariant: carryForwardGate refuses unverified, failed, mismatched-SHA, or unreasoned
//    carry-forwards, and only advances already-passing gates with an explicit audit trail.
check("CarryGateRequiresPriorPassAndReason", () => {
  // Missing gate
  const s1 = { gates: {} };
  if (carryForwardGate(s1, { gate: "formal-verification", from: "sha1", to: "sha2", reason: "css only" }).ok) {
    return "carryForwardGate allowed missing gate";
  }
  // Failed or skipped prior gate
  for (const badStatus of ["fail", "skipped", "running"]) {
    const s2 = { gates: { "formal-verification": { status: badStatus, sha: "sha1" } } };
    if (carryForwardGate(s2, { gate: "formal-verification", from: "sha1", to: "sha2", reason: "css only" }).ok) {
      return `carryForwardGate allowed prior status=${badStatus}`;
    }
  }
  // Mismatched --from SHA
  const s3 = { gates: { "formal-verification": { status: "pass", sha: "sha1" } } };
  if (carryForwardGate(s3, { gate: "formal-verification", from: "sha-other", to: "sha2", reason: "css only" }).ok) {
    return "carryForwardGate allowed mismatched --from SHA";
  }
  // Empty reason or empty target SHA
  if (carryForwardGate(s3, { gate: "formal-verification", from: "sha1", to: "sha2", reason: "   " }).ok) {
    return "carryForwardGate allowed blank reason";
  }
  if (carryForwardGate(s3, { gate: "formal-verification", from: "sha1", to: "", reason: "css only" }).ok) {
    return "carryForwardGate allowed empty target SHA";
  }
  // Valid carry-forward preserves original carriedFrom across chained narrow fixes
  const s4: Pick<FleetState, "gates"> = {
    gates: {
      "spec-verification": { status: "pass", sha: "sha2" },
      "regression-check": { status: "pass", sha: "sha2" },
      "fresh-code-review": { status: "pass", sha: "sha2" },
      "e2e-video-verification": { status: "pass", sha: "sha2" },
      "formal-verification": { status: "pass", sha: "sha1", report: "/tmp/formal.md" },
    },
  };
  const r1 = carryForwardGate(s4, {
    gate: "formal-verification",
    from: "sha1",
    to: "sha2",
    reason: "0 TLA+ models touched",
  });
  if (!r1.ok || s4.gates["formal-verification"]?.sha !== "sha2" || s4.gates["formal-verification"]?.carriedFrom !== "sha1" || s4.gates["formal-verification"]?.report !== "/tmp/formal.md") {
    return `Valid carry-forward failed or lost metadata: ${JSON.stringify({ r1, gate: s4.gates["formal-verification"] })}`;
  }
  const ready = checkReadyToMerge(s4, { sha: "sha2", ui: false, e2e: true, models: false, formal: true });
  if (!ready.ok) {
    return `checkReadyToMerge rejected carried-forward gate: ${JSON.stringify(ready)}`;
  }
  // Second carry-forward retains original proof SHA (sha1)
  const r2 = carryForwardGate(s4, { gate: "formal-verification", from: "sha2", to: "sha3", reason: "copy tweak" });
  if (!r2.ok || s4.gates["formal-verification"]?.carriedFrom !== "sha1") {
    return `Chained carry-forward lost original carriedFrom=sha1: ${JSON.stringify({ r2, gate: s4.gates["formal-verification"] })}`;
  }
  return null;
});

// 9. Concurrent heavy-slot safety: clampPlaywrightWorkers caps Playwright E2E workers to <=2 when activeSlots > 1
check("ClampPlaywrightWorkersUnderConcurrency", () => {
  const mustClamp = [
    { cmd: ["pnpm", "exec", "playwright", "test", "--config=playwright.e2e.config.ts", "--workers=3"], idx: 5, want: "--workers=2" },
    { cmd: ["pnpm", "exec", "playwright", "test", "--workers", "4"], idx: 5, want: "2" },
    { cmd: ["npx", "playwright", "test", "-j4"], idx: 3, want: "-j2" },
    { cmd: ["npx", "playwright", "test", "-j", "5"], idx: 4, want: "2" },
    { cmd: ["npx", "playwright", "test", "-j=6"], idx: 3, want: "-j=2" },
    { cmd: ["pnpm", "exec", "playwright", "test", "--workers=50%"], idx: 4, want: "--workers=2" },
    { cmd: ["pnpm", "test:e2e", "--", "--workers=3"], idx: 3, want: "--workers=2" },
  ];
  for (const tc of mustClamp) {
    const res = clampPlaywrightWorkers(tc.cmd, { activeSlots: 2, maxWorkers: 2, cpuCount: 18 });
    if (!res.clamped || res.cmd[tc.idx] !== tc.want) {
      return `Failed to clamp ${JSON.stringify(tc.cmd)} => ${JSON.stringify(res)}`;
    }
    const solo = clampPlaywrightWorkers(tc.cmd, { activeSlots: 1, maxWorkers: 2, cpuCount: 18 });
    if (solo.clamped || JSON.stringify(solo.cmd) !== JSON.stringify(tc.cmd)) {
      return `Wrongly clamped solo run ${JSON.stringify(tc.cmd)} => ${JSON.stringify(solo)}`;
    }
  }
  const mustLeaveAlone = [
    ["pnpm", "exec", "playwright", "test", "--workers=1"],
    ["pnpm", "exec", "playwright", "test", "--workers=2"],
    ["pnpm", "exec", "playwright", "test", "--config=playwright.e2e.config.ts"],
    ["pnpm", "exec", "playwright", "install", "--workers=4"],
    ["pnpm", "exec", "playwright", "test", "--list", "--workers=4"],
    ["cargo", "test", "-j", "8"],
    ["pnpm", "test:e2e", "-j", "4"],
  ];
  for (const cmd of mustLeaveAlone) {
    const res = clampPlaywrightWorkers(cmd, { activeSlots: 2, maxWorkers: 2, cpuCount: 18 });
    if (res.clamped || JSON.stringify(res.cmd) !== JSON.stringify(cmd)) {
      return `Wrongly modified ${JSON.stringify(cmd)} => ${JSON.stringify(res)}`;
    }
  }
  return null;
});

// 10. Status normalization & TUI NEEDS YOU aggregation (blocked hc terminals + blocked lanes + dedup)
check("NeedsYouSurfacesBlockedHcAndLanesWithoutDupes", () => {
  // hc get returns object status; hc ls returns string status
  const obj = normalizeHcStatus({ app: "claude-code", kind: "permission", msg: "approve plan", state: "blocked" });
  const str = normalizeHcStatus("blocked");
  if (obj.state !== "blocked" || obj.msg !== "approve plan" || str.state !== "blocked") {
    return `normalizeHcStatus failed: ${JSON.stringify({ obj, str })}`;
  }
  // Blocked hc agent + blocked lane both surface even when fleet questions[] is empty
  const items = collectNeedsYouItems({
    openQs: [],
    hcAgents: [
      { address: "term-81", name: "spec-rev-1571-r1", state: "live", status: "blocked" },
      { address: "term-82", name: "finished-agent", state: "finished", status: "blocked" },
      { address: "term-83", name: "working-agent", state: "live", status: "working" },
    ],
    blockedDetails: { "term-81": "approve plan" },
    allLanes: [
      { fleetId: "demo-release", id: "release-0001", title: "Store submit", status: "blocked", note: "waiting on operator", terminal: "term-x6" },
      { fleetId: "demo-desktop", id: "epic", title: "Epic", status: "verifying", terminal: "term-z5" },
    ],
  });
  if (items.length !== 2 || items[0]?.tag !== "hc:term-81" || !items[0]?.text.includes("approve plan") || items[1]?.tag !== "demo-release:release-0001") {
    return `collectNeedsYouItems missed blocked hc or lane: ${JSON.stringify(items)}`;
  }
  // Deduplicates when an open question already covers the blocked terminal or lane
  const deduped = collectNeedsYouItems({
    openQs: [{ fleetId: "f1", id: "spec-1571", text: "Reviewer needs input in hc terminal term-81 (spec-rev-1571-r1)" }],
    hcAgents: [{ address: "term-81", name: "spec-rev-1571-r1", state: "live", status: "blocked" }],
    allLanes: [{ fleetId: "f1", id: "spec-1571", title: "Spec", status: "blocked", terminal: "term-81" }],
  });
  if (deduped.length !== 1 || deduped[0]?.kind !== "question") {
    return `collectNeedsYouItems produced duplicate entries: ${JSON.stringify(deduped)}`;
  }
  return null;
});

// 11. NonEmpty guard: a state path that is not a non-empty string ("", false, 0) is rejected, never resolved to
//     some other fleet file. (Before the TypeScript migration, every falsy path silently fell back to
//     resolveStatePath(); see PR body §5 #1.) resolveStatePath ignores an explicit path that is not a non-empty
//     string (before, it returned any truthy value, such as 5 or true).
check("UpdateStateFileRejectsEmptyStatePath", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-empty-path-"));
  const tmpFile = path.join(tmpDir, "fleet.json");
  const prev = { FLEET_STATE_FILE: process.env.FLEET_STATE_FILE, FLEET_ID: process.env.FLEET_ID };
  // Any fallback would land in this temp file, never in the real ~/.fleet.
  process.env.FLEET_STATE_FILE = tmpFile;
  try {
    for (const bad of ["", false, 0]) {
      const shown = JSON.stringify(bad);
      fs.rmSync(tmpFile, { force: true });
      let mutatorRan = false;
      let threw: unknown = null;
      try {
        // The cast is the point: a JS caller (or a shim importer) can still pass these at run time.
        updateStateFile(() => {
          mutatorRan = true;
        }, bad as unknown as StatePath);
      } catch (err) {
        threw = err;
      }
      const msg = threw instanceof Error ? threw.message : String(threw);
      if (!threw) return `updateStateFile(..., ${shown}) was not rejected${fs.existsSync(tmpFile) ? " (it wrote the fallback state file)" : ""}`;
      if (!(threw instanceof TypeError) || !/non-empty/i.test(msg)) return `updateStateFile(..., ${shown}) threw an unexpected error: ${msg}`;
      if (mutatorRan || fs.existsSync(tmpFile)) return `updateStateFile(..., ${shown}) ran the mutator or wrote ${tmpFile}`;
    }
    // An explicit path that is not a string is ignored: the FLEET_STATE_FILE fallback, not the value itself.
    for (const bad of [5, true]) {
      const resolved: unknown = resolveStatePath(bad as unknown as string);
      if (resolved !== tmpFile) return `resolveStatePath(${JSON.stringify(bad)}) => ${JSON.stringify(resolved)}, want the FLEET_STATE_FILE fallback`;
    }
    // The CLI resolution path never produces "": empty --fleet, FLEET_ID and FLEET_STATE_FILE all fall through.
    process.env.FLEET_STATE_FILE = "";
    process.env.FLEET_ID = "";
    const resolved: unknown = resolveStatePath("", { fleetId: "" });
    if (typeof resolved !== "string" || resolved.length === 0) return `resolveStatePath("", { fleetId: "" }) => ${JSON.stringify(resolved)}`;
    return null;
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 11b. A null state path (an untyped JS caller) falls back like undefined, as before (""/false/0 throw: check 11).
check("NullStatePathFallsBackAsBefore", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-null-path-"));
  const tmpFile = path.join(tmpDir, "fleet.json");
  const prev = process.env.FLEET_STATE_FILE;
  process.env.FLEET_STATE_FILE = tmpFile;
  try {
    const nullPath = null as unknown as StatePath; // the cast is the point: JS callers can pass null
    const resolved: unknown = resolveStatePath(null as unknown as string);
    if (resolved !== tmpFile) return `resolveStatePath(null) => ${JSON.stringify(resolved)}, want the FLEET_STATE_FILE fallback`;
    let ran = false;
    updateStateFile(() => {
      ran = true;
    }, nullPath);
    if (!ran || !fs.existsSync(tmpFile)) return "updateStateFile(fn, null) did not fall back to resolveStatePath()";
    return null;
  } catch (err) {
    return `a null state path threw: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (prev === undefined) delete process.env.FLEET_STATE_FILE;
    else process.env.FLEET_STATE_FILE = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 11c. A workspace registry whose `workspaces` is not an object reads as no workspaces (it used to spread a
//      string into numbered keys).
check("RegistryWorkspacesIgnoresNonObject", () => {
  for (const data of [{ workspaces: "demo" }, { workspaces: 5 }, { workspaces: null }, null, "demo", []]) {
    const ws = registryWorkspaces(data);
    if (JSON.stringify(ws) !== "{}") return `registryWorkspaces(${JSON.stringify(data)}) => ${JSON.stringify(ws)}`;
  }
  const ok = registryWorkspaces({ workspaces: { demo: { path: "/srv/demo" } } });
  if (ok.demo?.path !== "/srv/demo") return `registryWorkspaces dropped a valid entry: ${JSON.stringify(ok)}`;
  // Unchanged: a private repo config (~/.fleet/repos/<id>.json) that is any other truthy JSON value (here 5 or
  // true) is still an entry with only its id, as in the JS original: the alias resolves, and --list shows it.
  for (const value of ["5", "true"]) {
    const homeFiles = { ".fleet/repos/demo.json": value };
    const alias = runWithFakeHc("fleet/resolve-workspace.ts", ["--workspace", "demo", "--cwd", "{work}"], { ls: null, homeFiles, isolate: true });
    if (alias.status !== 0 || !/"id": "demo"/.test(alias.stdout) || !/"source": "private-config"/.test(alias.stdout)) {
      return `resolve-workspace --workspace demo with repos/demo.json = ${value}: exit ${alias.status} ${alias.stderr.split("\n").find((l) => l.includes("Error")) ?? ""}`;
    }
    const list = runWithFakeHc("fleet/resolve-workspace.ts", ["--list"], { ls: null, homeFiles, isolate: true });
    if (list.status !== 0 || JSON.stringify(JSON.parse(list.stdout)) !== '{"demo":{"id":"demo"}}') {
      return `resolve-workspace --list with repos/demo.json = ${value}: exit ${list.status} ${list.stdout.trim().slice(0, 200)}`;
    }
  }
  return null;
});

// 12-14. Runtime contract for hc JSON (`hc ls|get|wait|run --json`), backed by synthetic fixtures in fixtures/hc/.
//        File names: <decoder>.<valid|invalid>.<case>.json. Valid fixtures decode to the same object;
//        invalid fixtures are rejected with { ok: false } (a decoder never throws).
type Decoder = (value: unknown) => Decoded<unknown>;
const HC_DECODERS: Record<string, Decoder> = {
  "hc-ls": decodeHcLs,
  "hc-get": decodeHcGet,
  "hc-wait": decodeHcWait,
  "hc-run": decodeHcRunResult,
};
function runDecoder(decode: Decoder, value: unknown): Decoded<unknown> | { threw: string } {
  try {
    return decode(value);
  } catch (err) {
    return { threw: err instanceof Error ? err.message : String(err) };
  }
}

/** The `status` values a valid fixture carries (every terminal for hc ls). */
function fixtureStatuses(f: HcFixture): unknown[] {
  if (!isRecord(f.value)) return [];
  if (f.decoder === "hc-ls") return Array.isArray(f.value.terminals) ? f.value.terminals.map((t: unknown) => (isRecord(t) ? t.status : undefined)) : [];
  return [f.value.status];
}

check("HcJsonContractFixtures", () => {
  const fixtures = hcFixtures();
  for (const name of Object.keys(HC_DECODERS)) {
    const own = fixtures.filter((f) => f.decoder === name);
    if (!own.some((f) => f.kind === "valid") || !own.some((f) => f.kind === "invalid")) {
      return `${name}: needs at least one valid and one invalid fixture`;
    }
  }
  for (const f of fixtures) {
    const decode = HC_DECODERS[f.decoder];
    if (!decode || (f.kind !== "valid" && f.kind !== "invalid")) return `${f.file}: unknown fixture name`;
    const res = runDecoder(decode, f.value);
    if ("threw" in res) return `${f.file}: decoder threw: ${res.threw}`;
    if (f.kind === "valid" && (!res.ok || res.value !== f.value)) return `${f.file}: valid payload rejected: ${JSON.stringify(res)}`;
    if (f.kind === "invalid" && (res.ok || !res.error)) return `${f.file}: malformed payload accepted: ${JSON.stringify(res)}`;
  }
  // Each of ls/get/wait covers status as a string AND as a { state, kind, msg } object.
  for (const name of ["hc-ls", "hc-get", "hc-wait"]) {
    const all = fixtures.filter((f) => f.decoder === name && f.kind === "valid").flatMap(fixtureStatuses);
    if (!all.some((st) => typeof st === "string")) return `${name}: no valid fixture has status as a string`;
    if (!all.some((st) => isRecord(st) && typeof st.state === "string")) return `${name}: no valid fixture has status as an object`;
  }
  return null;
});

check("HcStatusFromDecodedPayloads", () => {
  const get = decodeHcGet(fixture("hc-get.valid.status-object.json").value);
  const st = get.ok ? normalizeHcStatus(get.value.status) : null;
  if (!st || st.state !== "blocked" || st.kind !== "permission" || st.msg !== "Allow Bash: npm test?") {
    return `hc get object status did not normalize: ${JSON.stringify(st)}`;
  }
  const ls = decodeHcLs(fixture("hc-ls.valid.status-string.json").value);
  const blocked = ls.ok ? ls.value.terminals.filter((t) => normalizeHcStatus(t.status).state === "blocked").map((t) => t.address) : null;
  if (JSON.stringify(blocked) !== JSON.stringify(["term-b2"])) return `hc ls string status did not normalize: ${JSON.stringify(blocked)}`;
  const wait = decodeHcWait(fixture("hc-wait.valid.blocked.json").value);
  const ws = wait.ok ? normalizeHcStatus(wait.value.status) : null;
  if (!wait.ok || !ws || ws.state !== "blocked" || ws.msg !== "Which ADR is current?" || wait.value.reason !== "blocked") {
    return `hc wait object status did not normalize: ${JSON.stringify({ wait, ws })}`;
  }
  return null;
});

check("HcParseFallsBackOnBadOutput", () => {
  const cases: [string, Decoder][] = [
    ["", decodeHcLs],
    ["not json at all", decodeHcLs],
    ["{ truncated", decodeHcGet],
    [fixture("hc-ls.invalid.terminals-not-array.json").text, decodeHcLs],
    [fixture("hc-get.invalid.missing-address.json").text, decodeHcGet],
    [fixture("hc-wait.invalid.reason-number.json").text, decodeHcWait],
    [fixture("hc-run.invalid.sent-string.json").text, decodeHcRunResult],
  ];
  for (const [raw, decode] of cases) {
    let got: unknown;
    try {
      got = parseHcJson(raw, decode);
    } catch (err) {
      return `parseHcJson(${JSON.stringify(raw.slice(0, 40))}) threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (got !== null) return `parseHcJson(${JSON.stringify(raw.slice(0, 40))}) => ${JSON.stringify(got)}, want null`;
  }
  const okLs = parseHcJson(fixture("hc-ls.valid.status-object.json").text, decodeHcLs);
  if (!okLs || okLs.terminals.length !== 2 || okLs.terminals[0]?.address !== "term-d4") return `parseHcJson valid ls => ${JSON.stringify(okLs)}`;
  return null;
});

// 14b. decodeHcLsFor checks only the fields a call site reads: drift elsewhere is ignored, a broken read field
//      puts that entry in `bad`, and the top-level shape is checked as in decodeHcLs.
check("HcLsForChecksOnlyReadFields", () => {
  const ALL = { fields: ["address", "name", "state", "status", "agent", "template", "parent", "cwd", "where"], labels: ["role", "lane"] } as const;
  const summary = (value: unknown, reads: Parameters<typeof decodeHcLsFor>[1]) => {
    const res = decodeHcLsFor(value, reads);
    return res.ok ? `${res.value.terminals.length} ok, bad [${res.value.bad.map((b) => b.index).join(",")}], badMachines ${res.value.badMachines}` : "rejected";
  };
  const cases: [string, unknown, Parameters<typeof decodeHcLsFor>[1], string][] = [
    ["drift, reads state/address/name", fixture("hc-ls.invalid.unread-field-drift.json").value, { fields: ["state", "address", "name"] }, "5 ok, bad [], badMachines 0"],
    ["drift, reads where", fixture("hc-ls.invalid.unread-field-drift.json").value, { fields: ["where"] }, "2 ok, bad [0,2,3], badMachines 0"],
    ["drift, reads label round", fixture("hc-ls.invalid.unread-field-drift.json").value, { fields: [], labels: ["round"] }, "2 ok, bad [0,2,3], badMachines 0"],
    // `status` is read only through normalizeHcStatus, which takes any value: its sub-fields (here msg) never make an entry bad.
    ["drift, reads status", fixture("hc-ls.invalid.unread-field-drift.json").value, { fields: ["status"] }, "5 ok, bad [], badMachines 0"],
    ["one bad entry, reads address", fixture("hc-ls.invalid.one-bad-entry.json").value, { fields: ["address"] }, "2 ok, bad [2], badMachines 0"],
    ["one bad entry, reads name only", fixture("hc-ls.invalid.one-bad-entry.json").value, { fields: ["name"] }, "3 ok, bad [], badMachines 0"],
    ["machines not an array", fixture("hc-ls.invalid.machines-not-array.json").value, ALL, "0 ok, bad [], badMachines 1"],
    ["null entry skipped", { terminals: [null, { address: "term-a1" }, "odd"] }, ALL, "1 ok, bad [2], badMachines 0"],
    ["top-level array", fixture("hc-ls.invalid.top-level-array.json").value, ALL, "rejected"],
    ["terminals not an array", fixture("hc-ls.invalid.terminals-not-array.json").value, ALL, "rejected"],
    ["missing terminals", fixture("hc-ls.invalid.missing-terminals.json").value, ALL, "rejected"],
  ];
  for (const [label, value, reads, want] of cases) {
    const got = summary(value, reads);
    if (got !== want) return `decodeHcLsFor (${label}): ${got}, want ${want}`;
  }
  // Every payload the strict decoder accepts reads cleanly with all fields.
  for (const f of hcFixtures().filter((x) => x.decoder === "hc-ls" && x.kind === "valid")) {
    const strict = decodeHcLs(f.value);
    const n = strict.ok ? strict.value.terminals.length : -1;
    if (summary(f.value, ALL) !== `${n} ok, bad [], badMachines 0`) return `${f.file}: decodeHcLsFor disagrees with decodeHcLs: ${summary(f.value, ALL)}`;
  }
  return null;
});

// 14c. The hc run / get / wait readers: readHcLaunch gives the old launch decision and hands back hc's own
//      `reason` (never made text, which can throw) for any reply, and decodeHcFields copies only the named
//      fields of an object reply.
check("HcReplyReadersMatchOldReads", () => {
  // The old code: `launched.address || name`, `fm && fm.sent === false`, and `fm.reason` used as it came.
  const old = (reply: unknown) => {
    const r = reply as { address?: unknown; first_message?: { sent?: unknown; reason?: unknown } } | undefined;
    const fm = r?.first_message;
    return { address: r?.address || "NAME", undelivered: Boolean(fm && fm.sent === false), reason: fm?.reason };
  };
  const reasons: unknown[] = ["pane busy", "", 0, false, null, undefined, 5, true, [], ["a", "b"], { code: "busy" }, { toString: 1 }];
  const replies: unknown[] = [
    ...hcFixtures().filter((f) => f.decoder === "hc-run").map((f) => f.value),
    ...reasons.map((reason) => ({ address: "term-x1", name: 5, first_message: { sent: false, reason } })),
    { address: "term-x1", first_message: { sent: "no" } },
    { address: "term-x1", first_message: "sent" },
    // Only `sent === false` is a failed delivery: no `sent`, or another falsy `sent`, is delivered, as before.
    { address: "term-x1", first_message: {} },
    { address: "term-x1", first_message: { sent: null, reason: "pane busy" } },
    { address: "term-x1", first_message: { sent: 0 } },
    { address: "term-x1", first_message: { sent: "" } },
    { address: "", first_message: { sent: true } },
    { first_message: { sent: false } },
    {},
    { raw: "not json" },
    // A reply that is not an object: delivered, no address (PR §5 #7 (b): the old code crashed on null).
    null,
    [],
    5,
  ];
  for (const reply of replies) {
    let got: ReturnType<typeof readHcLaunch>;
    try {
      got = readHcLaunch(reply);
    } catch (err) {
      return `readHcLaunch(${JSON.stringify(reply)}) threw: ${err instanceof Error ? err.message : String(err)}`;
    }
    const want = old(reply);
    if ((got.address || "NAME") !== want.address || Boolean(got.undelivered) !== want.undelivered || (want.undelivered && got.undelivered?.reason !== want.reason)) {
      return `readHcLaunch(${JSON.stringify(reply)}) = ${JSON.stringify(got)}, the old code read ${JSON.stringify(want)}`;
    }
  }
  // A non-string address is not used (the launcher falls back to its --name; the old code passed it on).
  if (readHcLaunch({ address: 5 }).address !== null) return "readHcLaunch kept a numeric address";
  const read = decodeHcFields(["state", "status", "reason"]);
  const drift = read(fixture("hc-wait.invalid.timeout-unread-drift.json").value);
  if (!drift.ok || JSON.stringify(drift.value) !== '{"state":"live","reason":"timeout"}') return `decodeHcFields kept other fields: ${JSON.stringify(drift)}`;
  for (const value of [null, [], "live", 5]) if (read(value).ok) return `decodeHcFields accepted ${JSON.stringify(value)}`;
  return null;
});

// 15-20. What each hc ls call site (governor, next-milestone guard, reconcile, spec-review, TUI) does with a bad
//        reply, end to end with a fake `hc`: see check-hc-call-sites.ts.
checkHcCallSites(check);

// 21-25. What each hc run / get / wait call site (next-milestone launch, spec-review launch and wait loop, TUI
//        blocked detail) does when fields it never reads drift, end to end with a fake `hc`: see check-hc-reply-sites.ts.
checkHcReplySites(check);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const r of results) {
    const tag = r.passed ? "PROVED (in grammar)" : "VIOLATED";
    console.log(`  [${tag}] ${r.name}${r.counterexample ? `\n      Counterexample: ${r.counterexample}` : ""}`);
  }
}

process.exit(results.every((r) => r.passed) ? 0 : 1);
