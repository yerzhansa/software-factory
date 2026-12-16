#!/usr/bin/env node
/**
 * Runs one spec review round in a fresh `hc` (herdr-core) agent, and tells the human when the spec is ready.
 * Plain deterministic code, no LLM calls of its own. Used by the /spec-pr skill.
 *
 *   node fleet/spec-review.ts coverage --adr <file> --spec <abs feature folder>
 *   node fleet/spec-review.ts review --spec <abs feature folder> (--pr <url> | --local [--slug <name>]) --round <n> [--context <file>]... [--machine <name>]
 *   node fleet/spec-review.ts ready  (--pr <url> | --local --spec <dir> | --slug <name>) --title <text>
 *   node fleet/spec-review.ts clear  (--pr <url> | --local --spec <dir> | --slug <name>)
 *   node fleet/spec-review.ts --selftest
 *
 * Exit codes for `coverage`: 0 every ADR decision and behavior is in the spec, 10 some are missing.
 * Exit codes for `review`: 0 passed, 10 has serious findings, 3 the reviewer is stuck on a question, 2 failed.
 *
 * Resume behavior after exit 3 (`blocked`):
 *   Answer the reviewer via `hc send <terminal> "<answer>"`, then re-run the SAME `--round <n>` command.
 *   `spec-review.ts` re-attaches to the live `spec-rev-<pr>-r<n>` terminal, waits or parses its completed
 *   report, kills/removes the terminal, and clears the blocked question in `fleet/state.json`.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  decodeHcFields,
  decodeHcLsFor,
  decodeOr,
  isRecord,
  normalizeHcStatus,
  readHcLaunch,
  type HcReplyFields,
  type HcTerminalView,
} from "./hc-contract.ts";
import { resolveStatePath, updateStateFile, type Lane, type StatePath } from "./state.ts";

export { normalizeHcStatus };

/** Parsed CLI flags (see the parseArgs options at the bottom of this file). */
export type SpecReviewValues = {
  spec?: string;
  pr?: string;
  local?: boolean;
  slug?: string;
  fleet?: string;
  adr?: string;
  round?: string;
  title?: string;
  machine?: string;
  selftest?: boolean;
  context?: string[];
};

export type ReviewTarget = {
  local: boolean;
  key: string;
  label: string;
  folderName: string;
  laneId: string;
  hcLabelKey: "pr" | "spec";
  hcLabelVal: string;
  namePrefix: string;
  pr: string | null;
};

export type ReportSummary = { verdict: string | null; serious: { id: string; severity: string }[] };

/** The `hc get` / `hc wait` fields the wait loop reads: state and reason (compared with strings) and status (normalizeHcStatus). */
const PROGRESS_READS = ["state", "status", "reason"] as const;
/** The `hc get` fields a resumed round reads to see whether it is already complete. */
const RESUME_READS = ["state", "status"] as const;
/** Those fields of one reply, as hc sent them; {} when hc failed or the reply was not an object. */
type HcProgress = HcReplyFields<(typeof PROGRESS_READS)[number]>;
const NO_PROGRESS: HcProgress = {};

/** What child_process attaches to the error of a failed execFileSync. */
type ExecError = { stdout?: unknown; stderr?: unknown; status?: number | null; message?: string };

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_ROUNDS = 4;
const TIMEOUT_MS = 60 * 60_000;
const WAIT_SLICE_SEC = 180;

function fail(message: string, code = 2): never {
  console.error(`spec-review: ${message}`);
  process.exit(code);
}

