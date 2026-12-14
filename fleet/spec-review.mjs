#!/usr/bin/env node
/**
 * Runs one spec review round in a fresh `hc` (herdr-core) agent, and tells the human when the spec is ready.
 * Plain deterministic code, no LLM calls of its own. Used by the /spec-pr skill.
 *
 *   node fleet/spec-review.mjs coverage --adr <file> --spec <abs feature folder>
 *   node fleet/spec-review.mjs review --spec <abs feature folder> --pr <url> --round <n> [--context <file>]... [--machine <name>]
 *   node fleet/spec-review.mjs ready  --pr <url> --title <text>
 *   node fleet/spec-review.mjs clear  --pr <url>
 *   node fleet/spec-review.mjs --selftest
 *
 * Exit codes for `coverage`: 0 every ADR decision and behavior is in the spec, 10 some are missing.
 * Exit codes for `review`: 0 passed, 10 has serious findings, 3 the reviewer is stuck on a question, 2 failed.
 *
 * Resume behavior after exit 3 (`blocked`):
 *   Answer the reviewer via `hc send <terminal> "<answer>"`, then re-run the SAME `--round <n>` command.
 *   `spec-review.mjs` re-attaches to the live `spec-rev-<pr>-r<n>` terminal, waits or parses its completed
 *   report, kills/removes the terminal, and clears the blocked question in `fleet/state.json`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { updateStateFile } from "./state.mjs";

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_ROUNDS = 4;
const TIMEOUT_MS = 60 * 60_000;
const WAIT_SLICE_SEC = 180;

function fail(message, code = 2) {
  console.error(`spec-review: ${message}`);
  process.exit(code);
}

function hc(args, timeout = 90_000) {
  const out = execFileSync("hc", args, { encoding: "utf8", timeout });
  const trimmed = out.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

function hcSafe(args, timeout = 30_000) {
  try {
    return hc(args, timeout);
  } catch (err) {
    const stdout = String(err?.stdout || "").trim();
    const stderr = String(err?.stderr || "").trim();
    if (stdout) {
      try {
        return { ...JSON.parse(stdout), _exitCode: err?.status ?? 1 };
      } catch {
        // fall through
      }
    }
    return { _error: stderr || err?.message || "hc failed", _exitCode: err?.status ?? 1 };
  }
}

function notifyMac(title, body) {
  const safeTitle = String(title || "Fleet").replace(/["\\]/g, " ");
  const safeBody = String(body || "").replace(/["\\]/g, " ");
  try {
    execFileSync("osascript", ["-e", `display notification "${safeBody}" with title "${safeTitle}" sound name "Glass"`], {
      stdio: "ignore",
      timeout: 5_000,
    });
  } catch {
    // Desktop notification is best-effort
  }
}

function keepInHerdrApp(terminalAddr) {
  try {
    execFileSync("herdr-app", ["do", "terminal.keep", JSON.stringify({ terminal: terminalAddr, place: "tab" })], {
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    // Window may be closed; terminal stays alive in hc either way
  }
}

function cleanupTerminal(terminalAddr) {
  hcSafe(["kill", terminalAddr], 15_000);
  hcSafe(["rm", terminalAddr], 15_000);
}

function findLiveReviewersForPr(prNum) {
  const prefix = `spec-rev-${String(prNum).replace(/[^0-9]/g, "")}-r`;
  const labeled = hcSafe(["ls", "--json", "--label", "role=spec-reviewer", "--label", `pr=${prNum}`], 10_000);
  const labeledTerms = Array.isArray(labeled.terminals) ? labeled.terminals : [];
  const all = hcSafe(["ls", "--json"], 10_000);
  const allTerms = Array.isArray(all.terminals) ? all.terminals : [];
  const seen = new Map();
  for (const t of [...labeledTerms, ...allTerms]) {
    if (!t || t.state === "finished") continue;
    const isMatch =
      (t.labels?.role === "spec-reviewer" && String(t.labels?.pr) === String(prNum)) ||
      (typeof t.name === "string" && t.name.startsWith(prefix));
    if (isMatch) {
      seen.set(t.address || t.name, t);
    }
  }
  return [...seen.values()];
}

function prNumber(url) {
  const match = /\/pull\/(\d+)$/.exec(url ?? "");
  if (!match) fail("--pr must be a full pull request URL");
  return match[1];
}

export function buildReviewerName(prNum, round) {
  const cleanNum = String(prNum).replace(/[^0-9]/g, "");
  return `spec-rev-${cleanNum}-r${round}`.slice(0, 32);
}

/**
 * Atomically updates a review lane in `fleet/state.json` under the shared lock.
 * When `lane.status !== "blocked"`, clears any stale blocked-reviewer question for that lane.
 */
