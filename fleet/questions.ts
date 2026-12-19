/**
 * Structured fleet questions, staleness rules, and fail-safe read-only `doneWhen` reconciliation.
 *
 * Security & safety invariants:
 *   - `doneWhen` evaluators are strictly read-only, time-bounded, and never touch secrets.
 *   - `command-ok` executes ONLY commands matching an explicit read-only allowlist via `execFileSync`
 *     (never invokes a shell). Any non-allowlisted command returns `"unknown"` and keeps the item open.
 *   - A question is auto-answered ONLY when `doneWhen.length > 0` AND every condition evaluates `"met"`,
 *     and ONLY after re-checking `updatedAt` and `doneWhen` inside the fleet lock so a concurrent
 *     topic replacement can never be auto-answered using a stale evaluation.
 *   - Writes (rate-limit stamp and resolution log) stay strictly inside `FLEET_HOME` (`~/.fleet`).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLEET_HOME } from "./resolve-workspace.ts";

export const QUESTION_KINDS = ["decision", "operator-step", "coordinator-todo", "info"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

export const QUESTION_OWNERS = ["operator", "coordinator"] as const;
export type QuestionOwner = (typeof QUESTION_OWNERS)[number];

export type DoneWhenCondition =
  | { type: "pr-merged"; repo: string; number: number }
  | { type: "pr-closed"; repo: string; number: number }
  | { type: "release-published"; repo: string; tag: string }
  | { type: "file-exists"; path: string }
  | { type: "command-ok"; cmd: string }
  | { type: "after"; at: string | number };

export type Question = {
  id: string;
  text: string;
  answered?: boolean;
  kind?: QuestionKind;
  owner?: QuestionOwner;
  topic?: string;
  createdAt?: number;
  updatedAt?: number;
  notBefore?: number | string;
  doneWhen?: unknown[];
  resolvedReason?: string;
  [extra: string]: unknown;
};

export type NormalizedQuestion = {
  id: string;
  text: string;
  answered: boolean;
  kind: QuestionKind;
  owner: QuestionOwner;
  topic?: string;
  createdAt?: number;
  updatedAt?: number;
  notBefore?: number;
  doneWhen: unknown[];
};

export type ConditionStatus = "met" | "unmet" | "unknown";
export type ConditionResult = { status: ConditionStatus; detail: string };

export const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
export const DEFAULT_RECONCILE_BUDGET_MS = 8_000;
const PER_CONDITION_TIMEOUT_MS = 2_500;

const REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._/+@-]{0,127}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9_][A-Za-z0-9._/@~^-]{0,127}$/;
const SAFE_BIN_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SHELL_META_RE = /[;&|$`<>()\n\r\0]/;
const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

export function isQuestionKind(value: unknown): value is QuestionKind {
  return typeof value === "string" && (QUESTION_KINDS as readonly string[]).includes(value);
}

export function isQuestionOwner(value: unknown): value is QuestionOwner {
  return typeof value === "string" && (QUESTION_OWNERS as readonly string[]).includes(value);
}

/**
 * Parses epoch ms, 10-digit epoch seconds, strict ISO-8601 strings, or human timestamps like
 * `"2026-12-20 09:25 +05"`. Rejects permissive non-date strings (`"PR 123"`). Returns `null` when unparseable.
 */
