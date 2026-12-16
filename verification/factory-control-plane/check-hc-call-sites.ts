/**
 * What each `hc ls --json` call site does with a bad reply, checked on the real
 * code: end to end through the script with a fake `hc` (fake-hc.ts), or (for
 * spec-review's findLiveReviewers) with a stub hc runner. check-parsers.ts runs these.
 *
 * Each call site reads only some terminal fields. A reply can be bad in three ways:
 *   - wholly unusable (empty, not JSON, wrong top-level shape): each site keeps
 *     its whole-payload rule (governor CRITICAL, guard refuses, reconcile skips,
 *     TUI "hc unavailable", spec-review finds no reviewers);
 *   - one entry breaks a field the site READS (hc-ls.invalid.one-bad-entry.json:
 *     a numeric `address`): each site takes its own fail-safe direction;
 *   - an entry changes a field the site never reads
 *     (hc-ls.invalid.unread-field-drift.json): the result must equal the old one.
 * "hc not runnable" (no hc, or hc exits non-zero) keeps the old behavior everywhere.
 */
import { isRecord } from "../../fleet/hc-contract.ts";
import { findLiveReviewers, resolveReviewTarget } from "../../fleet/spec-review.ts";
import fs from "node:fs";
import path from "node:path";
import { FACTORY, runWithFakeHc, type FakeHcOptions, type FakeHcRun } from "./fake-hc.ts";
import { fixture } from "./hc-fixtures.ts";

export type CheckFn = (name: string, fn: () => string | null) => void;

const UNUSABLE_LS: [string, string][] = [
  ["not JSON", "not json at all"],
  ["empty output", ""],
  ["top-level array", fixture("hc-ls.invalid.top-level-array.json").text],
  ["terminals not an array", fixture("hc-ls.invalid.terminals-not-array.json").text],
];
const ONE_BAD_ENTRY = fixture("hc-ls.invalid.one-bad-entry.json").text;
const UNREAD_DRIFT = fixture("hc-ls.invalid.unread-field-drift.json").text;
const VALID_EMPTY = fixture("hc-ls.valid.empty.json").text;
const VALID_STRING = fixture("hc-ls.valid.status-string.json").text;