function setLane(id, lane, questionText = undefined) {
  updateStateFile((state) => {
    state.lanes = [...state.lanes.filter((l) => l.id !== id), { id, ...lane }];
    if (questionText !== undefined) {
      state.questions = state.questions.filter((q) => q.id !== id);
      if (questionText) state.questions.push({ id, text: questionText, answered: false });
    } else if (lane.status !== "blocked") {
      state.questions = state.questions.filter((q) => q.id !== id);
    }
  });
}

function setQuestion(id, text) {
  updateStateFile((state) => {
    state.questions = state.questions.filter((q) => q.id !== id);
    if (text) state.questions.push({ id, text, answered: false });
  });
}

/** Reads the verdict and the serious findings from a report in the review-kit format. */
export function readReport(markdown) {
  const verdict = /\*\*Verdict:?\*\*:?\s*`?(PASS|CONCERNS|BLOCK)\b/i.exec(markdown)?.[1]?.toUpperCase() ?? null;
  const serious = markdown
    .split("\n")
    .filter((line) => line.includes("|"))
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.replace(/[*`]/g, "").trim()),
    )
    .filter(
      (cells) =>
        cells.length >= 5 &&
        !/^[-:]+$/.test(cells[0]) &&
        /^P[01]\b/i.test(cells[1]) &&
        /^High\b/i.test(cells[2]),
    )
    .map((cells) => ({ id: cells[0], severity: cells[1] }));
  return { verdict, serious };
}

/** Finds the decisions (D-001) and behaviors (B1) that the ADR defines and the spec never names. */
export function missingFromSpec(adr, spec) {
  const defined = [...adr.matchAll(/^\s*[-*] \*\*(D-\d{3}|B\d+)\b/gm)].map((match) => match[1]);
  // Shorthand ranges ("B1 to B24", "B1 through B24", "B1–B24", "B1-B24") do not name each item individually.
  const text = spec.replace(/\b(?:D-\d{3}|B\d+)\s*(?:to|through|[-–—])\s*(?:D-\d{3}|B\d+)\b/gi, "");
  const ids = [...new Set(defined)];
  return { ids, missing: ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(text)) };
}

function coverage(values) {
  const file = path.join(path.resolve(values.spec ?? ""), "spec.md");
  if (!values.adr || !fs.existsSync(values.adr)) fail("--adr must be the ADR file");
  if (!values.spec || !fs.existsSync(file)) fail(`no spec.md at ${file}`);
  const { ids, missing } = missingFromSpec(fs.readFileSync(values.adr, "utf8"), fs.readFileSync(file, "utf8"));
  if (ids.length === 0) fail("the ADR has no D-001 or B1 items to check");
  console.log(JSON.stringify({ checked: ids.length, missing }, null, 2));
  process.exit(missing.length === 0 ? 0 : 10);
}

function brief({ spec, pr, round, report, context }) {
  return `Review the feature spec in this folder. You did not write it. This is round ${round}.

- Feature folder: \`${spec}\`
- Pull request: ${pr}
${context.map((file) => `- Background: \`${file}\``).join("\n")}

Rules:
- Read only. Do not edit, commit, push, comment on GitHub or start the app.
- Check claims about today's code against the code in this worktree.
- Report what is wrong or missing. Do not assume that the spec is right or wrong.
- Every P0 or P1 needs evidence: the spec line, and the code, decision or scenario that shows the problem. Leave out contrived cases.
- If a fix would change a decision that a human made, start the Concrete Fix cell with "Needs a human:".
- The report may be posted on a public pull request. Keep local paths, names, keys and email addresses out of it.
- Use short, plain sentences.

Write the full report, in the review-kit format, to \`${report}\`. That is the only file you may write. Then reply with the verdict and the number of P0, P1, P2 and P3 findings.
`;
}