export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{13}$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
  }
  if (/^\d{10}$/.test(trimmed)) {
    const n = Number(trimmed) * 1000;
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
  }
  // Normalize `"YYYY-MM-DD HH:MM +05"` / `"+05:00"` / `"+0500"` / `"UTC"` / `"Z"`
  const humanTz = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2})(?::?(\d{2}))?$/);
  if (humanTz) {
    const [, date, time, tzH, tzM] = humanTz;
    const normalizedTime = time!.length === 5 ? `${time}:00` : time!;
    const ms = Date.parse(`${date}T${normalizedTime}${tzH}:${tzM || "00"}`);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const humanUtc = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(?:Z|UTC)$/i);
  if (humanUtc) {
    const [, date, time] = humanUtc;
    const normalizedTime = time!.length === 5 ? `${time}:00` : time!;
    const ms = Date.parse(`${date}T${normalizedTime}Z`);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (!STRICT_ISO_DATE_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function isValidDoneWhenCondition(raw: unknown): raw is DoneWhenCondition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  switch (obj.type) {
    case "pr-merged":
    case "pr-closed":
      return (
        typeof obj.repo === "string" &&
        REPO_RE.test(obj.repo) &&
        typeof obj.number === "number" &&
        Number.isInteger(obj.number) &&
        obj.number > 0
      );
    case "release-published":
      return (
        typeof obj.repo === "string" &&
        REPO_RE.test(obj.repo) &&
        typeof obj.tag === "string" &&
        TAG_RE.test(obj.tag)
      );
    case "file-exists":
      return typeof obj.path === "string" && obj.path.trim().length > 0 && !obj.path.includes("\0");
    case "command-ok":
      return typeof obj.cmd === "string" && obj.cmd.trim().length > 0 && !obj.cmd.includes("\0");
    case "after":
      return typeof obj.at === "string" || typeof obj.at === "number";
    default:
      return false;
  }
}

/**
 * Parses CLI `--done-when` values. Each entry may be either a single condition JSON object
 * or a JSON array of condition objects. Throws a descriptive error on malformed input.
 */
export function parseDoneWhenArgs(rawArgs: string[] | undefined): DoneWhenCondition[] {
  if (!rawArgs || rawArgs.length === 0) return [];
  const out: DoneWhenCondition[] = [];
  for (const raw of rawArgs) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Invalid --done-when JSON: ${raw}`);
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (!isValidDoneWhenCondition(item)) {
        throw new Error(`Invalid doneWhen condition: ${JSON.stringify(item)}`);
      }
      if (item.type === "after" && parseTimestampMs(item.at) === null) {
        throw new Error(`Invalid 'after' timestamp in doneWhen: ${JSON.stringify(item.at)}`);
      }
      if (item.type === "command-ok" && parseAllowlistedCommand(item.cmd) === null) {
        throw new Error(`Disallowed command-ok (not in read-only allowlist): ${item.cmd}`);
      }
      out.push(item);
    }
  }
  return out;
}

/**
 * Normalizes a stored question (including legacy free-text questions that only have `id` and `text`).
 * Old free-text questions map to `kind: "info"`, `owner: "operator"`, and `doneWhen: []`.
 */
export function normalizeQuestion(raw: Partial<Question>): NormalizedQuestion {
  const kind: QuestionKind = isQuestionKind(raw.kind) ? raw.kind : "info";
  const owner: QuestionOwner = isQuestionOwner(raw.owner)
    ? raw.owner
    : kind === "coordinator-todo"
      ? "coordinator"
      : "operator";
  const topic = typeof raw.topic === "string" && raw.topic.trim() ? raw.topic.trim() : undefined;
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) && raw.createdAt > 0
    ? Math.trunc(raw.createdAt)
    : undefined;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
    ? Math.trunc(raw.updatedAt)
    : undefined;
  const parsedNotBefore = raw.notBefore !== undefined ? parseTimestampMs(raw.notBefore) : null;
  const notBefore = parsedNotBefore !== null ? parsedNotBefore : undefined;
  // Preserve every raw doneWhen element (never silently drop unrecognized/malformed conditions),
  // so evaluateDoneWhen fails safe with "unknown" instead of prematurely auto-answering.
  const doneWhen: unknown[] = Array.isArray(raw.doneWhen) ? [...raw.doneWhen] : [];

  return {
    id: String(raw.id || topic || "q"),
    text: String(raw.text || ""),
    answered: Boolean(raw.answered),
    kind,
    owner,
    ...(topic ? { topic } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(notBefore !== undefined ? { notBefore } : {}),
    doneWhen,
  };
}

export type UpsertQuestionInput = {
  id?: string;
  text: string;
  kind?: QuestionKind;
  owner?: QuestionOwner;
  topic?: string;
  notBefore?: number;
  doneWhen?: unknown[];
  createdAt?: number;
  updatedAt?: number;
};

/**
 * Inserts or replaces a question in `questions`.
 * When `topic` is set, replaces any existing open question with the same `topic` (or same `id`),
 * preserving the earliest `createdAt` and updating `updatedAt`.
 */
export function upsertQuestion(
  questions: Question[],
  input: UpsertQuestionInput,
  now = Date.now(),
): { questions: Question[]; entry: Question; replacedCount: number } {
  const topic = typeof input.topic === "string" && input.topic.trim() ? input.topic.trim() : undefined;
  const id = (input.id && input.id.trim()) || topic || "";
  if (!id) throw new Error("upsertQuestion requires id or topic");

  const matches = (q: Question): boolean => {
    if (q.answered) return false;
    if (topic && typeof q.topic === "string" && q.topic.trim() === topic) return true;
    return q.id === id;
  };

  const existing = questions.filter(matches);
  const kept = questions.filter((q) => !matches(q));
  const earliestCreated = existing.reduce<number | undefined>((min, q) => {
    const ts = typeof q.createdAt === "number" && Number.isFinite(q.createdAt) && q.createdAt > 0 ? q.createdAt : undefined;
    if (ts === undefined) return min;
    return min === undefined ? ts : Math.min(min, ts);
  }, undefined);

  const kind: QuestionKind = input.kind ?? "info";
  const owner: QuestionOwner = input.owner ?? (kind === "coordinator-todo" ? "coordinator" : "operator");
  const createdAt = input.createdAt ?? earliestCreated ?? now;
  const updatedAt = input.updatedAt ?? now;

  const entry: Question = {
    id,
    text: input.text,
    answered: false,
    kind,
    owner,
    ...(topic ? { topic } : {}),
    createdAt,
    updatedAt,
    ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}),
    ...(input.doneWhen && input.doneWhen.length > 0 ? { doneWhen: input.doneWhen } : {}),
  };

  return { questions: [...kept, entry], entry, replacedCount: existing.length };
}

/** True when a question is open and past its `notBefore` threshold (if any). */
export function isQuestionVisible(raw: Partial<Question>, now = Date.now()): boolean {
  const q = normalizeQuestion(raw);
  if (q.answered) return false;
  if (q.notBefore !== undefined && now < q.notBefore) return false;
  return true;
}

/**
 * True when an item has no update for more than 3 days AND has no `doneWhen` conditions.
 * Legacy questions without `createdAt`/`updatedAt` are not marked stale (age is unknown).
 */
export function isQuestionStale(raw: Partial<Question>, now = Date.now()): boolean {
  const q = normalizeQuestion(raw);
  if (q.answered) return false;
  if (q.doneWhen.length > 0) return false;
  const refTs = q.updatedAt ?? q.createdAt;
  if (refTs === undefined) return false;
  return now - refTs > STALE_AFTER_MS;
}

/** Compact human age string (`0m`, `12m`, `5h`, `4d`), or `""` when no timestamp is recorded. */
export function formatQuestionAge(raw: Partial<Question>, now = Date.now()): string {
  const q = normalizeQuestion(raw);
  const refTs = q.updatedAt ?? q.createdAt;
  if (refTs === undefined) return "";
  const elapsedMs = Math.max(0, now - refTs);
  const mins = Math.floor(elapsedMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export type AllowlistedCommand =
  | { kind: "exec"; bin: string; args: string[] }
  | { kind: "fs-test"; flag: "-e" | "-f" | "-d"; target: string };

/**
 * Parses `command-ok` against a strict read-only allowlist (zero shell execution, zero secrets).
 * Returns `null` for any command outside the allowlist.
 */
export function parseAllowlistedCommand(rawCmd: string): AllowlistedCommand | null {
  const cmd = String(rawCmd || "").trim();
  if (!cmd || cmd.length > 512 || SHELL_META_RE.test(cmd)) return null;
  const parts = cmd.split(/\s+/);
  const bin = parts[0];
  if (!bin) return null;

  // `node --version`, `gh --version`, `git --version`
  if (parts.length === 2 && (bin === "node" || bin === "gh" || bin === "git") && parts[1] === "--version") {
    return { kind: "exec", bin, args: ["--version"] };
  }
  // `gh auth status`
  if (parts.length === 3 && bin === "gh" && parts[1] === "auth" && parts[2] === "status") {
    return { kind: "exec", bin: "gh", args: ["auth", "status"] };
  }
  // `hc ls --json`
  if (parts.length === 3 && bin === "hc" && parts[1] === "ls" && parts[2] === "--json") {
    return { kind: "exec", bin: "hc", args: ["ls", "--json"] };
  }
  // `command -v <bin>` or `which <bin>`
  if (parts.length === 3 && bin === "command" && parts[1] === "-v" && SAFE_BIN_RE.test(parts[2] ?? "")) {
    return { kind: "exec", bin: "which", args: [parts[2]!] };
  }
  if (parts.length === 2 && bin === "which" && SAFE_BIN_RE.test(parts[1] ?? "")) {
    return { kind: "exec", bin: "which", args: [parts[1]!] };
  }
  // `test -e|-f|-d <path>`
  if (parts.length === 3 && bin === "test" && (parts[1] === "-e" || parts[1] === "-f" || parts[1] === "-d")) {
    const target = parts[2] ?? "";
    if (!target || target.includes("\0")) return null;
    return { kind: "fs-test", flag: parts[1], target };
  }
  // `git [-C <dir>] merge-base --is-ancestor <ref1> <ref2>` or `git [-C <dir>] rev-parse --verify <ref>`
  if (bin === "git") {
    let idx = 1;
    const prefix: string[] = [];
    if (parts[idx] === "-C") {
      const dir = parts[idx + 1];
      if (!dir || dir.startsWith("-")) return null;
      prefix.push("-C", expandHome(dir));
      idx += 2;
    }
    if (
      parts[idx] === "merge-base" &&
      parts[idx + 1] === "--is-ancestor" &&
      parts.length === idx + 4 &&
      SAFE_GIT_REF_RE.test(parts[idx + 2] ?? "") &&
      SAFE_GIT_REF_RE.test(parts[idx + 3] ?? "")
    ) {
      return { kind: "exec", bin: "git", args: [...prefix, "merge-base", "--is-ancestor", parts[idx + 2]!, parts[idx + 3]!] };
    }
    if (
      parts[idx] === "rev-parse" &&
      parts[idx + 1] === "--verify" &&
      parts.length === idx + 3 &&
      SAFE_GIT_REF_RE.test(parts[idx + 2] ?? "")
    ) {
      return { kind: "exec", bin: "git", args: [...prefix, "rev-parse", "--verify", parts[idx + 2]!] };
    }
  }
  return null;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export type EvalContext = {
  now: number;
  deadline: number;
  prCache: Map<string, { ok: true; state: string; mergedAt: string | null } | { ok: false; detail: string }>;
  releaseCache: Map<string, { ok: true; isDraft: boolean; tagName: string; publishedAt: string | null } | { ok: false; detail: string }>;
};

export function createEvalContext(budgetMs = DEFAULT_RECONCILE_BUDGET_MS, now = Date.now()): EvalContext {
  return {
    now,
    // Wall-clock deadline for subprocess timeouts; `ctx.now` stays logical for `after` comparisons.
    deadline: Date.now() + Math.max(0, Math.trunc(budgetMs)),
    prCache: new Map(),
    releaseCache: new Map(),
  };
}

function remainingTimeout(ctx: EvalContext): number | null {
  const left = ctx.deadline - Date.now();
  if (left <= 0) return null;
  return Math.min(PER_CONDITION_TIMEOUT_MS, Math.max(200, left));
}

function fetchPrState(repo: string, num: number, ctx: EvalContext) {
  const key = `${repo}#${num}`;
  const cached = ctx.prCache.get(key);
  if (cached) return cached;
  const timeout = remainingTimeout(ctx);
  if (timeout === null) return { ok: false as const, detail: "reconcile time budget exceeded" };
  try {
    const out = execFileSync("gh", ["pr", "view", String(num), "-R", repo, "--json", "state,mergedAt"], {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = JSON.parse(out) as { state?: unknown; mergedAt?: unknown } | null;
    if (!parsed || typeof parsed.state !== "string") {
      const res = { ok: false as const, detail: "unexpected gh pr view JSON" };
      ctx.prCache.set(key, res);
      return res;
    }
    const res = {
      ok: true as const,
      state: parsed.state.toUpperCase(),
      mergedAt: typeof parsed.mergedAt === "string" && parsed.mergedAt ? parsed.mergedAt : null,
    };
    ctx.prCache.set(key, res);
    return res;
  } catch {
    const res = { ok: false as const, detail: `gh pr view failed for ${key}` };
    ctx.prCache.set(key, res);
    return res;
  }
}

function fetchReleaseState(repo: string, tag: string, ctx: EvalContext) {
  const key = `${repo}@${tag}`;
  const cached = ctx.releaseCache.get(key);
  if (cached) return cached;
  const timeout = remainingTimeout(ctx);
  if (timeout === null) return { ok: false as const, detail: "reconcile time budget exceeded" };
  try {
    const out = execFileSync("gh", ["release", "view", tag, "-R", repo, "--json", "isDraft,tagName,publishedAt"], {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = JSON.parse(out) as { isDraft?: unknown; tagName?: unknown; publishedAt?: unknown } | null;
    if (!parsed || typeof parsed.isDraft !== "boolean") {
      const res = { ok: false as const, detail: "unexpected gh release view JSON" };
      ctx.releaseCache.set(key, res);
      return res;
    }
    const res = {
      ok: true as const,
      isDraft: parsed.isDraft,
      tagName: typeof parsed.tagName === "string" ? parsed.tagName : "",
      publishedAt: typeof parsed.publishedAt === "string" && parsed.publishedAt ? parsed.publishedAt : null,
    };
    ctx.releaseCache.set(key, res);
    return res;
  } catch {
    const res = { ok: false as const, detail: `gh release view failed for ${key}` };
    ctx.releaseCache.set(key, res);
    return res;
  }
}

/** Evaluates a single `doneWhen` condition. Always fails safe (`"unknown"`) on any unrecognized or invalid entry. */
export function evaluateCondition(cond: unknown, ctx: EvalContext): ConditionResult {
  if (!isValidDoneWhenCondition(cond)) {
    return { status: "unknown", detail: `invalid or unrecognized doneWhen condition: ${JSON.stringify(cond)}` };
  }
  switch (cond.type) {
    case "pr-merged": {
      const pr = fetchPrState(cond.repo, cond.number, ctx);
      if (!pr.ok) return { status: "unknown", detail: pr.detail };
      if (pr.state === "MERGED" || pr.mergedAt !== null) {
        return { status: "met", detail: `PR ${cond.repo}#${cond.number} merged` };
      }
      if (pr.state === "OPEN" || pr.state === "CLOSED") {
        return { status: "unmet", detail: `PR ${cond.repo}#${cond.number} is ${pr.state}` };
      }
      return { status: "unknown", detail: `PR ${cond.repo}#${cond.number} unknown state ${pr.state}` };
    }
    case "pr-closed": {
      const pr = fetchPrState(cond.repo, cond.number, ctx);
      if (!pr.ok) return { status: "unknown", detail: pr.detail };
      if (pr.state === "CLOSED" || pr.state === "MERGED") {
        return { status: "met", detail: `PR ${cond.repo}#${cond.number} ${pr.state.toLowerCase()}` };
      }
      if (pr.state === "OPEN") {
        return { status: "unmet", detail: `PR ${cond.repo}#${cond.number} is OPEN` };
      }
      return { status: "unknown", detail: `PR ${cond.repo}#${cond.number} unknown state ${pr.state}` };
    }
    case "release-published": {
      const rel = fetchReleaseState(cond.repo, cond.tag, ctx);
      if (!rel.ok) return { status: "unknown", detail: rel.detail };
      if (!rel.isDraft && (rel.tagName === cond.tag || rel.publishedAt !== null)) {
        return { status: "met", detail: `release ${cond.repo}@${cond.tag} published` };
      }
      if (rel.isDraft) {
        return { status: "unmet", detail: `release ${cond.repo}@${cond.tag} is draft` };
      }
      return { status: "unknown", detail: `release ${cond.repo}@${cond.tag} state ambiguous` };
    }
    case "file-exists": {
      try {
        const target = expandHome(cond.path.trim());
        return fs.existsSync(target)
          ? { status: "met", detail: `file exists: ${cond.path}` }
          : { status: "unmet", detail: `file missing: ${cond.path}` };
      } catch {
        return { status: "unknown", detail: `could not stat ${cond.path}` };
      }
    }
    case "command-ok": {
      const parsed = parseAllowlistedCommand(cond.cmd);
      if (!parsed) {
        return { status: "unknown", detail: `command not in read-only allowlist: ${cond.cmd}` };
      }
      if (parsed.kind === "fs-test") {
        try {
          const target = expandHome(parsed.target);
          if (!fs.existsSync(target)) return { status: "unmet", detail: `missing: ${parsed.target}` };
          const st = fs.statSync(target);
          const ok = parsed.flag === "-e" || (parsed.flag === "-f" && st.isFile()) || (parsed.flag === "-d" && st.isDirectory());
          return ok
            ? { status: "met", detail: `test ${parsed.flag} ok: ${parsed.target}` }
            : { status: "unmet", detail: `test ${parsed.flag} false: ${parsed.target}` };
        } catch {
          return { status: "unknown", detail: `test failed on ${parsed.target}` };
        }
      }
      const timeout = remainingTimeout(ctx);
      if (timeout === null) return { status: "unknown", detail: "reconcile time budget exceeded" };
      try {
        execFileSync(parsed.bin, parsed.args, {
          encoding: "utf8",
          timeout,
          stdio: ["ignore", "ignore", "ignore"],
        });
        return { status: "met", detail: `command ok: ${cond.cmd}` };
      } catch (err) {
        const status = (err as { status?: number | null } | null)?.status;
        // Exit 1 is a normal false predicate for allowlisted checks (e.g. git merge-base --is-ancestor).
        if (status === 1) return { status: "unmet", detail: `command exited 1: ${cond.cmd}` };
        return { status: "unknown", detail: `command error (${String(status ?? "exec")}): ${cond.cmd}` };
      }
    }
    case "after": {
      const ts = parseTimestampMs(cond.at);
      if (ts === null) return { status: "unknown", detail: `invalid timestamp: ${String(cond.at)}` };
      return ctx.now >= ts
        ? { status: "met", detail: `after ${new Date(ts).toISOString()}` }
        : { status: "unmet", detail: `waiting until ${new Date(ts).toISOString()}` };
    }
  }
}

/**
 * Evaluates all `doneWhen` conditions for a question.
 * Returns `allMet: true` ONLY when `doneWhen.length > 0` AND every condition evaluates `"met"`.
 * Any unrecognized, malformed, unmet, or errored condition fails safe (`allMet: false`).
 */
export function evaluateDoneWhen(
  doneWhen: readonly unknown[],
  ctx: EvalContext,
): { allMet: boolean; results: ConditionResult[]; reason: string } {
  if (!Array.isArray(doneWhen) || doneWhen.length === 0) {
    return { allMet: false, results: [], reason: "" };
  }
  const results: ConditionResult[] = [];
  for (const cond of doneWhen) {
    const res = evaluateCondition(cond, ctx);
    results.push(res);
    if (res.status !== "met") {
      return { allMet: false, results, reason: res.detail };
    }
  }
  return {
    allMet: true,
    results,
    reason: results.map((r) => r.detail).join("; "),
  };
}

export function getFleetHomeDir(): string {
  return process.env.FLEET_HOME || FLEET_HOME;
}

function isInsideDir(parentDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Rate-limit check strictly inside `FLEET_HOME` (`~/.fleet/.reconcile-questions.stamp`). */
export function checkAndTouchReconcileStamp(minIntervalMs: number, now = Date.now(), fleetHome = getFleetHomeDir()): boolean {
  if (minIntervalMs <= 0) return true;
  const stampPath = path.join(fleetHome, ".reconcile-questions.stamp");
  if (!isInsideDir(fleetHome, stampPath)) return true;
  try {
    if (fs.existsSync(stampPath)) {
      const last = Number(fs.readFileSync(stampPath, "utf8").trim());
      if (Number.isFinite(last) && now - last < minIntervalMs) {
        return false;
      }
    }
    fs.mkdirSync(fleetHome, { recursive: true });
    const tmp = `${stampPath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, `${now}\n`);
    fs.renameSync(tmp, stampPath);
  } catch {
    // Best-effort rate-limit stamp; never break reconciliation on stamp I/O error
  }
  return true;
}

export type ResolvedQuestionLogEntry = {
  at: string;
  fleetId: string;
  id: string;
  topic?: string;
  reason: string;
};

/** Appends auto-answer reasons to `~/.fleet/question-resolutions.jsonl` (strictly inside `FLEET_HOME`). */
export function appendResolutionLog(entries: ResolvedQuestionLogEntry[], fleetHome = getFleetHomeDir()): void {
  if (entries.length === 0) return;
  const logPath = path.join(fleetHome, "question-resolutions.jsonl");
  if (!isInsideDir(fleetHome, logPath)) return;
  try {
    fs.mkdirSync(fleetHome, { recursive: true });
    const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    fs.appendFileSync(logPath, lines);
  } catch {
    // Best-effort log; never abort reconciliation
  }
}