function jsonReport(run: FakeHcRun): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(run.stdout);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function checkGovernor(check: CheckFn): void {
  const gov = (opts: FakeHcOptions, mode = "--check") => runWithFakeHc("fleet/governor.ts", [mode, "--cwd", "{work}"], opts);

  check("GovernorFailsClosedOnUnusableHcPayload", () => {
    // Whole payload unusable -> CRITICAL, exit 1, the usual critical action.
    for (const [label, ls] of UNUSABLE_LS) {
      const run = gov({ ls });
      const rep = jsonReport(run);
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
    // An entry with a bad field the governor reads counts as one live agent (fail closed), as the old code
    // counted it: the fixture has 3 live workers, one with a numeric address.
    const mixed = jsonReport(gov({ ls: ONE_BAD_ENTRY }));
    if (mixed?.liveAgents !== 3 || mixed?.hcCritical !== false) {
      return `governor did not count the unreadable entry as a live agent: ${JSON.stringify(mixed)}`;
    }
    // Counted even when it may not be a live worker (here `finished`): fail closed. The old code counted 0 here.
    const finished = jsonReport(gov({ ls: JSON.stringify({ terminals: [{ address: 17, name: "demo-lane-9", state: "finished", template: "developer" }] }) }));
    if (finished?.liveAgents !== 1) return `governor did not count an unreadable finished entry as a live agent: ${JSON.stringify(finished)}`;
    // At the lane cap, both give CRITICAL and exit 1, as before: the bad entry, and drift in fields the governor
    // never reads (`where` as an object, `cwd` as a number, a status object with an array msg, a numeric label).
    // The drift fixture has 3 live workers plus an orchestrator and a finished lane, which are not counted.
    for (const [label, ls] of [["one bad entry", ONE_BAD_ENTRY], ["unread-field drift", UNREAD_DRIFT]] as [string, string][]) {
      const run = gov({ ls, env: { FLEET_MAX_LANES: "3" } });
      const rep = jsonReport(run);
      if (run.status !== 1 || rep?.liveAgents !== 3 || rep?.lanesCritical !== true || rep?.status !== "CRITICAL_PRESSURE") {
        return `governor with ${label} at FLEET_MAX_LANES=3: exit ${run.status}, ${JSON.stringify(rep)}`;
      }
    }
    const valid = jsonReport(gov({ ls: VALID_STRING }));
    if (valid?.liveAgents !== 1 || valid?.hcCritical !== false || valid?.hcError !== null) {
      return `governor miscounted a valid hc ls: ${JSON.stringify(valid)}`;
    }
    // hc not runnable: unchanged (0 live agents, not critical because of hc).
    for (const [label, opts] of [
      ["no hc on PATH", { ls: null, hcOnPath: false }],
      ["hc exits 1", { ls: VALID_STRING, exitCode: 1 }],
    ] as [string, FakeHcOptions][]) {
      const rep = jsonReport(gov(opts));
      if (rep?.liveAgents !== 0 || rep?.hcCritical !== false) return `governor with ${label}: ${JSON.stringify(rep)}`;
    }
    return null;
  });

  check("GovernorEnforceNeverPausesForHc", () => {
    // RAM or disk pressure on this host is a real reason to pause. So the governor runs from a temp copy whose
    // governor.json limits no host can reach, and every no-pause case is judged on any host.
    const config: unknown = JSON.parse(fs.readFileSync(path.join(FACTORY, "fleet/governor.json"), "utf8"));
    if (!isRecord(config) || !isRecord(config.limits)) return "fleet/governor.json has no limits object";
    const noHostLimits = JSON.stringify({ ...config, limits: { ...config.limits, ramMaxUsedPct: 101, diskMinFreeGB: 0 } });
    const enforce = (ls: string, env: Record<string, string> = {}) => {
      const run = gov({ ls, docker: true, env, isolate: true, factoryFiles: { "fleet/governor.json": noHostLimits } }, "--enforce");
      return { run, rep: jsonReport(run), paused: run.dockerCalls.some((c) => c.startsWith("pause")) };
    };
    const hostPressure = (rep: Record<string, unknown> | null) => rep?.ramCritical !== false || rep?.diskCritical !== false;
    // An unusable hc ls blocks new lanes, but never freezes a running one: no `docker pause`.
    for (const [label, ls] of UNUSABLE_LS) {
      const { run, rep, paused } = enforce(ls);
      if (hostPressure(rep)) return `--enforce with ${label} hc ls output: host RAM or disk limits still apply: ${JSON.stringify(rep)}`;
      if (run.status !== 1 || rep?.hcCritical !== true || rep?.action !== "block_new_lanes" || paused) {
        return `--enforce with ${label} hc ls output: exit ${run.status}, action ${String(rep?.action)}, docker calls ${JSON.stringify(run.dockerCalls)}`;
      }
    }
    // Unreadable entries count toward admission (at the cap: CRITICAL, exit 1, block_new_lanes), never toward a pause.
    // The first four are entries the old code did not count at all; the last is a live worker it counted (and paused on).
    const worker = (n: number) => ({ address: `term-w${n}`, name: `demo-lane-${n}`, agent: "claude", state: "live", status: "working", parent: "term-o1", template: "developer" });
    const reply = (...terminals: unknown[]) => JSON.stringify({ terminals });
    const finishedBad = reply(worker(1), worker(2), { address: 17, name: "demo-lane-9", agent: "claude", state: "finished", status: "done", template: "developer" });
    const badAtCap: [string, string, string, Record<string, string>][] = [
      ["a finished entry with a numeric address", "3", finishedBad, {}],
      ["an orchestrator with a numeric name", "2", reply(worker(1), { address: "term-o1", name: 5, agent: "claude", state: "live", template: "orchestrator", labels: { role: "orchestrator" } }), {}],
      ["the caller's own entry with a numeric template", "1", reply({ address: "term-a1", name: "demo-self", agent: "claude", state: "live", template: 7 }), { HC_TERMINAL_ID: "term-a1" }],
      ["falsy entries (0, false, \"\")", "2", reply(0, false, "", null, worker(1)), {}],
      ["a live worker with a numeric address", "3", ONE_BAD_ENTRY, {}],
    ];
    for (const [label, cap, ls, env] of badAtCap) {
      const { run, rep, paused } = enforce(ls, { FLEET_MAX_LANES: cap, ...env });
      if (hostPressure(rep)) return `--enforce with ${label}: host RAM or disk limits still apply: ${JSON.stringify(rep)}`;
      if (run.status !== 1 || rep?.lanesCritical !== true || rep?.status !== "CRITICAL_PRESSURE" || rep?.action !== "block_new_lanes" || paused) {
        return `--enforce with ${label} at FLEET_MAX_LANES=${cap}: exit ${run.status}, action ${String(rep?.action)}, docker calls ${JSON.stringify(run.dockerCalls)}`;
      }
    }
    // Controls: readable live workers at the cap still pause the newest fleet lane, as before, also next to a bad entry.
    // The last one differs from the old code: there `String(t.template)` threw on the bad entry, the whole count
    // fell to 0, and nothing paused. Now the two readable workers are counted and reach the cap, so it pauses.
    const crashedOld = { address: "term-w9", name: "demo-lane-9", agent: "claude", state: "live", template: { toString: 1 } };
    for (const [label, cap, ls] of [
      ["one readable live worker", "1", VALID_STRING],
      ["two readable live workers", "2", reply(worker(1), worker(2))],
      ["two readable live workers and a bad finished entry", "2", finishedBad],
      ["two readable live workers and a bad entry the old count crashed on", "2", reply(worker(1), worker(2), crashedOld)],
    ] as [string, string, string][]) {
      const { rep, run } = enforce(ls, { FLEET_MAX_LANES: cap });
      if (rep?.lanesCritical !== true || rep?.action !== "docker_pause:fleet-lane-demo" || !run.dockerCalls.includes("pause fleet-lane-demo")) {
        return `--enforce with ${label} at FLEET_MAX_LANES=${cap} did not pause: action ${String(rep?.action)}, docker calls ${JSON.stringify(run.dockerCalls)}`;
      }
    }
    return null;
  });
}

function checkDuplicateGuard(check: CheckFn): void {
  check("DuplicateGuardRefusesOnHcDecodeFailure", () => {
    const SPEC = { "spec.md": "# Demo spec\n" };
    const args = ["--milestone", "M9: Demo", "--spec", "spec.md", "--cwd", "{work}", "--skip-governor"];
    const nm = (opts: FakeHcOptions, dryRun = true) =>
      runWithFakeHc("fleet/next-milestone.ts", dryRun ? [...args, "--dry-run"] : args, { workFiles: SPEC, ...opts });
    const refused = (run: FakeHcRun) => run.status === 1 && /refusing to launch/.test(run.stderr) && !run.hcCalls.some((c) => c.startsWith("run"));
    const refusals: [string, FakeHcOptions][] = [
      ...UNUSABLE_LS.map(([label, ls]): [string, FakeHcOptions] => [label, { ls }]),
      ["one entry that cannot be decoded", { ls: ONE_BAD_ENTRY }],
      // The labeled query is clean, so only the unlabeled fallback query (`hc ls --json`) sees the bad entry.
      ["a clean labeled reply and one bad entry in the plain reply", { lsLabeled: VALID_EMPTY, ls: ONE_BAD_ENTRY }],
    ];
    for (const [label, opts] of refusals) {
      const run = nm(opts);
      if (!refused(run)) return `dry-run with ${label} did not refuse: exit ${run.status} stderr ${JSON.stringify(run.stderr.slice(0, 300))}`;
      // A real launch (not --dry-run) also refuses and never calls `hc run`.
      const launch = nm(opts, false);
      if (!refused(launch)) return `launch with ${label}: exit ${launch.status}, hc calls ${JSON.stringify(launch.hcCalls)}`;
    }
    const plainOnly = nm({ lsLabeled: VALID_EMPTY, ls: ONE_BAD_ENTRY });
    if (!plainOnly.hcCalls.includes("ls --json")) return `the unlabeled hc ls was never called: ${JSON.stringify(plainOnly.hcCalls)}`;
    // Unchanged: a live terminal for the milestone is a duplicate, also when only the unlabeled query finds it.
    for (const [label, opts] of [
      ["labeled hit", { ls: fixture("hc-ls.valid.live-milestone.json").text }],
      ["unlabeled hit", { lsLabeled: VALID_EMPTY, ls: fixture("hc-ls.valid.live-milestone.json").text }],
    ] as [string, FakeHcOptions][]) {
      const dup = nm(opts);
      if (dup.status !== 1 || !/already has a live hc terminal: term-m1/.test(dup.stderr)) return `duplicate (${label}) not detected: ${dup.stderr.slice(0, 300)}`;
    }
    // Unchanged: an empty fleet, drift in fields the guard never reads, and "hc not runnable" proceed.
    for (const [label, opts] of [
      ["empty hc ls", { ls: VALID_EMPTY }],
      ["unread-field drift (no milestone match)", { lsLabeled: VALID_EMPTY, ls: UNREAD_DRIFT }],
      ["no hc on PATH", { ls: null, hcOnPath: false }],
      ["hc exits 1", { ls: VALID_EMPTY, exitCode: 1 }],
    ] as [string, FakeHcOptions][]) {
      const run = nm(opts);
      if (run.status !== 0 || !/"dryRun": true/.test(run.stdout)) return `dry-run with ${label} should proceed: exit ${run.status} ${run.stderr.slice(0, 300)}`;
    }
    return null;
  });
}

function checkReconcile(check: CheckFn): void {
  check("ReconcileSkipsOnUndecodableHcLs", () => {
    const FLEET = ".fleet/fleets/demo.json";
    // lane-a matches no terminal; lane-b runs in term-w1 (live in the drift and one-bad-entry fixtures).
    const seed = JSON.stringify({
      fleetId: "demo",
      kind: "local",
      lanes: [
        { id: "lane-a", title: "Demo lane A", status: "running", updatedAt: 1 },
        { id: "lane-b", title: "Demo lane B", status: "running", terminal: "term-w1", updatedAt: 1 },
      ],
    });
    const reconcile = (opts: FakeHcOptions) => {
      const run = runWithFakeHc("fleet/state.ts", ["--fleet", "demo", "reconcile"], { homeFiles: { [FLEET]: seed }, readBack: [FLEET], ...opts });
      const lanes: Record<string, unknown> = {};
      try {
        const after: unknown = JSON.parse(run.homeAfter[FLEET] ?? "null");
        if (isRecord(after) && Array.isArray(after.lanes)) for (const l of after.lanes) if (isRecord(l)) lanes[String(l.id)] = l.status;
      } catch {
        // lanes stays empty: reported below
      }
      return { run, out: jsonReport(run), lanes };
    };
    // Unusable reply, or one entry with a bad field reconcile reads: nothing is reconciled, and hcError says why.
    for (const [label, ls] of [...UNUSABLE_LS, ["one bad entry", ONE_BAD_ENTRY]] as [string, string][]) {
      const { run, out, lanes } = reconcile({ ls });
      if (
        run.status !== 0 ||
        JSON.stringify(out?.reconciled) !== "[]" ||
        !/hc ls --json contract violation/.test(String(out?.hcError)) ||
        lanes["lane-a"] !== "running" ||
        lanes["lane-b"] !== "running"
      ) {
        return `reconcile with ${label}: exit ${run.status}, out ${JSON.stringify(out)}, lanes ${JSON.stringify(lanes)}`;
      }
    }
    // Positive controls: a readable reply reconciles (an empty one marks both lanes stale), and drift in fields
    // reconcile never reads gives the old result (lane-a stale, lane-b still running in term-w1).
    for (const [label, ls, want] of [
      ["empty hc ls", VALID_EMPTY, { reconciled: ["lane-a", "lane-b"], a: "stale", b: "stale" }],
      ["unread-field drift", UNREAD_DRIFT, { reconciled: ["lane-a"], a: "stale", b: "running" }],
    ] as const) {
      const { out, lanes } = reconcile({ ls });
      if (JSON.stringify(out?.reconciled) !== JSON.stringify(want.reconciled) || out?.hcError !== null || lanes["lane-a"] !== want.a || lanes["lane-b"] !== want.b) {
        return `reconcile with ${label}: out ${JSON.stringify(out)}, lanes ${JSON.stringify(lanes)}`;
      }
    }
    // hc not runnable: unchanged (nothing reconciled, no hcError).
    const none = reconcile({ ls: null, hcOnPath: false });
    if (JSON.stringify(none.out?.reconciled) !== "[]" || none.out?.hcError !== null || none.lanes["lane-a"] !== "running") {
      return `reconcile with no hc on PATH: ${JSON.stringify(none.out)} ${JSON.stringify(none.lanes)}`;
    }
    return null;
  });
}

function checkSpecReview(check: CheckFn): void {
  check("SpecReviewKeepsReadableReviewers", () => {
    const target = resolveReviewTarget({ pr: "https://github.com/demo/demo/pull/7" });
    const parse = (text: string): unknown => JSON.parse(text);
    const EMPTY = parse(VALID_EMPTY);
    const WITH_BAD = parse(fixture("hc-ls.invalid.reviewer-bad-entry.json").text);
    const find = (labeled: unknown, plain: unknown) => {
      const calls: string[] = [];
      const found = findLiveReviewers(target, (args) => {
        calls.push(args.join(" "));
        return args.includes("--label") ? labeled : plain;
      });
      return { calls, found: found.map((t) => t.address ?? t.name).join(",") };
    };
    const first = find(EMPTY, EMPTY);
    if (JSON.stringify(first.calls) !== JSON.stringify(["ls --json --label role=spec-reviewer --label pr=7", "ls --json"])) {
      return `findLiveReviewers called hc with ${JSON.stringify(first.calls)}`;
    }
    // One entry with a bad field it reads (a numeric address) is skipped; the readable reviewer is kept,
    // from either query. Unread-field drift keeps the reviewer.
    for (const [label, labeled, plain, want] of [
      ["bad entry in the labeled reply", WITH_BAD, EMPTY, "term-r2"],
      ["bad entry in the plain reply", EMPTY, WITH_BAD, "term-r2"],
      ["bad entry in both replies", WITH_BAD, WITH_BAD, "term-r2"],
      ["unread-field drift in the plain reply", EMPTY, parse(UNREAD_DRIFT), "term-w3"],
      // Unusable replies (hcSafe gives {} for no output, { raw } for text, { _error } for a failed hc) find none.
      ["terminals not an array", parse(fixture("hc-ls.invalid.terminals-not-array.json").text), EMPTY, ""],
      ["no output, text, failed hc", {}, { raw: "not json" }, ""],
      ["failed hc", { _error: "hc failed", _exitCode: 1 }, { _error: "hc failed", _exitCode: 1 }, ""],
    ] as [string, unknown, unknown, string][]) {
      const got = find(labeled, plain).found;
      if (got !== want) return `findLiveReviewers with ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`;
    }
    return null;
  });
}

function checkFleetViewTui(check: CheckFn): void {
  check("FleetViewTuiSkipsUnreadableHcEntries", () => {
    // One local fleet, so the TUI never calls `gh`.
    const homeFiles = { ".fleet/fleets/demo.json": JSON.stringify({ fleetId: "demo", kind: "local", lanes: [] }) };
    const frame = (ls: string) => {
      const run = runWithFakeHc("herdr-plugin/bin/fleet-view-tui.ts", ["--once"], { ls, homeFiles });
      // Strip ANSI colors before matching.
      return { run, text: run.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") };
    };
    const unreadable = (text: string) => /(\d+) unreadable hc ls entr(?:y|ies) skipped/.exec(text)?.[1] ?? null;
    // One bad entry: the other two agents stay, the blocked one still needs you, and one line counts the skip.
    const bad = frame(ONE_BAD_ENTRY);
    if (bad.run.status !== 0 || !bad.text.includes("[hc:term-w2]") || !/2 live · 0 shells/.test(bad.text) || unreadable(bad.text) !== "1" || bad.text.includes("hc unavailable")) {
      return `TUI with one bad hc ls entry: exit ${bad.run.status}\n${bad.text.slice(0, 1200)}`;
    }
    // A `machines` field that is not an array is counted too (the old code used [] silently); terminals still show.
    const machines = frame(JSON.stringify({ machines: "local", terminals: [{ address: "term-b2", name: "demo-lane-1", state: "live", status: "blocked" }] }));
    if (!machines.text.includes("[hc:term-b2]") || unreadable(machines.text) !== "1" || machines.text.includes("hc unavailable")) {
      return `TUI with a non-array machines field:\n${machines.text.slice(0, 1200)}`;
    }
    // Wholly unusable reply: "hc unavailable", as before.
    const unusable = frame(fixture("hc-ls.invalid.terminals-not-array.json").text);
    if (!unusable.text.includes("hc unavailable") || unusable.text.includes("[hc:")) return `TUI with an unusable hc ls:\n${unusable.text.slice(0, 1200)}`;
    // Valid reply, and drift in fields the TUI never reads (parent, labels, turn): no skip line.
    const drift = JSON.stringify({
      terminals: [{ address: "term-b2", name: "demo-lane-1", agent: "claude", state: "live", status: "blocked", parent: 7, turn: "3", labels: { lane: 1 } }],
    });
    for (const [label, ls] of [["valid", VALID_STRING], ["unread-field drift", drift]] as [string, string][]) {
      const ok = frame(ls);
      if (!ok.text.includes("[hc:term-b2]") || unreadable(ok.text) !== null || ok.text.includes("hc unavailable")) {
        return `TUI with a ${label} hc ls:\n${ok.text.slice(0, 1200)}`;
      }
    }
    return null;
  });
}

export function checkHcCallSites(check: CheckFn): void {
  checkGovernor(check);
  checkDuplicateGuard(check);
  checkReconcile(check);
  checkSpecReview(check);
  checkFleetViewTui(check);
}
