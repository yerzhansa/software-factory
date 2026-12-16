/**
 * What each `hc ls --json` call site does with a bad reply, checked on the real
 * code: end to end through the script with a fake `hc` (fake-hc.ts), or (for
 * spec-review's findLiveReviewers) with a stub hc runner. check-parsers.ts runs these.
 *
 * Each call site reads only some terminal fields. A reply can be bad in three ways:
 *   - wholly unusable (empty, not JSON, JSON null, wrong top-level shape): each site keeps
 *     its whole-payload rule (governor CRITICAL, guard refuses, reconcile skips,
 *     TUI "hc unavailable", spec-review finds no reviewers);
 *   - one entry breaks a field the site READS (hc-ls.invalid.one-bad-entry.json:
 *     a numeric `address`), or is not an object and not null (`0`, `"term-a1"`, `5`):
 *     the site counts it, refuses, or skips it, and the entry takes no part in
 *     anything else the site does (PR §5 #21: not listed, not in NEEDS YOU even when
 *     blocked, not matched as a duplicate, not cleaned up, not resumed);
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
  ["JSON null", "null"],
  ["top-level array", fixture("hc-ls.invalid.top-level-array.json").text],
  ["terminals not an array", fixture("hc-ls.invalid.terminals-not-array.json").text],
];
const ONE_BAD_ENTRY = fixture("hc-ls.invalid.one-bad-entry.json").text;
const UNREAD_DRIFT = fixture("hc-ls.invalid.unread-field-drift.json").text;
const VALID_EMPTY = fixture("hc-ls.valid.empty.json").text;
const VALID_STRING = fixture("hc-ls.valid.status-string.json").text;
/** An `hc ls` reply with one entry that is exactly null. */
const NULL_ENTRY = '{"terminals":[null]}';
/** An `hc ls` reply whose terminals are `entries` (PR §5 #20: an entry that is not an object and not null is bad). */
const lsOf = (...entries: unknown[]) => JSON.stringify({ terminals: entries });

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
    // Why a case cannot be judged: no JSON report at all, or host RAM or disk pressure in the report. null: it can.
    const unjudged = (run: FakeHcRun, rep: Record<string, unknown> | null): string | null => {
      if (rep === null) return `the governor printed no JSON report (exit ${run.status}, stderr ${JSON.stringify(run.stderr.trim().slice(0, 300))})`;
      if (rep.ramCritical !== false || rep.diskCritical !== false) return `host RAM or disk limits still apply: ${JSON.stringify(rep)}`;
      return null;
    };
    // An unusable hc ls blocks new lanes, but never freezes a running one: no `docker pause`.
    for (const [label, ls] of UNUSABLE_LS) {
      const { run, rep, paused } = enforce(ls);
      const why = unjudged(run, rep);
      if (why) return `--enforce with ${label} hc ls output: ${why}`;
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
      // PR §5 #20: truthy non-objects too. The cap is tight, so the count reaches it only if every one is counted.
      ["a string entry", "2", reply("term-a1", worker(1)), {}],
      ["truthy non-object entries (5, true, [])", "4", reply(5, true, [], worker(1)), {}],
      ["a live worker with a numeric address", "3", ONE_BAD_ENTRY, {}],
    ];
    for (const [label, cap, ls, env] of badAtCap) {
      const { run, rep, paused } = enforce(ls, { FLEET_MAX_LANES: cap, ...env });
      const why = unjudged(run, rep);
      if (why) return `--enforce with ${label}: ${why}`;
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
    // The guard's own refusal, never the duplicate message ("already has a live hc terminal"), and no `hc run`.
    const refused = (run: FakeHcRun) =>
      run.status === 1 && /refusing to launch/.test(run.stderr) && !/already has a live hc terminal/.test(run.stderr) && !run.hcCalls.some((c) => c.startsWith("run"));
    const liveDuplicate = { name: "fleet-m9-demo-abcd", agent: "claude", state: "live", status: "working", template: "orchestrator", labels: { role: "fleet", milestone: "m9-demo" } };
    const refusals: [string, FakeHcOptions][] = [
      ...UNUSABLE_LS.map(([label, ls]): [string, FakeHcOptions] => [label, { ls }]),
      ["one entry that cannot be decoded", { ls: ONE_BAD_ENTRY }],
      // The labeled query is clean, so only the unlabeled fallback query (`hc ls --json`) sees the bad entry.
      ["a clean labeled reply and one bad entry in the plain reply", { lsLabeled: VALID_EMPTY, ls: ONE_BAD_ENTRY }],
      // PR §5 #4: an entry that is exactly null is unreadable too. The old code threw on it (`t.state` of null:
      // exit 2, no launch); now the guard refuses as for any bad entry (exit 1, no launch).
      ["a null entry in the labeled reply", { ls: NULL_ENTRY }],
      ["a clean labeled reply and a null entry in the plain reply", { lsLabeled: VALID_EMPTY, ls: NULL_ENTRY }],
      // PR §5 #20: an entry that is not an object and not null refuses too. The old code launched on a falsy one in the
      // labeled reply (`labeledTerms[0]` was falsy) and on any one in the plain reply (no field matched).
      ["a falsy entry (0) in the labeled reply", { lsLabeled: lsOf(0), ls: VALID_EMPTY }],
      // A truthy one in the labeled reply alone, with a clean plain reply: a guard that skipped it in the labeled
      // query would fall through to the plain query, find nothing, and launch. The old code refused here, as a
      // duplicate ("already has a live hc terminal: undefined").
      ["a truthy entry (\"term-a1\") in the labeled reply", { lsLabeled: lsOf("term-a1"), ls: VALID_EMPTY }],
      ["a clean labeled reply and a falsy entry (false) in the plain reply", { lsLabeled: VALID_EMPTY, ls: lsOf(false) }],
      ["a clean labeled reply and a string entry in the plain reply", { lsLabeled: VALID_EMPTY, ls: lsOf("term-a1") }],
      ["a clean labeled reply and a number entry in the plain reply", { lsLabeled: VALID_EMPTY, ls: lsOf(5) }],
      // PR §5 #21: a bad entry is never matched as the duplicate. Here the live milestone terminal's own entry has a
      // numeric address: the guard gives its read refusal. The old code matched it ("already has a live hc terminal: 9",
      // also exit 1, no launch).
      ["a live duplicate whose own entry has a numeric address", { ls: lsOf({ ...liveDuplicate, address: 9 }) }],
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
      ["labeled hit, the same entry as above with a readable address", { ls: lsOf({ ...liveDuplicate, address: "term-m1" }) }],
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
    // PR §5 #20: also an entry that is not an object and not null, next to term-w1 live. The old code skipped it
    // and marked lane-a stale.
    const w1 = { address: "term-w1", state: "live" };
    for (const [label, ls] of [
      ...UNUSABLE_LS,
      ["one bad entry", ONE_BAD_ENTRY],
      ["a falsy entry (0) next to a live lane", lsOf(0, w1)],
      ["a string entry next to a live lane", lsOf("term-a1", w1)],
    ] as [string, string][]) {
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
      // PR §5 #5: `hc ls` printing JSON null adds no reviewers. The old code threw on it (`labeled.terminals`
      // of null, outside hcSafe's try): spec-review crashed with exit 1 before any launch.
      ["JSON null from both queries", null, null, ""],
      ["JSON null from the labeled query", null, WITH_BAD, "term-r2"],
      // PR §5 #5: a numeric label value is a broken read field too, so this reviewer is skipped. The old code matched
      // it (`String(labels.pr) === "7"`, and the `spec-rev-7-r` name).
      ["a numeric pr label", { terminals: [{ address: "term-s0", name: "spec-rev-7-r1", state: "live", labels: { role: "spec-reviewer", pr: 7 } }] }, EMPTY, ""],
    ] as [string, unknown, unknown, string][]) {
      const got = find(labeled, plain).found;
      if (got !== want) return `findLiveReviewers with ${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`;
    }
    return checkStaleReviewerCleanup();
  });
}

