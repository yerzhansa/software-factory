/**
 * What each `hc run`, `hc get` and `hc wait` call site does with a reply, checked
 * end to end through the real script with a fake `hc` (fake-hc.ts).
 * check-parsers.ts runs these.
 *
 * Each site reads only some fields of the reply. A field it never reads can hold
 * anything (hc adds and retypes fields over time): the site must then decide
 * exactly as the untyped code did. The `*-unread-drift` fixtures change at least
 * two unread fields each.
 *
 * The accepted differences from the untyped code are pinned here too: a JSON
 * `null` reply (PR §5 #7 (b)) and `hc read` screen text that is JSON (PR §5 #18).
 * On a JSON `null` (from `hc run`, `hc get`, `hc wait` or `hc read`), the old code
 * crashed before its cleanup. On an `hc read` object with a non-string `raw`, it
 * cleaned up and then added that value to the message (or broke the message).
 *
 * Two checks are the code-level side of TLA+ properties:
 *   - NextMilestoneCleansUpUndeliveredLaunch: MilestoneHandoff::NoOrphanedKeepTerminal
 *     (`first_message.sent === false` -> kill and remove hc's address, exit 2, no lane);
 *   - SpecReviewCleansUpUndeliveredReviewer: SpecReviewLifecycle::NoLeakOnDeliveryOrRunError.
 */
import { isRecord } from "../../fleet/hc-contract.ts";
import { runWithFakeHc, type FakeHcOptions, type FakeHcRun } from "./fake-hc.ts";
import { fixture } from "./hc-fixtures.ts";

export type CheckFn = (name: string, fn: () => string | null) => void;

const EMPTY_LS = fixture("hc-ls.valid.empty.json").text;
const FLEET_FILE = ".fleet/fleets/demo.json";

type FleetAfter = { lanes: Record<string, { status: unknown; terminal: unknown }>; questions: string[] } | null;

/** The demo fleet file after a run: lanes by id, and open question texts. null when it was never written. */
function fleetAfter(run: FakeHcRun): FleetAfter {
  const text = run.homeAfter[FLEET_FILE];
  if (!text) return null;
  const parsed: unknown = JSON.parse(text);
  const lanes: Record<string, { status: unknown; terminal: unknown }> = {};
  const questions: string[] = [];
  if (isRecord(parsed)) {
    for (const l of Array.isArray(parsed.lanes) ? parsed.lanes : []) if (isRecord(l)) lanes[String(l.id)] = { status: l.status, terminal: l.terminal };
    for (const q of Array.isArray(parsed.questions) ? parsed.questions : []) if (isRecord(q)) questions.push(String(q.text));
  }
  return { lanes, questions };
}

/** hc calls other than `hc ls`, with long `hc run` args cut to the command name. */
function hcCalls(run: FakeHcRun): string[] {
  return run.hcCalls.filter((c) => !c.startsWith("ls ")).map((c) => (c.startsWith("run ") ? "run" : c));
}

function show(run: FakeHcRun): string {
  return `exit ${run.status}, hc ${JSON.stringify(hcCalls(run))}, desktop ${JSON.stringify(run.desktopCalls.map((c) => c.slice(0, 80)))}, fleet ${JSON.stringify(fleetAfter(run))}, stderr ${JSON.stringify(run.stderr.trim().slice(0, 300))}`;
}

const sameList = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);

// ---- next-milestone: the `hc run --keep` launch ----

/** `sent:false` with a `reason` whose `toString` is not a function: making it text throws. */
const UNPRINTABLE_REASON = '{"address":"term-x1","first_message":{"sent":false,"reason":{"toString":1}}}';

const NM_ARGS = ["--milestone", "M9: Demo", "--spec", "spec.md", "--cwd", "{work}", "--skip-governor", "--fleet", "demo"];

function launch(run: string, script = "fleet/next-milestone.ts"): FakeHcRun {
  return runWithFakeHc(script, NM_ARGS, { ls: EMPTY_LS, replies: { run }, isolate: true, workFiles: { "spec.md": "# Demo spec\n" }, readBack: [FLEET_FILE] });
}