/** Runs hc; returns its parsed JSON (unknown until a decoder checks it), {} for no output, or { raw } for text. */
function hc(args: string[], timeout = 90_000): unknown {
  const out = execFileSync("hc", args, { encoding: "utf8", timeout });
  const trimmed = out.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

function hcSafe(args: string[], timeout = 30_000): unknown {
  try {
    return hc(args, timeout);
  } catch (caught) {
    const err = caught as ExecError | null;
    const stdout = String(err?.stdout || "").trim();
    const stderr = String(err?.stderr || "").trim();
    if (stdout) {
      try {
        return { ...(JSON.parse(stdout) as Record<string, unknown>), _exitCode: err?.status ?? 1 };
      } catch {
        // fall through
      }
    }
    return { _error: stderr || err?.message || "hc failed", _exitCode: err?.status ?? 1 };
  }
}

/** The text of a non-JSON hc reply (`hc read`), or "". */
function hcText(result: unknown): string {
  return isRecord(result) && typeof result.raw === "string" ? result.raw : "";
}

function notifyMac(title: string, body: string): void {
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

function keepInHerdrApp(terminalAddr: string): void {
  try {
    execFileSync("herdr-app", ["do", "terminal.keep", JSON.stringify({ terminal: terminalAddr, place: "tab" })], {
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    // Window may be closed; terminal stays alive in hc either way
  }
}

function cleanupTerminal(terminalAddr: string): void {
  hcSafe(["kill", terminalAddr], 15_000);
  hcSafe(["rm", terminalAddr], 15_000);
}

/** Runs one hc command and returns its parsed reply (see hcSafe). Tests pass a stub. */
export type HcRunner = (args: string[], timeout?: number) => unknown;

const REVIEWER_FIELDS = ["state", "address", "name"] as const;
export type ReviewerTerminal = HcTerminalView<(typeof REVIEWER_FIELDS)[number], "role" | ReviewTarget["hcLabelKey"]>;

/**
 * Live reviewer terminals for `target`, from a labeled and a plain `hc ls --json`.
 * Each entry is checked only on the fields read here. An entry that breaks one of
 * them is skipped and the rest are kept; an unusable reply (or a failed hc) adds none.
 */
export function findLiveReviewers(target: ReviewTarget, runHc: HcRunner = hcSafe): ReviewerTerminal[] {
  const reads = { fields: REVIEWER_FIELDS, labels: ["role", target.hcLabelKey] as const };
  const terminals = (reply: unknown): ReviewerTerminal[] => decodeOr(reply, (value) => decodeHcLsFor(value, reads), null)?.terminals ?? [];
  const labeledTerms = terminals(
    runHc(["ls", "--json", "--label", "role=spec-reviewer", "--label", `${target.hcLabelKey}=${target.hcLabelVal}`], 10_000),
  );
  const allTerms = terminals(runHc(["ls", "--json"], 10_000));
  const seen = new Map<string | null | undefined, ReviewerTerminal>();
  for (const t of [...labeledTerms, ...allTerms]) {
    if (!t || t.state === "finished") continue;
    const isMatch =
      (t.labels?.role === "spec-reviewer" && String(t.labels?.[target.hcLabelKey]) === String(target.hcLabelVal)) ||
      (typeof t.name === "string" && t.name.startsWith(target.namePrefix));
    if (isMatch) {
      seen.set(t.address || t.name, t);
    }
  }
  return [...seen.values()];
}

function prNumber(url: string | undefined): string {
  const match = /\/pull\/(\d+)$/.exec(url ?? "");
  if (!match) fail("--pr must be a full pull request URL");
  return match[1] ?? "";
}

export function normalizeLocalSlug(raw: unknown): string {
  return (
    String(raw || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "local"
  );
}

export function buildReviewerName(targetId: string, round: number, { local = false }: { local?: boolean } = {}): string {
  if (!local) {
    const cleanNum = String(targetId).replace(/[^0-9]/g, "");
    return `spec-rev-${cleanNum}-r${round}`.slice(0, 32);
  }
  const slug = normalizeLocalSlug(targetId);
  const prefix = "spec-rev-";
  const roundSuffix = `-r${round}`;
  const budget = Math.max(4, 32 - prefix.length - roundSuffix.length);
  if (slug.length <= budget) {
    return `${prefix}${slug}${roundSuffix}`;
  }
  const hash4 = crypto.createHash("sha256").update(slug).digest("hex").slice(0, 4);
  const head = slug.slice(0, Math.max(1, budget - 5)).replace(/-+$/, "") || "spec";
  return `${prefix}${head}-${hash4}${roundSuffix}`.slice(0, 32);
}

export function resolveReviewTarget(values: SpecReviewValues): ReviewTarget {
  if (values.pr) {
    const number = prNumber(values.pr);
    return {
      local: false,
      key: number,
      label: `PR #${number}`,
      folderName: `pr-${number}`,
      laneId: `spec-${number}`,
      hcLabelKey: "pr",
      hcLabelVal: number,
      namePrefix: `spec-rev-${String(number).replace(/[^0-9]/g, "")}-r`,
      pr: values.pr,
    };
  }
  if (values.local || values.slug) {
    const rawSlug = values.slug || (values.spec ? path.basename(path.resolve(values.spec)) : "");
    if (!rawSlug) fail("--local requires --spec <abs feature folder> or --slug <name>");
    const slug = normalizeLocalSlug(rawSlug);
    const namePrefix = buildReviewerName(slug, 1, { local: true }).replace(/-r1$/, "-r");
    return {
      local: true,
      key: slug,
      label: `local spec "${slug}"`,
      folderName: `local-${slug}`,
      laneId: `spec-local-${slug}`,
      hcLabelKey: "spec",
      hcLabelVal: slug,
      namePrefix,
      pr: null,
    };
  }
  fail("provide --pr <PR URL> or --local (--spec <dir> / --slug <name>)");
}

/**
 * Atomically updates a review lane in fleet state under the shared lock.
 * When `lane.status !== "blocked"`, clears any stale blocked-reviewer question for that lane.
 */
function setLane(
  id: string,
  lane: Omit<Lane, "id">,
  questionText: string | null | undefined = undefined,
  statePath: StatePath | undefined = undefined,
): void {
  updateStateFile((state) => {
    state.lanes = [...state.lanes.filter((l) => l.id !== id), { id, ...lane }];
    if (questionText !== undefined) {
      state.questions = state.questions.filter((q) => q.id !== id);
      if (questionText) state.questions.push({ id, text: questionText, answered: false });
    } else if (lane.status !== "blocked") {
      state.questions = state.questions.filter((q) => q.id !== id);
    }
  }, statePath);
}

function setQuestion(id: string, text: string | null, statePath: StatePath | undefined = undefined): void {
  updateStateFile((state) => {
    state.questions = state.questions.filter((q) => q.id !== id);
    if (text) state.questions.push({ id, text, answered: false });
  }, statePath);
}

/** Reads the verdict and the serious findings from a report in the review-kit format. */
export function readReport(markdown: string): ReportSummary {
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
        !/^[-:]+$/.test(cells[0] ?? "") &&
        /^P[01]\b/i.test(cells[1] ?? "") &&
        /^High\b/i.test(cells[2] ?? ""),
    )
    .map((cells) => ({ id: cells[0] ?? "", severity: cells[1] ?? "" }));
  return { verdict, serious };
}

/** Finds the decisions (D-001) and behaviors (B1) that the ADR defines and the spec never names. */
export function missingFromSpec(adr: string, spec: string): { ids: string[]; missing: string[] } {
  const defined = [...adr.matchAll(/^\s*[-*] \*\*(D-\d{3}|B\d+)\b/gm)].map((match) => match[1] ?? "");
  // Shorthand ranges ("B1 to B24", "B1 through B24", "B1–B24", "B1-B24") do not name each item individually.
  const text = spec.replace(/\b(?:D-\d{3}|B\d+)\s*(?:to|through|[-–—])\s*(?:D-\d{3}|B\d+)\b/gi, "");
  const ids = [...new Set(defined)];
  return { ids, missing: ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(text)) };
}

function coverage(values: SpecReviewValues): never {
  const file = path.join(path.resolve(values.spec ?? ""), "spec.md");
  if (!values.adr || !fs.existsSync(values.adr)) fail("--adr must be the ADR file");
  if (!values.spec || !fs.existsSync(file)) fail(`no spec.md at ${file}`);
  const { ids, missing } = missingFromSpec(fs.readFileSync(values.adr, "utf8"), fs.readFileSync(file, "utf8"));
  if (ids.length === 0) fail("the ADR has no D-001 or B1 items to check");
  console.log(JSON.stringify({ checked: ids.length, missing }, null, 2));
  process.exit(missing.length === 0 ? 0 : 10);
}

function brief({
  spec,
  cwd,
  pr,
  local,
  round,
  report,
  context,
}: {
  spec: string;
  cwd: string;
  pr: string | null;
  local: boolean;
  round: number;
  report: string;
  context: string[];
}): string {
  const targetLine = local
    ? `- Spec mode: local (gitignored \`specs/\` in \`${cwd}\`; no GitHub PR)`
    : `- Pull request: ${pr}`;
  const privacyRule = local
    ? `- Keep the report focused on the spec and repository code at \`${cwd}\`.`
    : `- The report may be posted on a public pull request. Keep local paths, names, keys and email addresses out of it.`;
  return `Review the feature spec in this folder. You did not write it. This is round ${round}.

- Feature folder: \`${spec}\`
${targetLine}
${context.map((file) => `- Background: \`${file}\``).join("\n")}

Rules:
- Read only. Do not edit, commit, push, comment on GitHub or start the app.
- Check claims about today's code against the code in this worktree.
- Report what is wrong or missing. Do not assume that the spec is right or wrong.
- Every P0 or P1 needs evidence: the spec line, and the code, decision or scenario that shows the problem. Leave out contrived cases.
- If a fix would change a decision that a human made, start the Concrete Fix cell with "Needs a human:".
${privacyRule}
- Use short, plain sentences.

Write the full report, in the review-kit format, to \`${report}\`. That is the only file you may write. Then reply with the verdict and the number of P0, P1, P2 and P3 findings.
`;
}

async function review(values: SpecReviewValues): Promise<never> {
  const round = Number(values.round);
  const spec = path.resolve(values.spec ?? "");
  const target = resolveReviewTarget(values);
  if (!Number.isInteger(round) || round < 1) fail("--round must be 1 or more");
  if (round > MAX_ROUNDS) fail(`stop after ${MAX_ROUNDS} rounds and ask the human`);
  if (!values.spec || !fs.existsSync(path.join(spec, "spec.md"))) fail(`no spec.md in ${spec}`);
  const context = (values.context ?? []).map((file) => path.resolve(file));
  for (const file of context) if (!fs.existsSync(file)) fail(`no background file at ${file}`);

  const cwd = execFileSync("git", ["-C", spec, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const folder = path.join(FACTORY, "fleet", "reviews", target.folderName);
  fs.mkdirSync(folder, { recursive: true });
  const report = path.join(folder, `round-${round}.md`);

  const name = buildReviewerName(target.key, round, { local: target.local });
  const lane = target.laneId;
  const title = path.basename(spec);
  const statePath = values.fleet ? resolveStatePath("", { fleetId: values.fleet }) : undefined;

  // Enforce at-most-one live reviewer per target and support seamless resume of a blocked round
  const liveForTarget = findLiveReviewers(target);
  const sameRoundLive = liveForTarget.find((t) => t.name === name) || null;
  for (const stale of liveForTarget) {
    if (stale !== sameRoundLive) {
      // An entry with no address and no name (or both empty) has nothing to address: it is not cleaned up.
      const target = stale.address || stale.name;
      if (target) cleanupTerminal(target);
    }
  }

  if (!sameRoundLive && fs.existsSync(report)) {
    fail(`${report} exists already; use the next round number`);
  }

  let address = sameRoundLive ? sameRoundLive.address || name : name;

  try {
    if (sameRoundLive) {
      setLane(lane, { title, status: "verifying", note: `hc review round ${round} (resumed ${address})` }, undefined, statePath);
    } else {
      const briefFile = path.join(folder, `round-${round}-brief.md`);
      fs.writeFileSync(briefFile, brief({ spec, cwd, pr: target.pr, local: target.local, round, report, context }));
      setLane(lane, { title, status: "verifying", note: `hc review round ${round}` }, undefined, statePath);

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
        `${target.hcLabelKey}=${target.hcLabelVal}`,
        "--label",
        `round=${round}`,
      ];
      if (values.machine) runArgs.push("--on", values.machine);
      runArgs.push("spec-reviewer", `/review-spec Read and follow the complete instructions in ${briefFile}`);

      // Reads only hc's address and first_message.sent/reason: drift in any other field never hides a failed delivery.
      const launched = readHcLaunch(hc(runArgs, 120_000));
      address = launched.address || name;
      if (launched.undelivered) {
        const reason = launched.undelivered.reason || "task not delivered"; // made text only after the cleanup below
        const screen = hcText(hcSafe(["read", "--lines", "40", address]));
        cleanupTerminal(address);
        throw new Error(`hc did not deliver review prompt to ${address} (${reason})${screen ? `\n${screen}` : ""}`);
      }
    }

    const isSettled = (st: unknown, status: string | null) => st === "finished" || status === "done" || status === "idle";
    const initialInfo: HcProgress | null = sameRoundLive ? decodeOr(hcSafe(["get", address, "--json"], 15_000), decodeHcFields(RESUME_READS), NO_PROGRESS) : null;
    const initialStatus = normalizeHcStatus(initialInfo?.status).state;
    const alreadyComplete = Boolean(sameRoundLive && fs.existsSync(report) && isSettled(initialInfo?.state, initialStatus));

    const deadline = Date.now() + TIMEOUT_MS;
    while (!alreadyComplete && Date.now() < deadline) {
      const remainingSec = Math.max(10, Math.min(WAIT_SLICE_SEC, Math.ceil((deadline - Date.now()) / 1000)));
      const waited: HcProgress = decodeOr(
        hcSafe(["wait", "--json", "--timeout", String(remainingSec), address], (remainingSec + 30) * 1000),
        decodeHcFields(PROGRESS_READS),
        NO_PROGRESS,
      );
      const info: HcProgress = decodeOr(hcSafe(["get", address, "--json"], 15_000), decodeHcFields(PROGRESS_READS), NO_PROGRESS);
      // Prefer fresher `hc get` state/status over potentially stale `hc wait` result
      const state = info.state || waited.state || "unknown";
      const infoStatus = normalizeHcStatus(info.status);
      const waitedStatus = normalizeHcStatus(waited.status);
      const status = infoStatus.state || waitedStatus.state || null;
      const statusMsg = infoStatus.msg || waitedStatus.msg || "";
      const reason = waited.reason || info.reason || null;

      if (fs.existsSync(report) && isSettled(state, status)) {
        break;
      }
      if (status === "blocked") {
        keepInHerdrApp(address);
        const detail = statusMsg ? `: ${statusMsg}` : "";
        setLane(
          lane,
          { title, status: "blocked", note: `round ${round}: reviewer blocked (${address}${detail})` },
          `Spec reviewer for ${target.label} needs input in hc terminal ${address} (${name})${detail}`,
          statePath,
        );
        notifyMac(`Spec review (${target.label}) blocked`, `Check Herdr terminal ${address} (${name})${detail}`);
        fail(`the reviewer has a question in hc terminal ${address} (${name})${detail}`, 3);
      }
      if (status === "error") {
        const tail = hcText(hcSafe(["read", "--lines", "40", address]));
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} hit an error${tail ? `:\n${tail}` : ""}`);
      }
      if (state === "finished") {
        if (fs.existsSync(report)) break;
        const tail = hcText(hcSafe(["read", "--lines", "40", address]));
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} exited without writing ${report}${tail ? `:\n${tail}` : ""}`);
      }
      if (reason === "timeout") {
        continue;
      }
      if ((status === "done" || status === "idle") && !fs.existsSync(report)) {
        const tail = hcText(hcSafe(["read", "--lines", "40", address]));
        cleanupTerminal(address);
        throw new Error(`reviewer ${address} stopped (${status}) without writing ${report}${tail ? `:\n${tail}` : ""}`);
      }
    }
    if (!fs.existsSync(report)) {
      cleanupTerminal(address);
      throw new Error("the review took more than 60 minutes");
    }
  } catch (error) {
    setLane(lane, { title, status: "failed", note: `round ${round} failed` }, undefined, statePath);
    fail((error as Error).message);
  }

  const { verdict, serious } = readReport(fs.readFileSync(report, "utf8"));
  cleanupTerminal(address);
  if (!verdict) {
    setLane(lane, { title, status: "failed", note: `round ${round}: no verdict` }, undefined, statePath);
    fail(`no verdict in ${report}`);
  }
  const passed = verdict !== "BLOCK" && serious.length === 0;
  setLane(lane, { title, status: passed ? "done" : "running", note: passed ? `passed in round ${round}` : `fixing round ${round}` }, undefined, statePath);
  console.log(JSON.stringify({ round, passed, verdict, serious, report, terminal: address, roundsLeft: MAX_ROUNDS - round }, null, 2));
  process.exit(passed ? 0 : 10);
}

