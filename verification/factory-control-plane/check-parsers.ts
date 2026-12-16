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
  decodeHcGet,
  decodeHcLs,
  decodeHcRunResult,
  decodeHcWait,
  isRecord,
  parseHcJson,
  type Decoded,
} from "../../fleet/hc-contract.ts";
import { buildAgentName, slugify } from "../../fleet/next-milestone.ts";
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
import { runWithFakeHc, type FakeHcOptions, type FakeHcRun } from "./fake-hc.ts";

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

// 11. NonEmpty guard: an empty-string state path is rejected, never resolved to some other fleet file.
//     (Before the TypeScript migration, "" silently fell back to resolveStatePath(); see PR body.)
check("UpdateStateFileRejectsEmptyStatePath", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-empty-path-"));
  const tmpFile = path.join(tmpDir, "fleet.json");
  const prev = { FLEET_STATE_FILE: process.env.FLEET_STATE_FILE, FLEET_ID: process.env.FLEET_ID };
  // Any fallback would land in this temp file, never in the real ~/.fleet.
  process.env.FLEET_STATE_FILE = tmpFile;
  try {
    let mutatorRan = false;
    let threw: unknown = null;
    try {
      // The cast is the point: a JS caller (or a shim importer) can still pass "" at run time.
      updateStateFile(() => {
        mutatorRan = true;
      }, "" as StatePath);
    } catch (err) {
      threw = err;
    }
    const msg = threw instanceof Error ? threw.message : String(threw);
    if (!threw) return `updateStateFile(..., "") was not rejected${fs.existsSync(tmpFile) ? " (it wrote the fallback state file)" : ""}`;
    if (!/non-empty/i.test(msg)) return `updateStateFile(..., "") threw an unexpected error: ${msg}`;
    if (mutatorRan || fs.existsSync(tmpFile)) return `updateStateFile(..., "") ran the mutator or wrote ${tmpFile}`;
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

// 12-14. Runtime contract for hc JSON (`hc ls|get|wait|run --json`), backed by synthetic fixtures in fixtures/hc/.
//        File names: <decoder>.<valid|invalid>.<case>.json. Valid fixtures decode to the same object;
//        invalid fixtures are rejected with { ok: false } (a decoder never throws).
const HC_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "hc");
type Decoder = (value: unknown) => Decoded<unknown>;
const HC_DECODERS: Record<string, Decoder> = {
  "hc-ls": decodeHcLs,
  "hc-get": decodeHcGet,
  "hc-wait": decodeHcWait,
  "hc-run": decodeHcRunResult,
};
type HcFixture = { file: string; decoder: string; kind: string; text: string; value: unknown };

function hcFixtures(): HcFixture[] {
  return fs
    .readdirSync(HC_FIXTURES)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => {
      const [decoder = "", kind = ""] = file.split(".");
      const text = fs.readFileSync(path.join(HC_FIXTURES, file), "utf8");
      return { file, decoder, kind, text, value: JSON.parse(text) as unknown };
    });
}

function fixture(file: string): HcFixture {
  const found = hcFixtures().find((f) => f.file === file);
  if (!found) throw new Error(`missing fixture ${file}`);
  return found;
}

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

// 15-16. Fail-closed decisions on hc decode failures, checked end to end with a fake `hc` (fake-hc.ts).
//        "hc not runnable" (no hc, or hc exits non-zero) keeps the old behavior in both scripts.
const UNUSABLE_LS: [string, string][] = [
  ["not JSON", "not json at all"],
  ["empty output", ""],
  ["top-level array", fixture("hc-ls.invalid.top-level-array.json").text],
  ["terminals not an array", fixture("hc-ls.invalid.terminals-not-array.json").text],
];

function governorReport(run: FakeHcRun): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(run.stdout);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