function checkNextMilestone(check: CheckFn): void {
  check("NextMilestoneCleansUpUndeliveredLaunch", () => {
    // hc launched the --keep terminal but did not deliver the task: kill and remove hc's address, exit 2,
    // no lane, nothing docked. Unread drift (`name`, `where`, `turn`) and a non-string `reason` change nothing.
    // A `reason` that cannot become text (`toString` not callable) fails only the message, after the cleanup,
    // as before (null: the message is not checked).
    const cases: [string, string, string, string | null][] = [
      ["sent:false", fixture("hc-run.valid.not-delivered.json").text.replace("term-f6", "term-x1"), "fleet/next-milestone.ts", "agent not ready"],
      ["sent:false + unread drift", fixture("hc-run.invalid.not-delivered-unread-drift.json").text, "fleet/next-milestone.ts", "pane busy"],
      ["sent:false + other unread drift", '{"address":"term-x1","name":{"v":1},"turn":"3","first_message":{"sent":false,"reason":"pane busy"}}', "fleet/next-milestone.ts", "pane busy"],
      ["sent:false + reason as an object", fixture("hc-run.invalid.reason-object.json").text, "fleet/next-milestone.ts", "[object Object]"],
      ["sent:false + unread drift, through the .mjs shim", fixture("hc-run.invalid.not-delivered-unread-drift.json").text, "fleet/next-milestone.mjs", "pane busy"],
      ["sent:false + a reason that cannot become text", UNPRINTABLE_REASON, "fleet/next-milestone.ts", null],
    ];
    for (const [label, reply, script, reason] of cases) {
      const run = launch(reply, script);
      if (
        run.status !== 2 ||
        !sameList(hcCalls(run), ["run", "kill term-x1", "rm term-x1"]) ||
        (reason !== null && !run.stderr.includes(`failed to deliver prompt (${reason}); cleaned up terminal`)) ||
        run.desktopCalls.some((c) => c.startsWith("herdr-app")) ||
        fleetAfter(run) !== null
      ) {
        return `launch with ${label}: ${show(run)}`;
      }
    }
    return null;
  });

  check("NextMilestoneRunReadsOnlyItsFields", () => {
    // A delivered launch (or one whose delivery hc did not report as false) uses hc's address for the lane,
    // the dock and the output, also when fields it never reads drift.
    const cases: [string, string][] = [
      ["sent:true", fixture("hc-run.valid.delivered.json").text.replace("term-f6", "term-x1")],
      ["sent:true + unread drift", fixture("hc-run.invalid.delivered-unread-drift.json").text],
      ["sent:true + unread drift (the not-delivered fixture's fields)", '{"address":"term-x1","name":5,"where":{"machine":"local"},"first_message":{"sent":true}}'],
      ["sent as a string", '{"address":"term-x1","first_message":{"sent":"no"}}'],
      ["first_message as a string", '{"address":"term-x1","first_message":"sent"}'],
      // Only `sent === false` is a failed delivery: no `sent`, or another falsy `sent`, is delivered, as before.
      ["first_message without sent", '{"address":"term-x1","first_message":{}}'],
      ["sent:null", '{"address":"term-x1","first_message":{"sent":null,"reason":"pane busy"}}'],
      ["sent:0", '{"address":"term-x1","first_message":{"sent":0}}'],
    ];
    for (const [label, reply] of cases) {
      const run = launch(reply);
      const lane = fleetAfter(run)?.lanes["m9-demo"];
      if (
        run.status !== 0 ||
        !sameList(hcCalls(run), ["run"]) ||
        !/"address": "term-x1"/.test(run.stdout) ||
        lane?.status !== "running" ||
        lane?.terminal !== "term-x1" ||
        !run.desktopCalls.some((c) => c.startsWith("herdr-app") && c.includes('"terminal":"term-x1"'))
      ) {
        return `launch with ${label}: ${show(run)}`;
      }
    }
    // A reply that is not an object is delivered with no address, as a text reply always was: the lane, the
    // dock and the output use the --name (the agent name). PR §5 #7 (b): on JSON null the old code crashed
    // (exit 2, no cleanup, no lane), which left the --keep terminal running.
    for (const [label, reply] of [
      ["JSON null", "null"],
      ["a JSON array", "[]"],
    ] as [string, string][]) {
      const run = launch(reply);
      const agentName = /"agentName": "([^"]+)"/.exec(run.stdout)?.[1] ?? "";
      const lane = fleetAfter(run)?.lanes["m9-demo"];
      if (
        run.status !== 0 ||
        !/^fleet-m9-demo-[a-z0-9]+$/.test(agentName) ||
        !sameList(hcCalls(run), ["run"]) ||
        !run.hcCalls.some((c) => c.startsWith("run ") && c.includes(` --name ${agentName} `)) ||
        !run.stdout.includes(`"address": "${agentName}"`) ||
        lane?.status !== "running" ||
        lane?.terminal !== agentName ||
        !run.desktopCalls.some((c) => c.startsWith("herdr-app") && c.includes(`"terminal":"${agentName}"`))
      ) {
        return `launch with ${label}: ${show(run)}`;
      }
    }
    return null;
  });
}