/**
 * review() removes each live reviewer of the same spec from another round (`hc kill` + `hc rm` of its address,
 * or else its name). PR §5 #19: an entry with neither (missing, empty or null) is not cleaned up, because there
 * is nothing to address; the old code ran `hc kill undefined` / `hc rm undefined` (or `hc kill ""`, `hc kill null`).
 * PR §5 #5: an entry with a broken read field (here `state: 5`) is skipped, so it is neither cleaned up when it is
 * stale nor resumed when it is this round's reviewer; a new reviewer with the same `--name` is launched. The review
 * then runs as usual: one pass, the reviewer asks a question, exit 3.
 */
function checkStaleReviewerCleanup(): string | null {
  const labels = { role: "spec-reviewer", spec: "001-demo" };
  const pass = ["run --name spec-rev-001-demo-r1", "wait --json --timeout 180 term-r1", "get term-r1 --json"];
  for (const [label, entry, before] of [
    ["no address and no name", { state: "live", labels }, []],
    ["empty address and empty name", { address: "", name: "", state: "live", labels }, []],
    ["null address and null name", { address: null, name: null, state: "live", labels }, []],
    // The old code ran `hc kill term-s1` / `hc rm term-s1` here.
    ["a stale reviewer with a numeric state", { address: "term-s1", name: "spec-rev-001-demo-r0", state: 5, labels }, []],
    // This round's own name: the old code resumed term-s2 (`hc get term-s2`, `hc wait term-s2`) instead of `hc run`.
    ["this round's reviewer with a numeric state", { address: "term-s2", name: "spec-rev-001-demo-r1", state: 5, labels }, []],
    // Controls, as before: a stale reviewer is removed by its address, or by its name when it has no address.
    ["a stale reviewer with an address", { address: "term-s0", name: "spec-rev-001-demo-r0", state: "live", labels }, ["kill term-s0", "rm term-s0"]],
    ["a stale reviewer with only a name", { name: "spec-rev-001-demo-r0", state: "live", labels }, ["kill spec-rev-001-demo-r0", "rm spec-rev-001-demo-r0"]],
  ] as [string, Record<string, unknown>, string[]][]) {
    const run = runWithFakeHc("fleet/spec-review.ts", ["review", "--spec", "{work}/specs/001-demo", "--local", "--round", "1", "--fleet", "demo"], {
      ls: VALID_EMPTY,
      lsLabeled: JSON.stringify({ terminals: [entry] }),
      isolate: true,
      gitInit: true,
      workFiles: { "specs/001-demo/spec.md": "# Demo spec\n" },
      replies: { run: '{"address":"term-r1","first_message":{"sent":true}}', wait: '{"state":"live"}', get: '{"address":"term-r1","state":"live","status":"blocked"}', read: "demo screen" },
    });
    const calls = run.hcCalls.filter((c) => !c.startsWith("ls ")).map((c) => (c.startsWith("run ") ? `run --name ${/--name (\S+)/.exec(c)?.[1] ?? "?"}` : c));
    const want = [...before, ...pass];
    if (run.status !== 3 || JSON.stringify(calls) !== JSON.stringify(want) || !run.stderr.includes("the reviewer has a question in hc terminal term-r1")) {
      return `review with a live labeled reviewer of another round (${label}): exit ${run.status}, hc ${JSON.stringify(calls)}, want ${JSON.stringify(want)}, stderr ${JSON.stringify(run.stderr.trim().slice(0, 300))}`;
    }
  }
  return null;
}