check("GovernorFailsClosedOnUnusableHcPayload", () => {
  const gov = (opts: FakeHcOptions) => runWithFakeHc("fleet/governor.ts", ["--check", "--cwd", "{work}"], opts);
  // Whole payload unusable -> CRITICAL, exit 1, the usual critical action.
  for (const [label, ls] of UNUSABLE_LS) {
    const run = gov({ ls });
    const rep = governorReport(run);
    if (
      run.status !== 1 ||
      rep?.status !== "CRITICAL_PRESSURE" ||
      rep?.hcCritical !== true ||
      !/hc ls --json contract violation/.test(String(rep?.hcError)) ||
      rep?.action !== "block_new_lanes"
    ) {
      return `governor with ${label} hc ls output: exit ${run.status}, report ${run.stdout.slice(0, 400)}`;
    }
  }
  // One odd entry is skipped and the rest are counted (old per-entry semantics).
  const mixed = governorReport(gov({ ls: fixture("hc-ls.invalid.one-bad-entry.json").text }));
  if (mixed?.liveAgents !== 2 || mixed?.hcCritical !== false) {
    return `governor did not skip the odd entry and count the rest: ${JSON.stringify(mixed)}`;
  }
  const valid = governorReport(gov({ ls: fixture("hc-ls.valid.status-string.json").text }));
  if (valid?.liveAgents !== 1 || valid?.hcCritical !== false || valid?.hcError !== null) {
    return `governor miscounted a valid hc ls: ${JSON.stringify(valid)}`;
  }
  // hc not runnable: unchanged (0 live agents, not critical because of hc).
  for (const [label, opts] of [
    ["no hc on PATH", { ls: null, hcOnPath: false }],
    ["hc exits 1", { ls: fixture("hc-ls.valid.status-string.json").text, exitCode: 1 }],
  ] as [string, FakeHcOptions][]) {
    const rep = governorReport(gov(opts));
    if (rep?.liveAgents !== 0 || rep?.hcCritical !== false) return `governor with ${label}: ${JSON.stringify(rep)}`;
  }
  return null;
});

check("DuplicateGuardRefusesOnHcDecodeFailure", () => {
  const SPEC = { "spec.md": "# Demo spec\n" };
  const args = ["--milestone", "M9: Demo", "--spec", "spec.md", "--cwd", "{work}", "--skip-governor"];
  const nm = (opts: FakeHcOptions, dryRun = true) =>
    runWithFakeHc("fleet/next-milestone.ts", dryRun ? [...args, "--dry-run"] : args, { workFiles: SPEC, ...opts });
  const refusals: [string, string][] = [
    ...UNUSABLE_LS,
    ["one entry that cannot be decoded", fixture("hc-ls.invalid.one-bad-entry.json").text],
  ];
  for (const [label, ls] of refusals) {
    const run = nm({ ls });
    if (run.status !== 1 || !/refusing to launch/.test(run.stderr) || run.hcCalls.some((c) => c.startsWith("run"))) {
      return `dry-run with ${label} hc ls output did not refuse: exit ${run.status} stderr ${JSON.stringify(run.stderr.slice(0, 300))}`;
    }
  }
  // A real launch (not --dry-run) also refuses and never calls `hc run`.
  const launch = nm({ ls: fixture("hc-ls.invalid.one-bad-entry.json").text }, false);
  if (launch.status !== 1 || !/refusing to launch/.test(launch.stderr) || launch.hcCalls.some((c) => c.startsWith("run"))) {
    return `launch with an undecodable hc ls entry: exit ${launch.status}, hc calls ${JSON.stringify(launch.hcCalls)}`;
  }
  // Unchanged: a live terminal for the milestone is a duplicate; an empty fleet and "hc not runnable" proceed.
  const dup = nm({ ls: fixture("hc-ls.valid.live-milestone.json").text });
  if (dup.status !== 1 || !/already has a live hc terminal/.test(dup.stderr)) return `duplicate not detected: ${dup.stderr.slice(0, 300)}`;
  for (const [label, opts] of [
    ["empty hc ls", { ls: fixture("hc-ls.valid.empty.json").text }],
    ["no hc on PATH", { ls: null, hcOnPath: false }],
    ["hc exits 1", { ls: fixture("hc-ls.valid.empty.json").text, exitCode: 1 }],
  ] as [string, FakeHcOptions][]) {
    const run = nm(opts);
    if (run.status !== 0 || !/"dryRun": true/.test(run.stdout)) return `dry-run with ${label} should proceed: exit ${run.status} ${run.stderr.slice(0, 300)}`;
  }
  return null;
});

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const r of results) {
    const tag = r.passed ? "PROVED (in grammar)" : "VIOLATED";
    console.log(`  [${tag}] ${r.name}${r.counterexample ? `\n      Counterexample: ${r.counterexample}` : ""}`);
  }
}

process.exit(results.every((r) => r.passed) ? 0 : 1);