// ---- spec-review: the reviewer launch and its wait loop ----

const SPEC_FILES = { "specs/001-demo/spec.md": "# Demo spec\n" };
const SR_ARGS = ["review", "--spec", "{work}/specs/001-demo", "--local", "--round", "1", "--fleet", "demo"];
const LANE = "spec-local-001-demo";
const DELIVERED = '{"address":"term-r1","first_message":{"sent":true}}';
const DELIVERED_X1 = '{"address":"term-x1","first_message":{"sent":true}}';
/** The reviewer's --name (spec-review's hc name for spec 001-demo, round 1). */
const REVIEWER = "spec-rev-001-demo-r1";
const PASS_REPORT = "**Verdict:** `PASS`\n| ID | Sev | Conf | Loc | Issue | Fix |\n|---|---|---|---|---|---|\n";

function review(opts: Partial<FakeHcOptions>): FakeHcRun {
  return runWithFakeHc("fleet/spec-review.ts", SR_ARGS, {
    ls: EMPTY_LS,
    isolate: true,
    gitInit: true,
    workFiles: SPEC_FILES,
    readBack: [FLEET_FILE],
    ...opts,
  });
}

function checkSpecReviewLaunch(check: CheckFn): void {
  check("SpecReviewCleansUpUndeliveredReviewer", () => {
    // Not delivered: read the screen, kill and remove hc's address, never wait, lane failed, exit 2.
    // The later wait/get answers say "idle": a run that misses the failure would clean up the --name instead.
    const later = { read: "demo screen", wait: '{"state":"live","status":"idle"}', get: '{"address":"term-x1","state":"live","status":"idle"}' };
    // A `reason` that cannot become text fails only the message, after the cleanup (null: not checked).
    const cases: [string, string, string | null][] = [
      ["sent:false", '{"address":"term-x1","first_message":{"sent":false,"reason":"pane busy"}}', "pane busy"],
      ["sent:false + unread drift", fixture("hc-run.invalid.not-delivered-unread-drift.json").text, "pane busy"],
      ["sent:false + reason as an object", fixture("hc-run.invalid.reason-object.json").text, "[object Object]"],
      ["sent:false + a reason that cannot become text", UNPRINTABLE_REASON, null],
    ];
    for (const [label, run, reason] of cases) {
      const r = review({ replies: { run, ...later } });
      if (
        r.status !== 2 ||
        !sameList(hcCalls(r), ["run", "read --lines 40 term-x1", "kill term-x1", "rm term-x1"]) ||
        (reason !== null && !r.stderr.includes(`hc did not deliver review prompt to term-x1 (${reason})`)) ||
        fleetAfter(r)?.lanes[LANE]?.status !== "failed"
      ) {
        return `review with ${label}: ${show(r)}`;
      }
    }
    // Delivered with unread drift: the loop waits on, reads and cleans up hc's address, not the --name.
    const r = review({ replies: { run: fixture("hc-run.invalid.delivered-unread-drift.json").text, ...later } });
    const want = ["run", "wait --json --timeout 180 term-x1", "get term-x1 --json", "read --lines 40 term-x1", "kill term-x1", "rm term-x1"];
    if (r.status !== 2 || !sameList(hcCalls(r), want) || !r.stderr.includes("reviewer term-x1 stopped (idle) without writing")) {
      return `review with sent:true + unread drift: ${show(r)}`;
    }
    // `hc run` prints JSON null: delivered with no address, so the loop waits on, reads and cleans up the
    // --name. PR §5 #7 (b): the old code crashed here (lane failed, exit 2) and left the reviewer running.
    const nul = review({ replies: { run: "null", ...later } });
    const byName = ["run", `wait --json --timeout 180 ${REVIEWER}`, `get ${REVIEWER} --json`, `read --lines 40 ${REVIEWER}`, `kill ${REVIEWER}`, `rm ${REVIEWER}`];
    if (nul.status !== 2 || !sameList(hcCalls(nul), byName) || !nul.stderr.includes(`reviewer ${REVIEWER} stopped (idle) without writing`) || fleetAfter(nul)?.lanes[LANE]?.status !== "failed") {
      return `review with hc run JSON null: ${show(nul)}`;
    }
    return checkHcReadScreen();
  });
}

