#!/usr/bin/env node
/**
 * Red-first unit & CLI verification for structured questions, auto-reconciliation,
 * staleness, notBefore visibility, archive guards, and legacy migration.
 *
 * Uses temp HOME/FLEET_HOME and a stub `gh` first on PATH — never touches the real
 * `~/.fleet` or real GitHub.
 *
 * Prints `selftest: N/N passed`; exits 1 on any failure.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE_TS = path.join(FACTORY, "fleet", "state.ts");
const STATE_MJS = path.join(FACTORY, "fleet", "state.mjs");
const questionsMod = await import("../../fleet/questions.ts").catch(() => null);
const tuiMod = (await import("../../herdr-plugin/bin/fleet-view-tui.ts")) as Record<string, unknown>;

let passed = 0;
const failures: string[] = [];

function check(name: string, fn: () => string | null): void {
  let err: string | null;
  try {
    err = fn();
  } catch (e) {
    err = `threw: ${e instanceof Error ? e.stack || e.message : String(e)}`;
  }
  if (err === null) passed += 1;
  else failures.push(`${name}: ${err}`);
}

type Sandbox = {
  root: string;
  home: string;
  bin: string;
  fleetHome: string;
  fleetsDir: string;
  archiveDir: string;
  env: NodeJS.ProcessEnv;
  runState: (args: string[], opts?: { shim?: boolean; env?: NodeJS.ProcessEnv }) => { status: number | null; stdout: string; stderr: string };
  readFleet: (fleetId: string) => Record<string, unknown>;
  writeFleet: (fleetId: string, data: Record<string, unknown>) => string;
  setStubGh: (scriptBody: string) => void;
  cleanup: () => void;
};

function makeSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-questions-test-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const fleetHome = path.join(home, ".fleet");
  const fleetsDir = path.join(fleetHome, "fleets");
  const archiveDir = path.join(fleetHome, "archive");
  for (const d of [home, bin, fleetsDir, archiveDir]) fs.mkdirSync(d, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    FLEET_HOME: fleetHome,
  };

  const setStubGh = (scriptBody: string) => {
    const ghPath = path.join(bin, "gh");
    fs.writeFileSync(ghPath, `#!/bin/sh\n${scriptBody}\n`);
    fs.chmodSync(ghPath, 0o755);
  };

  // Default stub gh fails closed so no real gh can ever run.
  setStubGh("exit 1");

  const runState = (args: string[], opts?: { shim?: boolean; env?: NodeJS.ProcessEnv }) => {
    const entry = opts?.shim ? STATE_MJS : STATE_TS;
    const r = spawnSync(process.execPath, [entry, ...args], {
      cwd: root,
      env: { ...env, ...(opts?.env ?? {}) },
      encoding: "utf8",
      timeout: 15_000,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  const readFleet = (fleetId: string) =>
    JSON.parse(fs.readFileSync(path.join(fleetsDir, `${fleetId}.json`), "utf8")) as Record<string, unknown>;

  const writeFleet = (fleetId: string, data: Record<string, unknown>) => {
    const p = path.join(fleetsDir, `${fleetId}.json`);
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
    return p;
  };

  return {
    root,
    home,
    bin,
    fleetHome,
    fleetsDir,
    archiveDir,
    env,
    runState,
    readFleet,
    writeFleet,
    setStubGh,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// 1. Topic replace: asking with an existing topic replaces the old item instead of duplicating it
check("topic replace: second ask with same topic replaces old item and preserves createdAt", () => {
  const sb = makeSandbox();
  try {
    const r1 = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "cutover-1",
      "--topic", "hook-cutover",
      "--kind", "decision",
      "--owner", "operator",
      "--text", "First cutover note",
    ]);
    if (r1.status !== 0) return `first ask failed (${r1.status}): ${r1.stderr}`;
    const q1 = ((sb.readFleet("alpha").questions as Array<Record<string, unknown>>) ?? [])[0];
    if (!q1 || q1.topic !== "hook-cutover" || q1.kind !== "decision" || q1.owner !== "operator") {
      return `first ask did not store structured fields: ${JSON.stringify(q1)}`;
    }
    const firstCreatedAt = Number(q1.createdAt);
    if (!Number.isFinite(firstCreatedAt) || firstCreatedAt <= 0) {
      return `first ask missing valid createdAt: ${JSON.stringify(q1)}`;
    }

    const r2 = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "cutover-2",
      "--topic", "hook-cutover",
      "--kind", "operator-step",
      "--owner", "operator",
      "--text", "Updated cutover note",
    ]);
    if (r2.status !== 0) return `second ask failed (${r2.status}): ${r2.stderr}`;
    const qs = (sb.readFleet("alpha").questions as Array<Record<string, unknown>>) ?? [];
    if (qs.length !== 1) return `expected 1 question after topic replace, got ${qs.length}: ${JSON.stringify(qs)}`;
    const cur = qs[0]!;
    if (cur.text !== "Updated cutover note" || cur.kind !== "operator-step") {
      return `replaced question missing updated fields: ${JSON.stringify(cur)}`;
    }
    if (cur.createdAt !== firstCreatedAt) {
      return `createdAt changed on replace (${String(cur.createdAt)} != ${firstCreatedAt})`;
    }
    if (Number(cur.updatedAt) < firstCreatedAt) {
      return `updatedAt (${String(cur.updatedAt)}) < createdAt (${firstCreatedAt})`;
    }
    return null;
  } finally {
    sb.cleanup();
  }
});

// 2. Auto-answer on a merged PR (stub gh), plus multi-condition ALL semantics
check("auto-answer: merged PR via stub gh auto-answers and increments answeredCount", () => {
  const sb = makeSandbox();
  try {
    const markerFile = path.join(sb.root, "done.flag");
    sb.setStubGh(`
if [ "$1" = "pr" ] && [ "$2" = "view" ] && [ "$3" = "101" ]; then
  echo '{"state":"MERGED","mergedAt":"2026-12-18T12:00:00Z"}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ] && [ "$3" = "102" ]; then
  echo '{"state":"OPEN","mergedAt":null}'
  exit 0
fi
exit 1
`);
    // Single condition: PR #101 is merged -> should auto-answer
    const a1 = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "merge-101",
      "--topic", "merge-101",
      "--kind", "operator-step",
      "--owner", "operator",
      "--text", "Merge PR #101",
      "--done-when", JSON.stringify({ type: "pr-merged", repo: "acme/demo", number: 101 }),
    ]);
    if (a1.status !== 0) return `ask merge-101 failed: ${a1.stderr}`;

    // Multi-condition: PR #101 merged AND markerFile exists (missing!) -> MUST stay open
    const a2 = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "combo-101",
      "--topic", "combo-101",
      "--kind", "operator-step",
      "--owner", "operator",
      "--text", "Merge PR #101 and write marker",
      "--done-when", JSON.stringify([
        { type: "pr-merged", repo: "acme/demo", number: 101 },
        { type: "file-exists", path: markerFile },
      ]),
    ]);
    if (a2.status !== 0) return `ask combo-101 failed: ${a2.stderr}`;

    // Open PR #102 -> MUST stay open
    const a3 = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "merge-102",
      "--topic", "merge-102",
      "--text", "Merge PR #102",
      "--done-when", JSON.stringify({ type: "pr-merged", repo: "acme/demo", number: 102 }),
    ]);
    if (a3.status !== 0) return `ask merge-102 failed: ${a3.stderr}`;

    const rec = sb.runState(["reconcile-questions", "--fleet", "alpha"], { shim: true });
    if (rec.status !== 0) return `reconcile-questions failed (${rec.status}): ${rec.stderr}`;
    const state = sb.readFleet("alpha");
    const openIds = ((state.questions as Array<Record<string, unknown>>) ?? []).map((q) => q.id);
    if (openIds.includes("merge-101")) return `merge-101 was not auto-answered: ${rec.stdout}`;
    if (!openIds.includes("combo-101")) return `combo-101 was prematurely auto-answered despite missing file!`;
    if (!openIds.includes("merge-102")) return `merge-102 was prematurely auto-answered while PR is OPEN!`;
    if (Number(state.answeredCount) !== 1) return `answeredCount=${String(state.answeredCount)}, want 1`;

    // Now create markerFile -> combo-101 should auto-answer on next reconcile
    fs.writeFileSync(markerFile, "ok");
    const rec2 = sb.runState(["reconcile-questions", "--all"]);
    if (rec2.status !== 0) return `second reconcile-questions failed (${rec2.status}): ${rec2.stderr}`;
    const state2 = sb.readFleet("alpha");
    const openIds2 = ((state2.questions as Array<Record<string, unknown>>) ?? []).map((q) => q.id);
    if (openIds2.includes("combo-101")) return `combo-101 did not auto-answer once both conditions were met`;
    if (Number(state2.answeredCount) !== 2) return `answeredCount=${String(state2.answeredCount)}, want 2`;

    // Verify auto-answer reasons were logged strictly inside FLEET_HOME/question-resolutions.jsonl
    const logPath = path.join(sb.fleetHome, "question-resolutions.jsonl");
    if (!fs.existsSync(logPath)) return `resolution log missing at ${logPath}`;
    const logEntries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    if (logEntries.length !== 2 || !logEntries.some((e) => e.id === "merge-101" && String(e.reason).includes("merged"))) {
      return `unexpected resolution log entries: ${JSON.stringify(logEntries)}`;
    }
    return null;
  } finally {
    sb.cleanup();
  }
});

// 3. Unknown / gh failure / disallowed command-ok keeps the item open (fail-safe)
check("fail-safe: gh error, invalid JSON, and disallowed command-ok keep items open", () => {
  const sb = makeSandbox();
  try {
    const pwnMarker = path.join(sb.root, "pwned");
    sb.setStubGh("echo 'not-json-error' >&2; exit 1");
    sb.writeFleet("alpha", {
      fleetId: "alpha",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        {
          id: "gh-broken",
          topic: "gh-broken",
          kind: "operator-step",
          owner: "operator",
          text: "Waiting on flaky gh",
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          doneWhen: [{ type: "pr-merged", repo: "acme/demo", number: 55 }],
          answered: false,
        },
        {
          id: "bad-cmd",
          topic: "bad-cmd",
          kind: "operator-step",
          owner: "operator",
          text: "Disallowed shell command must never run or resolve",
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          doneWhen: [{ type: "command-ok", cmd: `touch ${pwnMarker}` }],
          answered: false,
        },
        {
          id: "bad-after",
          topic: "bad-after",
          kind: "info",
          owner: "operator",
          text: "Unparseable after date must fail safe",
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          doneWhen: [{ type: "after", at: "not-a-real-date" }],
          answered: false,
        },
      ],
    });
    const rec = sb.runState(["reconcile-questions", "--fleet", "alpha"]);
    if (rec.status !== 0) return `reconcile-questions failed on unknown conditions (${rec.status}): ${rec.stderr}`;
    if (fs.existsSync(pwnMarker)) return `SECURITY VIOLATION: disallowed command-ok executed!`;
    const state = sb.readFleet("alpha");
    const openIds = ((state.questions as Array<Record<string, unknown>>) ?? []).map((q) => q.id);
    if (openIds.length !== 3) return `expected all 3 unknown items to stay open, got ${JSON.stringify(openIds)}`;
    if (Number(state.answeredCount) !== 0) return `answeredCount changed on unknown: ${String(state.answeredCount)}`;
    return null;
  } finally {
    sb.cleanup();
  }
});

// 3b. F-01 regression: mixed [met, unknown/unrecognized] doneWhen MUST stay open and not be marked stale
check("fail-safe F-01: mixed met + unrecognized/malformed doneWhen keeps item open and non-stale", () => {
  const sb = makeSandbox();
  try {
    const now = Date.now();
    const oldTs = now - 5 * 24 * 60 * 60 * 1000;
    sb.writeFleet("alpha", {
      fleetId: "alpha",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        {
          id: "mixed-unknown",
          topic: "mixed-unknown",
          kind: "operator-step",
          owner: "operator",
          text: "Met condition paired with unknown condition type must NOT auto-answer",
          createdAt: oldTs,
          updatedAt: oldTs,
          doneWhen: [
            { type: "after", at: "2020-01-01T00:00:00Z" },
            { type: "workflow-passed", name: "ci" },
          ],
          answered: false,
        },
        {
          id: "mixed-malformed",
          topic: "mixed-malformed",
          kind: "operator-step",
          owner: "operator",
          text: "Met condition paired with string PR number must NOT auto-answer",
          createdAt: oldTs,
          updatedAt: oldTs,
          doneWhen: [
            { type: "after", at: "2020-01-01T00:00:00Z" },
            { type: "pr-merged", repo: "acme/demo", number: "101" },
          ],
          answered: false,
        },
      ],
    });
    const rec = sb.runState(["reconcile-questions", "--fleet", "alpha"]);
    if (rec.status !== 0) return `reconcile-questions failed: ${rec.stderr}`;
    const state = sb.readFleet("alpha");
    const qs = (state.questions as Array<Record<string, unknown>>) ?? [];
    if (qs.length !== 2 || Number(state.answeredCount) !== 0) {
      return `prematurely auto-answered mixed-unknown/malformed question: ${JSON.stringify({ qs, answeredCount: state.answeredCount })}`;
    }
    if (questionsMod && typeof questionsMod.isQuestionStale === "function") {
      if (questionsMod.isQuestionStale(qs[0]!, now)) {
        return "question with unrecognized doneWhen entry was wrongly classified stale";
      }
    }
    return null;
  } finally {
    sb.cleanup();
  }
});

// 4. Other doneWhen types: pr-closed, release-published, allowlisted command-ok, after
check("doneWhen types: pr-closed, release-published, allowlisted command-ok, and after", () => {
  const sb = makeSandbox();
  try {
    sb.setStubGh(`
if [ "$1" = "pr" ] && [ "$2" = "view" ] && [ "$3" = "77" ]; then
  echo '{"state":"CLOSED","mergedAt":null}'
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "view" ] && [ "$3" = "v2.0.0" ]; then
  echo '{"isDraft":false,"tagName":"v2.0.0","publishedAt":"2026-12-18T10:00:00Z"}'
  exit 0
fi
exit 1
`);
    sb.writeFleet("alpha", {
      fleetId: "alpha",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        {
          id: "q-closed",
          topic: "q-closed",
          text: "PR 77 closed",
          doneWhen: [{ type: "pr-closed", repo: "acme/demo", number: 77 }],
          answered: false,
        },
        {
          id: "q-rel",
          topic: "q-rel",
          text: "Release v2.0.0 published",
          doneWhen: [{ type: "release-published", repo: "acme/demo", tag: "v2.0.0" }],
          answered: false,
        },
        {
          id: "q-cmd",
          topic: "q-cmd",
          text: "Node installed",
          doneWhen: [{ type: "command-ok", cmd: "node --version" }],
          answered: false,
        },
        {
          id: "q-after-past",
          topic: "q-after-past",
          text: "Past after deadline",
          doneWhen: [{ type: "after", at: "2020-01-01 00:00 +00" }],
          answered: false,
        },
        {
          id: "q-after-future",
          topic: "q-after-future",
          text: "Future after deadline",
          doneWhen: [{ type: "after", at: "2099-01-01 00:00 +05" }],
          answered: false,
        },
      ],
    });
    const rec = sb.runState(["reconcile-questions", "--fleet", "alpha"]);
    if (rec.status !== 0) return `reconcile-questions failed: ${rec.stderr}`;
    const state = sb.readFleet("alpha");
    const openIds = ((state.questions as Array<Record<string, unknown>>) ?? []).map((q) => q.id);
    if (JSON.stringify(openIds) !== JSON.stringify(["q-after-future"])) {
      return `expected only q-after-future open, got ${JSON.stringify(openIds)} (${rec.stdout})`;
    }
    if (Number(state.answeredCount) !== 4) return `answeredCount=${String(state.answeredCount)}, want 4`;
    return null;
  } finally {
    sb.cleanup();
  }
});

// 5. notBefore hides the item until timestamp passes
check("notBefore: hides item before timestamp and reveals after timestamp", () => {
  const sb = makeSandbox();
  try {
    const r = sb.runState([
      "--fleet", "alpha", "ask",
      "--id", "brand-check",
      "--topic", "brand-check",
      "--kind", "operator-step",
      "--owner", "operator",
      "--not-before", "2026-12-20 09:25 +05",
      "--text", "Retry Google brand check",
    ]);
    if (r.status !== 0) return `ask with --not-before failed (${r.status}): ${r.stderr}`;
    const q = ((sb.readFleet("alpha").questions as Array<Record<string, unknown>>) ?? [])[0];
    const wantTs = Date.parse("2026-12-20T09:25:00+05:00");
    if (!q || q.notBefore !== wantTs) {
      return `notBefore=${String(q?.notBefore)}, want ${wantTs}`;
    }
    return null;
  } finally {
    sb.cleanup();
  }
});

// 6. Staleness & TUI collector checks (notBefore hiding, stale? mark, coordinator split, old-format migration)
check("notBefore + staleness + owner split + old-format compatibility in collector", () => {
  if (!questionsMod || typeof questionsMod.isQuestionStale !== "function" || typeof questionsMod.normalizeQuestion !== "function") {
    return "fleet/questions.ts missing isQuestionStale or normalizeQuestion";
  }
  const collectNeedsYou = tuiMod.collectNeedsYouItems as ((arg: Record<string, unknown>) => Array<Record<string, unknown>>) | undefined;
  const collectCoordinator = tuiMod.collectCoordinatorItems as ((arg: Record<string, unknown>) => Array<Record<string, unknown>>) | undefined;
  if (typeof collectNeedsYou !== "function" || typeof collectCoordinator !== "function") {
    return "fleet-view-tui.ts must export collectNeedsYouItems and collectCoordinatorItems";
  }

  const now = Date.parse("2026-12-19T12:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;

  // Stale marking: > 3 days without update and no doneWhen -> stale; with doneWhen -> NOT stale; <= 3 days -> NOT stale
  const staleQ = { id: "s1", text: "Old decision", updatedAt: now - 4 * DAY };
  const autoQ = { id: "s2", text: "Old auto", updatedAt: now - 5 * DAY, doneWhen: [{ type: "after" as const, at: now + DAY }] };
  const freshQ = { id: "s3", text: "Fresh", updatedAt: now - 2 * DAY };
  const legacyQ = { id: "s4", text: "Legacy un-timestamped" };

  if (!questionsMod.isQuestionStale(staleQ, now)) return "expected 4d question with no doneWhen to be stale";
  if (questionsMod.isQuestionStale(autoQ, now)) return "question with doneWhen must NOT be marked stale";
  if (questionsMod.isQuestionStale(freshQ, now)) return "2d question must NOT be marked stale";
  if (questionsMod.isQuestionStale(legacyQ, now)) return "un-timestamped legacy question must NOT fabricate stale age";

  // Old-format migration defaults: kind=info, owner=operator, doneWhen=[]
  const normLegacy = questionsMod.normalizeQuestion(legacyQ);
  if (normLegacy.kind !== "info" || normLegacy.owner !== "operator" || normLegacy.doneWhen.length !== 0) {
    return `legacy normalization wrong: ${JSON.stringify(normLegacy)}`;
  }

  const openQs = [
    { fleetId: "f1", id: "op-stale", topic: "op-stale", kind: "decision", owner: "operator", text: "Old call", updatedAt: now - 4 * DAY },
    { fleetId: "f1", id: "op-future", topic: "op-future", kind: "operator-step", owner: "operator", text: "Future step", updatedAt: now - 1000, notBefore: now + 60_000 },
    { fleetId: "f1", id: "coord-1", topic: "coord-1", kind: "coordinator-todo", owner: "coordinator", text: "Pull main", updatedAt: now - 3_600_000 },
    { fleetId: "f2", id: "legacy-1", text: "Old free text?" },
  ];

  const opBefore = collectNeedsYou({ openQs, now });
  if (opBefore.some((i) => String(i.text).includes("Future step"))) return "notBefore item leaked into NEEDS YOU before its timestamp";
  if (opBefore.some((i) => String(i.text).includes("Pull main"))) return "coordinator item leaked into NEEDS YOU";
  const staleItem = opBefore.find((i) => String(i.text).includes("Old call"));
  if (!staleItem || staleItem.stale !== true) return `expected op-stale marked stale=true: ${JSON.stringify(staleItem)}`;
  const legacyItem = opBefore.find((i) => String(i.text).includes("Old free text?"));
  if (!legacyItem || legacyItem.questionKind !== "info") return `legacy item missing kind=info: ${JSON.stringify(legacyItem)}`;

  const opAfter = collectNeedsYou({ openQs, now: now + 120_000 });
  if (!opAfter.some((i) => String(i.text).includes("Future step"))) return "notBefore item stayed hidden after its timestamp passed";

  const coordItems = collectCoordinator({ openQs, now });
  if (coordItems.length !== 1 || !String(coordItems[0]?.text).includes("Pull main")) {
    return `COORDINATOR collector mismatch: ${JSON.stringify(coordItems)}`;
  }
  return null;
});

// 7. Archive refuses while open operator items exist, unless --move-questions <fleet> or --drop-questions
check("archive: refuses with open operator items; --move-questions and --drop-questions work and print summary", () => {
  const sb = makeSandbox();
  try {
    sb.writeFleet("src-fleet", {
      fleetId: "src-fleet",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        { id: "op-1", topic: "op-1", kind: "decision", owner: "operator", text: "Need operator go", answered: false },
        { id: "op-future", topic: "op-future", kind: "operator-step", owner: "operator", text: "Future reminder", notBefore: Date.now() + 86_400_000, answered: false },
      ],
    });
    sb.writeFleet("dest-fleet", {
      fleetId: "dest-fleet",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [],
    });

    // Must refuse without flags
    const refused = sb.runState(["archive", "--fleet", "src-fleet"], { shim: true });
    if (refused.status === 0) return `archive succeeded despite open operator items: ${refused.stdout}`;
    if (!fs.existsSync(path.join(sb.fleetsDir, "src-fleet.json"))) return "refused archive deleted src-fleet.json!";

    // Move questions to dest-fleet
    const moved = sb.runState(["archive", "--fleet", "src-fleet", "--move-questions", "dest-fleet"]);
    if (moved.status !== 0) return `archive --move-questions failed (${moved.status}): ${moved.stderr}`;
    if (!moved.stdout.includes("op-1") || !moved.stdout.includes("dest-fleet")) {
      return `archive --move-questions did not print what was moved: ${moved.stdout}`;
    }
    if (fs.existsSync(path.join(sb.fleetsDir, "src-fleet.json"))) return "src-fleet.json still present after archive";
    const destQs = (sb.readFleet("dest-fleet").questions as Array<Record<string, unknown>>) ?? [];
    if (destQs.length !== 2) return `expected 2 questions moved to dest-fleet, got ${destQs.length}`;

    // Drop questions on another fleet
    sb.writeFleet("drop-fleet", {
      fleetId: "drop-fleet",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [{ id: "drop-me", topic: "drop-me", kind: "info", owner: "operator", text: "Drop this", answered: false }],
    });
    const dropped = sb.runState(["archive", "--fleet", "drop-fleet", "--drop-questions"]);
    if (dropped.status !== 0) return `archive --drop-questions failed (${dropped.status}): ${dropped.stderr}`;
    if (!dropped.stdout.includes("drop-me") || !/drop/i.test(dropped.stdout)) {
      return `archive --drop-questions did not print dropped items: ${dropped.stdout}`;
    }
    if (fs.existsSync(path.join(sb.fleetsDir, "drop-fleet.json"))) return "drop-fleet.json still present after archive";

    // Fleet with ONLY coordinator todos (no operator items) archives cleanly
    sb.writeFleet("coord-only", {
      fleetId: "coord-only",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [{ id: "c1", topic: "c1", kind: "coordinator-todo", owner: "coordinator", text: "Cleanup", answered: false }],
    });
    const okCoord = sb.runState(["archive", "--fleet", "coord-only"]);
    if (okCoord.status !== 0) return `archive refused fleet with only coordinator items: ${okCoord.stderr}`;

    // F-02 & F-07 regressions: colliding id/topic must NEVER overwrite destination open question,
    // and nonexistent --move-questions target must be refused.
    sb.writeFleet("col-src", {
      fleetId: "col-src",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        { id: "cutover", topic: "cutover", kind: "decision", owner: "operator", text: "Source cutover call", doneWhen: [{ type: "workflow-passed" }], answered: false },
      ],
    });
    sb.writeFleet("col-dest", {
      fleetId: "col-dest",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [
        { id: "cutover", topic: "cutover", kind: "decision", owner: "operator", text: "Dest cutover call MUST SURVIVE", answered: false },
      ],
    });
    const badDest = sb.runState(["archive", "--fleet", "col-src", "--move-questions", "does-not-exist"]);
    if (badDest.status === 0) return `archive --move-questions silently created ghost fleet: ${badDest.stdout}`;

    const movedCol = sb.runState(["archive", "--fleet", "col-src", "--move-questions", "col-dest"]);
    if (movedCol.status !== 0) return `archive --move-questions on collision failed: ${movedCol.stderr}`;
    const colDestQs = (sb.readFleet("col-dest").questions as Array<Record<string, unknown>>) ?? [];
    if (colDestQs.length !== 2) return `collision overwrote destination question: ${JSON.stringify(colDestQs)}`;
    if (!colDestQs.some((q) => q.text === "Dest cutover call MUST SURVIVE")) return "destination question lost on collision";
    const movedCopy = colDestQs.find((q) => q.text === "Source cutover call");
    if (!movedCopy || movedCopy.id === "cutover" || movedCopy.topic === "cutover" || !Array.isArray(movedCopy.doneWhen) || movedCopy.doneWhen.length !== 1) {
      return `moved colliding question was not disambiguated or lost raw doneWhen: ${JSON.stringify(movedCopy)}`;
    }
    return null;
  } finally {
    sb.cleanup();
  }
});

// 9. Hardening checks (F-03 timestamp parsing, F-04 wall-clock deadline vs logical now, F-06 option injection)
check("hardening F-03/F-04/F-06: strict timestamps, logical now vs wall deadline, leading-hyphen guard", () => {
  if (!questionsMod) return "fleet/questions.ts failed to import";
  const { parseTimestampMs, createEvalContext, evaluateCondition, parseAllowlistedCommand, isValidDoneWhenCondition } = questionsMod;
  if (parseTimestampMs("PR 123") !== null) return `parseTimestampMs("PR 123") should be null`;
  if (parseTimestampMs("1797740700") !== 1797740700 * 1000) return `10-digit epoch seconds not scaled to ms`;
  if (parseTimestampMs("1797740700000") !== 1797740700000) return `13-digit epoch ms failed`;

  // F-04: historical logical `now` must still have live wall-clock budget for command-ok
  const histCtx = createEvalContext(5_000, Date.parse("2020-01-01T00:00:00Z"));
  const cmdRes = evaluateCondition({ type: "command-ok", cmd: "node --version" }, histCtx);
  if (cmdRes.status !== "met") return `historical logical now broke wall-clock budget: ${JSON.stringify(cmdRes)}`;

  // F-06: leading hyphen rejected across allowlist and GitHub identifiers
  if (parseAllowlistedCommand("which --version") !== null) return "which --version was not rejected";
  if (parseAllowlistedCommand("git rev-parse --verify --all") !== null) return "git ref with leading - was not rejected";
  if (isValidDoneWhenCondition({ type: "release-published", repo: "acme/demo", tag: "--help" })) return "tag with leading - was not rejected";
  if (isValidDoneWhenCondition({ type: "pr-merged", repo: "-acme/demo", number: 1 })) return "repo with leading - was not rejected";
  return null;
});

// 8. Rate-limiting on reconcile-questions (--min-interval-sec)
check("rate-limit: --min-interval-sec skips rapid repeat calls and --force overrides", () => {
  const sb = makeSandbox();
  try {
    sb.writeFleet("alpha", {
      fleetId: "alpha",
      kind: "code",
      lanes: [],
      gates: {},
      crons: [],
      answeredCount: 0,
      questions: [{ id: "a1", text: "After past", doneWhen: [{ type: "after", at: "2020-01-01T00:00:00Z" }], answered: false }],
    });
    const first = sb.runState(["reconcile-questions", "--all", "--min-interval-sec", "60"]);
    if (first.status !== 0) return `first rate-limited call failed: ${first.stderr}`;
    const second = sb.runState(["reconcile-questions", "--all", "--min-interval-sec", "60"]);
    if (second.status !== 0) return `second rate-limited call failed: ${second.stderr}`;
    const parsed = JSON.parse(second.stdout) as { skipped?: boolean };
    if (!parsed.skipped) return `expected second call within 60s to be skipped: ${second.stdout}`;
    const forced = sb.runState(["reconcile-questions", "--all", "--min-interval-sec", "60", "--force"]);
    if (forced.status !== 0) return `forced call failed: ${forced.stderr}`;
    const parsedForced = JSON.parse(forced.stdout) as { skipped?: boolean };
    if (parsedForced.skipped) return `expected --force to bypass rate limit: ${forced.stdout}`;
    return null;
  } finally {
    sb.cleanup();
  }
});

for (const f of failures) console.error(`FAIL ${f}`);
const total = passed + failures.length;
console.log(`selftest: ${passed}/${total} passed`);
process.exit(failures.length === 0 ? 0 : 1);