/** One `--once` frame of the TUI for `ls`, with one local fleet (so it never calls `gh`); `fleet` adds lanes or questions. */
function tuiFrame(ls: string, fleet: Record<string, unknown> = {}): { run: FakeHcRun; text: string } {
  const homeFiles = { ".fleet/fleets/demo.json": JSON.stringify({ fleetId: "demo", kind: "local", lanes: [], ...fleet }) };
  const run = runWithFakeHc("herdr-plugin/bin/fleet-view-tui.ts", ["--once"], { ls, homeFiles });
  // Strip ANSI colors before matching.
  return { run, text: run.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") };
}

/** The count on the frame's "N unreadable hc ls entries skipped" line, or null when there is no such line. */
const unreadable = (text: string) => /(\d+) unreadable hc ls entr(?:y|ies) skipped/.exec(text)?.[1] ?? null;

/** The NEEDS YOU count, the HC AGENTS counts and the `hc terminals:` footer count of a frame. */
const tuiCounts = (text: string) => ({
  open: /NEEDS YOU\D*(\d+) open/.exec(text)?.[1] ?? null,
  agents: /(\d+ live · \d+ shells)/.exec(text)?.[1] ?? null,
  footer: /hc terminals: (\d+)/.exec(text)?.[1] ?? null,
});

const hcGets = (run: FakeHcRun) => run.hcCalls.filter((c) => c.startsWith("get "));

/**
 * PR §5 #6, #21: a blocked agent whose OWN `hc ls` entry has a broken read field (here `template: 5`) is skipped like
 * any bad entry. It is not in NEEDS YOU (with nothing else open, the panel says "Nothing needs you"), no `hc get` asks
 * for its detail, it is not listed or counted under HC AGENTS or in the `hc terminals:` footer, and it covers no lane;
 * only the unreadable line shows it. The old code listed it ("! [hc:term-b9] rev-9 (…)") after `hc get term-b9`.
 */
function checkTuiBlockedBadEntry(): string | null {
  const blockedBad = (status: unknown) => ({ address: "term-b9", name: "rev-9", agent: "claude", state: "live", status, where: "local", cwd: "/srv/demo", template: 5 });
  const worker = { address: "term-w3", name: "demo-lane-3", agent: "claude", state: "live", status: "working", template: "developer" };
  // Both `status` forms: a string, and an object with a message (next to a readable worker, which is still shown).
  for (const [label, ls, want] of [
    ['status "blocked"', lsOf(blockedBad("blocked")), { agents: "0 live · 0 shells", footer: "0", shown: [] }],
    ['status {state: "blocked", msg}, next to a readable worker', lsOf(blockedBad({ state: "blocked", msg: "Which file?" }), worker), { agents: "1 live · 0 shells", footer: "1", shown: ["term-w3"] }],
  ] as [string, string, { agents: string; footer: string; shown: string[] }][]) {
    const { run, text } = tuiFrame(ls);
    const got = tuiCounts(text);
    if (
      run.status !== 0 ||
      got.open !== "0" ||
      !text.includes("Nothing needs you") ||
      text.includes("[hc:term-b9]") ||
      text.includes("Which file?") ||
      unreadable(text) !== "1" ||
      got.agents !== want.agents ||
      got.footer !== want.footer ||
      want.shown.some((s) => !text.includes(s)) ||
      hcGets(run).length > 0
    ) {
      return `TUI with a blocked agent whose own entry has template 5 (${label}): exit ${run.status}, NEEDS YOU ${got.open} open, ${got.agents}, hc terminals ${got.footer}, hc ${JSON.stringify(run.hcCalls)}\n${text.slice(0, 1200)}`;
    }
  }
  // It covers nothing either. A blocked fleet lane in that terminal is listed as a lane item (the old code hid it behind
  // the hc item). With an open question that names the terminal, the question and the lane are both listed (the old code
  // listed only the question: the question covered the terminal, and the terminal covered the lane).
  const laneX = { id: "lane-x", title: "Demo lane X", status: "blocked", terminal: "term-b9", updatedAt: 1 };
  const q1 = { id: "q1", text: "term-b9 asks: which file?", answered: false };
  for (const [label, fleet, open, tags] of [
    ["a blocked lane in that terminal", { lanes: [laneX] }, "1", ["[demo:lane-x]"]],
    ["an open question that names it and a blocked lane in it", { lanes: [laneX], questions: [q1] }, "2", ["[demo:q1]", "[demo:lane-x]"]],
  ] as [string, Record<string, unknown>, string, string[]][]) {
    const { run, text } = tuiFrame(lsOf(blockedBad("blocked")), fleet);
    const got = tuiCounts(text);
    if (run.status !== 0 || got.open !== open || tags.some((t) => !text.includes(t)) || text.includes("[hc:term-b9]") || unreadable(text) !== "1" || hcGets(run).length > 0) {
      return `TUI with a bad blocked entry and ${label}: exit ${run.status}, NEEDS YOU ${got.open} open, hc ${JSON.stringify(run.hcCalls)}\n${text.slice(0, 1200)}`;
    }
  }
  // Control: the same agent with a readable entry is listed after `hc get` and covers its lane, as before.
  const { run, text } = tuiFrame(lsOf({ ...blockedBad("blocked"), template: "developer" }), { lanes: [laneX] });
  const got = tuiCounts(text);
  if (got.open !== "1" || !text.includes("[hc:term-b9]") || text.includes("[demo:lane-x]") || JSON.stringify(hcGets(run)) !== '["get term-b9 --json"]' || unreadable(text) !== null) {
    return `TUI with a readable blocked agent and a blocked lane in its terminal: exit ${run.status}, NEEDS YOU ${got.open} open, hc ${JSON.stringify(run.hcCalls)}\n${text.slice(0, 1200)}`;
  }
  return null;
}

function checkFleetViewTui(check: CheckFn): void {
  check("FleetViewTuiSkipsUnreadableHcEntries", () => {
    // One bad entry: the other two agents stay, the readable blocked one still needs you, and one line counts the skip.
    const bad = tuiFrame(ONE_BAD_ENTRY);
    if (bad.run.status !== 0 || !bad.text.includes("[hc:term-w2]") || !/2 live · 0 shells/.test(bad.text) || unreadable(bad.text) !== "1" || bad.text.includes("hc unavailable")) {
      return `TUI with one bad hc ls entry: exit ${bad.run.status}\n${bad.text.slice(0, 1200)}`;
    }
    // A `machines` field that is not an array is counted too (the old code used [] silently); terminals still show.
    const machines = tuiFrame(JSON.stringify({ machines: "local", terminals: [{ address: "term-b2", name: "demo-lane-1", state: "live", status: "blocked" }] }));
    if (!machines.text.includes("[hc:term-b2]") || unreadable(machines.text) !== "1" || machines.text.includes("hc unavailable")) {
      return `TUI with a non-array machines field:\n${machines.text.slice(0, 1200)}`;
    }
    // PR §5 #6: an entry that is exactly null is skipped and not counted; a null `machines` entry is counted. The old
    // code crashed on both while drawing the frame (`t.template` / `m.state` of null: exit 1, no frame).
    const blocked = { address: "term-b2", name: "demo-lane-1", state: "live", status: "blocked" };
    const nullEntry = tuiFrame(JSON.stringify({ terminals: [null, blocked] }));
    if (nullEntry.run.status !== 0 || !nullEntry.text.includes("[hc:term-b2]") || !/1 live · 0 shells/.test(nullEntry.text) || unreadable(nullEntry.text) !== null) {
      return `TUI with a null hc ls entry: exit ${nullEntry.run.status}\n${nullEntry.text.slice(0, 1200)}`;
    }
    const nullMachine = tuiFrame(JSON.stringify({ machines: [null], terminals: [blocked] }));
    if (nullMachine.run.status !== 0 || !nullMachine.text.includes("[hc:term-b2]") || unreadable(nullMachine.text) !== "1") {
      return `TUI with a null machines entry: exit ${nullMachine.run.status}\n${nullMachine.text.slice(0, 1200)}`;
    }
    // PR §5 #20: an entry that is not an object and not null is skipped and counted. The old code counted it as a shell
    // ("1 live · 1 shells", no skip line).
    for (const [label, odd] of [["a falsy entry (0)", 0], ["a string entry", "term-a1"]] as [string, unknown][]) {
      const nonObject = tuiFrame(lsOf(odd, blocked));
      if (nonObject.run.status !== 0 || !nonObject.text.includes("[hc:term-b2]") || !/1 live · 0 shells/.test(nonObject.text) || unreadable(nonObject.text) !== "1") {
        return `TUI with ${label} next to a blocked agent: exit ${nonObject.run.status}\n${nonObject.text.slice(0, 1200)}`;
      }
    }
    // PR §5 #6: a machines entry with a broken field is counted, not shown. The old code showed it ("remote: 5").
    const badMachine = tuiFrame(JSON.stringify({ machines: [{ name: 5, state: "connected" }], terminals: [blocked] }));
    if (badMachine.run.status !== 0 || !badMachine.text.includes("[hc:term-b2]") || unreadable(badMachine.text) !== "1" || badMachine.text.includes("remote:")) {
      return `TUI with a machines entry whose name is a number: exit ${badMachine.run.status}\n${badMachine.text.slice(0, 1200)}`;
    }
    // PR §5 #6: a machines entry that is not an object (here 5) is counted too. The old code ignored it silently.
    const oddMachine = tuiFrame(JSON.stringify({ machines: [5], terminals: [blocked] }));
    if (oddMachine.run.status !== 0 || !oddMachine.text.includes("[hc:term-b2]") || unreadable(oddMachine.text) !== "1" || oddMachine.text.includes("remote:")) {
      return `TUI with a machines entry that is a number: exit ${oddMachine.run.status}\n${oddMachine.text.slice(0, 1200)}`;
    }
    const blockedBadEntry = checkTuiBlockedBadEntry();
    if (blockedBadEntry) return blockedBadEntry;
    // Wholly unusable reply: "hc unavailable", as for no reply or text. PR §5 #6: for JSON whose `terminals` is not an
    // array, the old code showed an empty agent list ("0 live · 0 shells") with no warning. JSON null: as before.
    for (const [label, ls] of [
      ["terminals not an array", fixture("hc-ls.invalid.terminals-not-array.json").text],
      ["a top-level array", "[]"],
      ["an object without terminals", "{}"],
      ["a number", "5"],
      ["JSON null", "null"],
    ] as [string, string][]) {
      const unusable = tuiFrame(ls);
      if (!unusable.text.includes("hc unavailable") || unusable.text.includes("[hc:")) return `TUI with an unusable hc ls (${label}):\n${unusable.text.slice(0, 1200)}`;
    }
    // Valid reply, and drift in fields the TUI never reads (parent, labels, turn): no skip line.
    const drift = JSON.stringify({
      terminals: [{ address: "term-b2", name: "demo-lane-1", agent: "claude", state: "live", status: "blocked", parent: 7, turn: "3", labels: { lane: 1 } }],
    });
    for (const [label, ls] of [["valid", VALID_STRING], ["unread-field drift", drift]] as [string, string][]) {
      const ok = tuiFrame(ls);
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