/**
 * `hc read` (the reviewer's screen, added to a failure message) at each of its 4 sites, each with both JSON
 * shapes: only a text reply is shown. PR §5 #18: a JSON reply is not text. JSON null no longer crashes before
 * the cleanup (the old code: lane failed, exit 2, reviewer left running), and a JSON object's `raw` is no
 * longer shown.
 */
function checkHcReadScreen(): string | null {
  const NOT_DELIVERED = '{"address":"term-x1","first_message":{"sent":false,"reason":"pane busy"}}';
  const IDLE = '{"address":"term-x1","state":"live","status":"idle"}';
  const ERROR = '{"address":"term-x1","state":"live","status":"error"}';
  const FINISHED = '{"address":"term-x1","state":"finished"}';
  const LIVE = '{"state":"live"}';
  const cleanup = ["read --lines 40 term-x1", "kill term-x1", "rm term-x1"];
  const loop = ["run", "wait --json --timeout 180 term-x1", "get term-x1 --json", ...cleanup];
  // [label, replies, hc calls, the failure message, which ends there: no screen text after it]
  const cases: [string, FakeHcOptions["replies"], string[], string][] = [
    ["not delivered, hc read null", { run: NOT_DELIVERED, read: "null" }, ["run", ...cleanup], "hc did not deliver review prompt to term-x1 (pane busy)"],
    ["not delivered, hc read {raw:5}", { run: NOT_DELIVERED, read: '{"raw":5}' }, ["run", ...cleanup], "hc did not deliver review prompt to term-x1 (pane busy)"],
    ["status error, hc read null", { run: DELIVERED_X1, wait: LIVE, get: ERROR, read: "null" }, loop, "reviewer term-x1 hit an error"],
    ["status error, hc read {raw:5}", { run: DELIVERED_X1, wait: LIVE, get: ERROR, read: '{"raw":5}' }, loop, "reviewer term-x1 hit an error"],
    ["finished, hc read null", { run: DELIVERED_X1, wait: LIVE, get: FINISHED, read: "null" }, loop, "reviewer term-x1 exited without writing"],
    ["finished, hc read {raw:5}", { run: DELIVERED_X1, wait: LIVE, get: FINISHED, read: '{"raw":5}' }, loop, "reviewer term-x1 exited without writing"],
    ["idle, hc read null", { run: DELIVERED_X1, wait: LIVE, get: IDLE, read: "null" }, loop, "reviewer term-x1 stopped (idle) without writing"],
    ["idle, hc read {raw:5}", { run: DELIVERED_X1, wait: LIVE, get: IDLE, read: '{"raw":5}' }, loop, "reviewer term-x1 stopped (idle) without writing"],
  ];
  for (const [label, replies, calls, message] of cases) {
    const r = review({ replies });
    const line = r.stderr.split("\n").find((l) => l.startsWith("spec-review: ")) ?? "";
    // The message is the last stderr line: a screen text would follow it on the next lines.
    const tail = r.stderr.slice(r.stderr.indexOf(line) + line.length).trim();
    if (r.status !== 2 || !sameList(hcCalls(r), calls) || !line.includes(message) || tail !== "" || fleetAfter(r)?.lanes[LANE]?.status !== "failed") {
      return `review with ${label}: ${show(r)}`;
    }
  }
  return null;
}