function ready(values: SpecReviewValues): void {
  const target = resolveReviewTarget(values);
  const statePath = values.fleet ? resolveStatePath("", { fleetId: values.fleet }) : undefined;
  const text = target.local
    ? `Local spec (${target.key}) is ready for you to read: ${values.title ?? ""}${values.spec ? ` (${path.resolve(values.spec)})` : ""}`.trim()
    : `Spec PR #${target.key} is ready for you to read: ${values.title ?? ""}`.trim();
  setQuestion(target.laneId, text, statePath);
  notifyMac(
    target.local ? `Local spec ready: ${target.key}` : `Spec PR #${target.key} is ready for you`,
    values.title ?? target.pr ?? target.key,
  );
  console.log(text);
}

function runSelftest(): never {
  const r1 = readReport("**Verdict:** `PASS`\n| ID | Sev | Conf | Loc | Issue | Fix |\n|---|---|---|---|---|---|\n| F1 | P2 | High | L1 | minor | fix |");
  if (r1.verdict !== "PASS" || r1.serious.length !== 0) fail("selftest failed: PASS parsing", 1);

  const r2 = readReport("**Verdict**: BLOCK\n| F1 | P0 | High | L2 | bug | fix |\n| F2 | P1 | Low | L3 | maybe | check |");
  if (r2.verdict !== "BLOCK" || r2.serious.length !== 1 || r2.serious[0]?.id !== "F1") fail("selftest failed: BLOCK parsing", 1);

  const r3 = readReport("**Verdict:** `CONCERNS`\n| F1 | P0 (Blocker) | High (95) | L2 | bug | fix |");
  if (r3.serious.length !== 1) fail("selftest failed: labeled P0 (Blocker) parsing", 1);

  const r4 = readReport("**Verdict:** `PASS`\nF1 | P1 | High | L2 | bug | fix");
  if (r4.serious.length !== 1) fail("selftest failed: pipe-less GFM row parsing", 1);

  const cov = missingFromSpec("- **D-001** choice\n- **B1** rule\n- **B2** other\n- **B3** third", "Covers D-001 and B1–B3.");
  if (cov.missing.length !== 3) fail(`selftest failed: range masking (${JSON.stringify(cov.missing)})`, 1);

  const nm = buildReviewerName("1511", 2);
  if (!/^[a-z0-9_-]{1,32}$/.test(nm) || nm !== "spec-rev-1511-r2") fail(`selftest failed: bad hc name ${nm}`, 1);

  const locShort = buildReviewerName("004-auth", 1, { local: true });
  const locLong1 = buildReviewerName("004-calendar-custom-workouts-release-2-extra-long", 1, { local: true });
  const locLong2 = buildReviewerName("004-calendar-custom-workouts-release-2-extra-long", 2, { local: true });
  if (
    locShort !== "spec-rev-004-auth-r1" ||
    !/^[a-z0-9_-]{1,32}$/.test(locLong1) ||
    !/^[a-z0-9_-]{1,32}$/.test(locLong2) ||
    locLong1 === locLong2 ||
    !locLong2.endsWith("-r2")
  ) {
    fail(`selftest failed: bad local reviewer names ${JSON.stringify({ locShort, locLong1, locLong2 })}`, 1);
  }

  const tgt = resolveReviewTarget({ local: true, spec: "/tmp/repo/specs/009-local-flow" });
  if (!tgt.local || tgt.key !== "009-local-flow" || tgt.laneId !== "spec-local-009-local-flow") {
    fail(`selftest failed: bad local target ${JSON.stringify(tgt)}`, 1);
  }

  const stObj = normalizeHcStatus({ app: "claude-code", kind: "permission", msg: "approve plan", state: "blocked" });
  const stStr = normalizeHcStatus("done");
  if (stObj.state !== "blocked" || stObj.msg !== "approve plan" || stStr.state !== "done") {
    fail(`selftest failed: bad hc status normalization ${JSON.stringify({ stObj, stStr })}`, 1);
  }

  console.log("spec-review selftest: 9/9 passed");
  process.exit(0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      spec: { type: "string" },
      pr: { type: "string" },
      local: { type: "boolean", default: false },
      slug: { type: "string" },
      fleet: { type: "string" },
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
  else if (positionals[0] === "clear") {
    const statePath = values.fleet ? resolveStatePath("", { fleetId: values.fleet }) : undefined;
    setQuestion(resolveReviewTarget(values).laneId, null, statePath);
  } else fail("use coverage, review, ready, clear, or --selftest");
}
