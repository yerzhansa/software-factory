#!/usr/bin/env node
/**
 * Generated-input property checks directly against real pure JS functions in:
 *   - fleet/spec-review.mjs (readReport, missingFromSpec, buildReviewerName)
 *   - fleet/next-milestone.mjs (buildAgentName, slugify)
 *
 * JavaScript RegExp/string parsers have no sound static verifier, so we test
 * the real functions exhaustively over a bounded input grammar instead of hand-modeling them.
 *
 * Real JS parser property checks for fleet/spec-review.mjs and fleet/next-milestone.mjs.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReviewerName, missingFromSpec, normalizeHcStatus, readReport, resolveReviewTarget } from "../../fleet/spec-review.mjs";
import { buildAgentName, slugify } from "../../fleet/next-milestone.mjs";
import { carryForwardGate, checkReadyToMerge, updateStateFile } from "../../fleet/state.mjs";
import { clampPlaywrightWorkers } from "../../fleet/slot-lock.mjs";
import { collectNeedsYouItems } from "../../herdr-plugin/bin/fleet-view-tui.mjs";

const results = [];

function check(name, fn) {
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
  const s4 = {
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
  if (!r1.ok || s4.gates["formal-verification"].sha !== "sha2" || s4.gates["formal-verification"].carriedFrom !== "sha1" || s4.gates["formal-verification"].report !== "/tmp/formal.md") {
    return `Valid carry-forward failed or lost metadata: ${JSON.stringify({ r1, gate: s4.gates["formal-verification"] })}`;
  }
  const ready = checkReadyToMerge(s4, { sha: "sha2", ui: false, e2e: true, models: false, formal: true });
  if (!ready.ok) {
    return `checkReadyToMerge rejected carried-forward gate: ${JSON.stringify(ready)}`;
  }
  // Second carry-forward retains original proof SHA (sha1)
  const r2 = carryForwardGate(s4, { gate: "formal-verification", from: "sha2", to: "sha3", reason: "copy tweak" });
  if (!r2.ok || s4.gates["formal-verification"].carriedFrom !== "sha1") {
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
      { address: "t81", name: "spec-rev-1571-r1", state: "live", status: "blocked" },
      { address: "t82", name: "finished-agent", state: "finished", status: "blocked" },
      { address: "t83", name: "working-agent", state: "live", status: "working" },
    ],
    blockedDetails: { t81: "approve plan" },
    allLanes: [
      { fleetId: "enduragent-release", id: "release-0141", title: "Store submit", status: "blocked", note: "waiting on operator", terminal: "t6x" },
      { fleetId: "enduragent-desktop", id: "epic", title: "Epic", status: "verifying", terminal: "t5z" },
    ],
  });
  if (items.length !== 2 || items[0].tag !== "hc:t81" || !items[0].text.includes("approve plan") || items[1].tag !== "enduragent-release:release-0141") {
    return `collectNeedsYouItems missed blocked hc or lane: ${JSON.stringify(items)}`;
  }
  // Deduplicates when an open question already covers the blocked terminal or lane
  const deduped = collectNeedsYouItems({
    openQs: [{ fleetId: "f1", id: "spec-1571", text: "Reviewer needs input in hc terminal t81 (spec-rev-1571-r1)" }],
    hcAgents: [{ address: "t81", name: "spec-rev-1571-r1", state: "live", status: "blocked" }],
    allLanes: [{ fleetId: "f1", id: "spec-1571", title: "Spec", status: "blocked", terminal: "t81" }],
  });
  if (deduped.length !== 1 || deduped[0].kind !== "question") {
    return `collectNeedsYouItems produced duplicate entries: ${JSON.stringify(deduped)}`;
  }
  return null;
});

// 11. Regression guard: updateStateFile with empty-string statePath falls back to resolveStatePath (never ENOENT rename to '')
check("UpdateStateFileHandlesEmptyStatePath", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-empty-path-"));
  const tmpFile = path.join(tmpDir, "fleet.json");
  const prevEnv = process.env.FLEET_STATE_FILE;
  process.env.FLEET_STATE_FILE = tmpFile;
  try {
    const st = updateStateFile((s) => {
      s.milestone = "empty-path-check";
    }, "");
    if (st.milestone !== "empty-path-check" || !fs.existsSync(tmpFile)) {
      return `updateStateFile(..., "") did not write fallback state file`;
    }
    return null;
  } catch (err) {
    return `updateStateFile(..., "") threw: ${err?.message || err}`;
  } finally {
    if (prevEnv === undefined) delete process.env.FLEET_STATE_FILE;
    else process.env.FLEET_STATE_FILE = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