async function review(values) {
  const round = Number(values.round);
  const spec = path.resolve(values.spec ?? "");
  const number = prNumber(values.pr);
  if (!Number.isInteger(round) || round < 1) fail("--round must be 1 or more");
  if (round > MAX_ROUNDS) fail(`stop after ${MAX_ROUNDS} rounds and ask the human`);
  if (!values.spec || !fs.existsSync(path.join(spec, "spec.md"))) fail(`no spec.md in ${spec}`);
  const context = (values.context ?? []).map((file) => path.resolve(file));
  for (const file of context) if (!fs.existsSync(file)) fail(`no background file at ${file}`);

  const cwd = execFileSync("git", ["-C", spec, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const folder = path.join(FACTORY, "fleet", "reviews", `pr-${number}`);
  fs.mkdirSync(folder, { recursive: true });
  const report = path.join(folder, `round-${round}.md`);

  const name = buildReviewerName(number, round);
  const lane = `spec-${number}`;
  const title = path.basename(spec);

  // Enforce at-most-one live reviewer per PR and support seamless resume of a blocked round
  const liveForPr = findLiveReviewersForPr(number);
  const sameRoundLive = liveForPr.find((t) => t.name === name) || null;
  for (const stale of liveForPr) {
    if (stale !== sameRoundLive) {
      cleanupTerminal(stale.address || stale.name);
    }
  }

  if (!sameRoundLive && fs.existsSync(report)) {
    fail(`${report} exists already; use the next round number`);
  }

  let address = sameRoundLive ? sameRoundLive.address || name : name;

  try {
    if (sameRoundLive) {
      setLane(lane, { title, status: "verifying", note: `hc review round ${round} (resumed ${address})` });
    } else {
      const briefFile = path.join(folder, `round-${round}-brief.md`);
      fs.writeFileSync(briefFile, brief({ spec, pr: values.pr, round, report, context }));
      setLane(lane, { title, status: "verifying", note: `hc review round ${round}` });

      const runArgs = [
        "run",
        "--bg",
        "--json",
        "--name",
        name,
        "--cwd",
        cwd,
        "--label",
        "role=spec-reviewer",
        "--label",
        `pr=${number}`,
        "--label",
        `round=${round}`,
      ];
      if (values.machine) runArgs.push("--on", values.machine);
      runArgs.push("spec-reviewer", `/review-spec Read and follow the complete instructions in ${briefFile}`);

      const launched = hc(runArgs, 120_000);
      address = launched.address || name;
      if (launched.first_message && launched.first_message.sent === false) {
        const reason = launched.first_message.reason || "task not delivered";
        const screen = hcSafe(["read", "--lines", "40", address]).raw || "";
        cleanupTerminal(address);
        throw new Error(`hc did not deliver review prompt to ${address} (${reason})${screen ? `\n${screen}` : ""}`);
      }
    }

    const isSettled = (st, status) => st === "finished" || status === "done" || status === "idle";
    const initialInfo = sameRoundLive ? hcSafe(["get", address, "--json"], 15_000) : null;
    const alreadyComplete = Boolean(sameRoundLive && fs.existsSync(report) && isSettled(initialInfo?.state, initialInfo?.status));

    const deadline = Date.now() + TIMEOUT_MS;
    while (!alreadyComplete && Date.now() < deadline) {
      const remainingSec = Math.max(10, Math.min(WAIT_SLICE_SEC, Math.ceil((deadline - Date.now()) / 1000)));
      const waited = hcSafe(["wait", "--json", "--timeout", String(remainingSec), address], (remainingSec + 30) * 1000);
      const info = hcSafe(["get", address, "--json"], 15_000);
      // Prefer fresher `hc get` state/status over potentially stale `hc wait` result
      const state = info.state || waited.state || "unknown";
      const status = info.status || waited.status || null;
      const reason = waited.reason || info.reason || null;

      if (fs.existsSync(report) && isSettled(state, status)) {
        break;
      }
      if (status === "blocked") {
        keepInHerdrApp(address);
        setLane(
          lane,
          { title, status: "blocked", note: `round ${round}: reviewer blocked (${address})` },
          `Spec reviewer for PR #${number} needs input in hc terminal ${address} (${name})`,
        );
        notifyMac(`Spec review #${number} blocked`, `Check Herdr terminal ${address} (${name})`);
        fail(`the reviewer has a question in hc terminal ${address} (${name})`, 3);
      }
      if (status === "error") {
        const tail = hcSafe(["read", "--lines", "40", address]).raw || "";
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} hit an error${tail ? `:\n${tail}` : ""}`);
      }
      if (state === "finished") {
        if (fs.existsSync(report)) break;
        const tail = hcSafe(["read", "--lines", "40", address]).raw || "";
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} exited without writing ${report}${tail ? `:\n${tail}` : ""}`);
      }
      if (reason === "timeout") {
        continue;
      }
      if ((status === "done" || status === "idle") && !fs.existsSync(report)) {
        const tail = hcSafe(["read", "--lines", "40", address]).raw || "";
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} stopped (${status}) without writing ${report}${tail ? `:\n${tail}` : ""}`);
      }
    }
    if (!fs.existsSync(report)) {
      cleanupTerminal(address);
      throw new Error("the review took more than 60 minutes");
    }
  } catch (error) {
    setLane(lane, { title, status: "failed", note: `round ${round} failed` });
    fail(error.message);
  }

  const { verdict, serious } = readReport(fs.readFileSync(report, "utf8"));
  cleanupTerminal(address);
  if (!verdict) {
    setLane(lane, { title, status: "failed", note: `round ${round}: no verdict` });
    fail(`no verdict in ${report}`);
  }
  const passed = verdict !== "BLOCK" && serious.length === 0;
  setLane(lane, { title, status: passed ? "done" : "running", note: passed ? `passed in round ${round}` : `fixing round ${round}` });
  console.log(JSON.stringify({ round, passed, verdict, serious, report, terminal: address, roundsLeft: MAX_ROUNDS - round }, null, 2));
  process.exit(passed ? 0 : 10);
}

function ready(values) {
  const number = prNumber(values.pr);
  const text = `Spec PR #${number} is ready for you to read: ${values.title ?? ""}`.trim();
  setQuestion(`spec-${number}`, text);
  notifyMac(`Spec PR #${number} is ready for you`, values.title ?? values.pr);
  console.log(text);
}

function runSelftest() {
  const r1 = readReport("**Verdict:** `PASS`\n| ID | Sev | Conf | Loc | Issue | Fix |\n|---|---|---|---|---|---|\n| F1 | P2 | High | L1 | minor | fix |");
  if (r1.verdict !== "PASS" || r1.serious.length !== 0) fail("selftest failed: PASS parsing", 1);

  const r2 = readReport("**Verdict**: BLOCK\n| F1 | P0 | High | L2 | bug | fix |\n| F2 | P1 | Low | L3 | maybe | check |");
  if (r2.verdict !== "BLOCK" || r2.serious.length !== 1 || r2.serious[0].id !== "F1") fail("selftest failed: BLOCK parsing", 1);

  const r3 = readReport("**Verdict:** `CONCERNS`\n| F1 | P0 (Blocker) | High (95) | L2 | bug | fix |");
  if (r3.serious.length !== 1) fail("selftest failed: labeled P0 (Blocker) parsing", 1);

  const r4 = readReport("**Verdict:** `PASS`\nF1 | P1 | High | L2 | bug | fix");
  if (r4.serious.length !== 1) fail("selftest failed: pipe-less GFM row parsing", 1);

  const cov = missingFromSpec("- **D-001** choice\n- **B1** rule\n- **B2** other\n- **B3** third", "Covers D-001 and B1–B3.");
  if (cov.missing.length !== 3) fail(`selftest failed: range masking (${JSON.stringify(cov.missing)})`, 1);

  const nm = buildReviewerName("1511", 2);
  if (!/^[a-z0-9_-]{1,32}$/.test(nm) || nm !== "spec-rev-1511-r2") fail(`selftest failed: bad hc name ${nm}`, 1);

  console.log("spec-review selftest: 6/6 passed");
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      spec: { type: "string" },
      pr: { type: "string" },
      adr: { type: "string" },
      round: { type: "string" },
      title: { type: "string" },
      machine: { type: "string" },
      selftest: { type: "boolean", default: false },
      context: { type: "string", multiple: true },
    },
  });
  if (values.selftest) runSelftest();
  if (positionals[0] === "review") await review(values);
  else if (positionals[0] === "coverage") coverage(values);
  else if (positionals[0] === "ready") ready(values);
  else if (positionals[0] === "clear") setQuestion(`spec-${prNumber(values.pr)}`, null);
  else fail("use coverage, review, ready, clear, or --selftest");
}