function checkSpecReviewProgress(check: CheckFn): void {
  check("SpecReviewProgressReadsOnlyItsFields", () => {
    const blockedAt = (r: FakeHcRun, detail: string) =>
      r.status === 3 &&
      r.stderr.includes(`the reviewer has a question in hc terminal term-r1 (spec-rev-001-demo-r1)${detail}`) &&
      fleetAfter(r)?.lanes[LANE]?.status === "blocked" &&
      (fleetAfter(r)?.questions.length ?? 0) === 1 &&
      !hcCalls(r).some((c) => c.startsWith("kill"));
    // Each case ends in one or two loop passes. A later answer gives a different end, so a site that
    // drops a reply because of unread drift is caught. `wait`/`get` lists are answers per call.
    const cases: [string, FakeHcOptions["replies"], number, string][] = [
      // hc get says blocked (status object with drift in app, where, cwd, labels): a question, at once.
      ["get blocked + unread drift", { wait: '{"state":"finished"}', get: fixture("hc-get.invalid.blocked-unread-drift.json").text }, 1, ": Which ADR is current?"],
      // hc get without `address` (never read here) and a non-string msg: still blocked, no detail.
      ["get blocked, no address, msg an array", { wait: '{"state":"finished"}', get: '{"state":"live","status":{"state":"blocked","msg":["a","b"]}}' }, 1, ""],
      // hc wait says blocked (drift in address, status.app, turn); hc get has no status.
      ["wait blocked + unread drift", { wait: fixture("hc-wait.invalid.blocked-unread-drift.json").text, get: ['{"address":"term-r1","state":"live"}', '{"address":"term-r1","state":"finished"}'] }, 1, ": Pick one"],
      // hc wait times out (with drift) while hc get says idle: wait again; the second pass is blocked.
      [
        "wait timeout + unread drift",
        { wait: [fixture("hc-wait.invalid.timeout-unread-drift.json").text, '{"state":"live","status":"blocked","reason":"blocked"}'], get: ['{"address":"term-r1","state":"live","status":"idle"}', '{"address":"term-r1","state":"live"}'] },
        2,
        "",
      ],
      // A read field with the wrong type (state 5) matches no state, as before: the second pass is blocked.
      ["get state as a number", { wait: '{"state":"finished"}', get: ['{"address":"term-r1","state":5,"status":"working"}', '{"address":"term-r1","state":"live","status":"blocked"}'] }, 2, ""],
      // JSON null from hc get or hc wait is no progress from that reply. PR §5 #7 (b): the old code crashed
      // (lane failed, exit 2) and left the reviewer running.
      ["get null", { wait: '{"state":"live"}', get: ["null", '{"address":"term-r1","state":"live","status":"blocked"}'] }, 2, ""],
      ["wait null", { wait: "null", get: ['{"address":"term-r1","state":"live"}', '{"address":"term-r1","state":"live","status":"blocked"}'] }, 2, ""],
    ];
    for (const [label, answers, passes, detail] of cases) {
      const r = review({ replies: { run: DELIVERED, read: "demo screen", ...answers } });
      const waits = hcCalls(r).filter((c) => c.startsWith("wait")).length;
      if (!blockedAt(r, detail) || waits !== passes) return `review with ${label} (want blocked after ${passes} pass(es)): ${show(r)}`;
    }
    // Resume (a live reviewer of the same round, report written): hc get says finished, with drift and
    // without `address`. The round is complete at once: no hc wait, the reviewer is removed, exit 0.
    const LIVE_SAME = JSON.stringify({ terminals: [{ address: "term-r1", name: "spec-rev-001-demo-r1", state: "live", labels: { role: "spec-reviewer", spec: "001-demo" } }] });
    for (const [label, get] of [
      ["finished + unread drift", fixture("hc-get.invalid.finished-unread-drift.json").text],
      ["finished, no address", '{"state":"finished"}'],
    ] as [string, string][]) {
      const r = review({
        lsLabeled: LIVE_SAME,
        factoryFiles: { "fleet/reviews/local-001-demo/round-1.md": PASS_REPORT },
        replies: { get: [get, '{"address":"term-r1","state":"live","status":"error"}'], wait: '{"state":"live"}', read: "demo screen" },
      });
      if (r.status !== 0 || !sameList(hcCalls(r), ["get term-r1 --json", "kill term-r1", "rm term-r1"]) || fleetAfter(r)?.lanes[LANE]?.status !== "done") {
        return `resumed review with hc get ${label}: ${show(r)}`;
      }
    }
    return null;
  });
}

// ---- fleet-view-tui: `hc get` for a blocked agent's detail, and `status` in `hc ls` ----

function checkFleetViewTuiGet(check: CheckFn): void {
  check("FleetViewTuiReadsOnlyStatusFromHcGet", () => {
    const homeFiles = { ".fleet/fleets/demo.json": JSON.stringify({ fleetId: "demo", kind: "local", lanes: [] }) };
    const frame = (ls: string, get?: string) => {
      const run = runWithFakeHc("herdr-plugin/bin/fleet-view-tui.ts", ["--once"], { ls, homeFiles, ...(get === undefined ? {} : { replies: { get } }) });
      return { run, text: run.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") };
    };
    const blockedLs = JSON.stringify({ terminals: [{ address: "term-b2", name: "demo-lane-1", agent: "claude", state: "live", status: "blocked" }] });
    // hc get gives the blocked detail with no `address` or `state` and drift in where and status.app: still shown.
    for (const [label, get] of [
      ["no address + unread drift", fixture("hc-get.invalid.blocked-no-address.json").text],
      ["valid", '{"address":"term-b2","state":"live","status":{"state":"blocked","kind":"permission","msg":"Allow Bash: npm test?"}}'],
    ] as [string, string][]) {
      const { run, text } = frame(blockedLs, get);
      if (!run.hcCalls.includes("get term-b2 --json") || !text.includes("demo-lane-1 (Allow Bash: npm test?)")) {
        return `TUI with hc get ${label}: exit ${run.status}\n${text.slice(0, 1200)}`;
      }
    }
    // hc ls status as an object with drift in sub-fields the TUI never reads (app, kind): the agent is shown
    // as blocked with its msg, and nothing is counted as unreadable.
    const lsStatusDrift = JSON.stringify({
      terminals: [{ address: "term-b2", name: "demo-lane-1", agent: "claude", state: "live", status: { state: "blocked", msg: "Pick a plan", app: { name: "demo" }, kind: 5 } }],
    });
    const { text } = frame(lsStatusDrift, '{"address":"term-b2","state":"live"}');
    if (!text.includes("[hc:term-b2]") || !text.includes("demo-lane-1 (Pick a plan)") || /unreadable hc ls/.test(text) || text.includes("hc unavailable")) {
      return `TUI with status sub-field drift in hc ls:\n${text.slice(0, 1200)}`;
    }
    return null;
  });
}

export function checkHcReplySites(check: CheckFn): void {
  checkNextMilestone(check);
  checkSpecReviewLaunch(check);
  checkSpecReviewProgress(check);
  checkFleetViewTuiGet(check);
}
