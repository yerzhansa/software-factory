#!/usr/bin/env node
/**
 * Multi-Fleet View TUI — Herdr docked side-panel plugin.
 * Zero external dependencies (pure Node.js + ANSI).
 *
 * Reads ALL active fleets in `~/.fleet/fleets/*.json` (falling back to legacy `fleet/state.json`
 * or `FLEET_STATE_FILE`), aggregates Needs You questions, open PRs, live hc agents, Claude quota,
 * and machine health in one panel.
 *
 * Keys: q = quit, r = refresh now, j/k or Up/Down = scroll (normal and application-mode arrows).
 * Pass `--once` to render a single frame to stdout and exit.
 */

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeHcFields, decodeHcLsFor, normalizeHcStatus, parseHcJson, type HcMachine, type HcTerminalView } from "../../fleet/hc-contract.ts";
import { formatQuotaSummary, readClaudeQuota } from "../../fleet/quota.ts";
import { registryWorkspaces } from "../../fleet/resolve-workspace.ts";
import { clipToWidth } from "./term-width.ts";
import {
  FLEETS_DIR,
  LEGACY_STATE_PATH,
  formatQuestionAge,
  isQuestionStale,
  isQuestionVisible,
  listAllFleets,
  nonEmpty,
  normalizeQuestion,
  readStateUnlocked,
  reconcileQuestions,
  type FleetFile,
  type FleetState,
  type Lane,
  type Question,
  type QuestionKind,
} from "../../fleet/state.ts";

/** One row of `gh pr list --json number,title,headRefName,isDraft`, plus where it came from. */
type PrItem = { number?: number; title?: string; headRefName?: string; isDraft?: boolean; repoLabel: string };
type PrCache = { at: number; items: PrItem[]; key: string };
/** The `hc ls` fields the panel reads. Drift in any other field changes nothing. */
const TUI_READS = { fields: ["state", "address", "status", "template", "name", "agent", "where", "cwd"] } as const;
type TuiTerminal = HcTerminalView<(typeof TUI_READS.fields)[number], never>;
/** `unreadable`: hc ls entries (terminals or machines) skipped because a field the panel reads is broken. */
type HcSnapshot = {
  at: number;
  terminals: TuiTerminal[];
  machines: HcMachine[];
  blockedDetails: Record<string, string>;
  ok: boolean;
  unreadable: number;
};
type CpuTicks = { idle: number; total: number };
type MachineStats = { totalGB: number; usedGB: number; ramPct: number; cpuPct: number; load1: number; diskFreeGB: number; agentProcs: number };

export type NeedsYouQuestion = Partial<Question> & { fleetId?: string };
export type NeedsYouLane = Partial<Lane> & { fleetId?: string };
export type NeedsYouItem = {
  tag: string;
  text: string;
  kind: "question" | "hc-blocked" | "lane-blocked";
  fleetId: string;
  topic: string;
  questionKind: QuestionKind | "blocked";
  age: string;
  stale: boolean;
  address?: string;
};
export type CoordinatorItem = {
  tag: string;
  text: string;
  fleetId: string;
  id: string;
  topic: string;
  questionKind: QuestionKind;
  age: string;
  stale: boolean;
};

const ONCE = process.argv.includes("--once");
const FACTORY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKSPACES_PATHS = [
  path.join(process.env.FLEET_HOME || path.join(os.homedir(), ".fleet"), "workspaces.json"),
  path.join(FACTORY_DIR, "fleet", "workspaces.json"),
];

const R = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const WHITE = "\x1b[37m";

let scrollOffset = 0;
let prCache: PrCache = { at: 0, items: [], key: "" };
let hcCache: HcSnapshot = { at: 0, terminals: [], machines: [], blockedDetails: {}, ok: false, unreadable: 0 };
let lastQuestionReconcileAt = 0;
const QUESTION_RECONCILE_INTERVAL_MS = 60_000;
const QUESTION_RECONCILE_TUI_BUDGET_MS = 4_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let lastCpuSample: (CpuTicks & { at: number }) | null = null;
let lastCpuPct = 0;

function readCpuTicks(): CpuTicks {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function sampleCpuPct(): number {
  const now = Date.now();
  const cur = readCpuTicks();
  if (!lastCpuSample) {
    Atomics.wait(SLEEP_BUF, 0, 0, 150);
    const next = readCpuTicks();
    const dt = next.total - cur.total;
    const di = next.idle - cur.idle;
    lastCpuSample = { at: Date.now(), ...next };
    lastCpuPct = dt > 0 ? Math.max(0, Math.min(100, Math.round(((dt - di) / dt) * 100))) : 0;
    return lastCpuPct;
  }
  if (now - lastCpuSample.at < 250) return lastCpuPct;
  const dt = cur.total - lastCpuSample.total;
  const di = cur.idle - lastCpuSample.idle;
  lastCpuSample = { at: now, ...cur };
  if (dt > 0) {
    lastCpuPct = Math.max(0, Math.min(100, Math.round(((dt - di) / dt) * 100)));
  }
  return lastCpuPct;
}

function safeExec(cmd: string, timeout = 2500, cwd: string | undefined = undefined): string {
  try {
    return execSync(cmd, { encoding: "utf8", timeout, cwd, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function loadFleets(): FleetFile[] {
  if (process.env.FLEET_STATE_FILE) {
    const p = process.env.FLEET_STATE_FILE;
    const mtimeMs = fs.existsSync(p) ? fs.statSync(p).mtimeMs : Date.now();
    return [{ path: p, mtimeMs, state: readStateUnlocked(p) }];
  }
  const all = listAllFleets({ fleetsDir: FLEETS_DIR, includeLegacy: true });
  if (all.length > 0) return all;
  return [{ path: LEGACY_STATE_PATH, mtimeMs: Date.now(), state: readStateUnlocked(LEGACY_STATE_PATH) }];
}

/**
 * Rate-limited auto-reconciliation for questions with `doneWhen` conditions (at most once a minute).
 * Only invokes `reconcileQuestions` when at least one fleet actually has an open `doneWhen` item,
 * so frames with plain questions incur zero subprocess or stamp I/O.
 */
function maybeReconcileQuestions(fleets: FleetFile[], now = Date.now()): FleetFile[] {
  if (now - lastQuestionReconcileAt < QUESTION_RECONCILE_INTERVAL_MS) return fleets;
  const targets = fleets
    .filter((f) =>
      (f.state.questions || []).some((q) => !q.answered && normalizeQuestion(q).doneWhen.length > 0),
    )
    .map((f) => nonEmpty(f.path, "fleet path"));
  if (targets.length === 0) return fleets;
  lastQuestionReconcileAt = now;
  try {
    const res = reconcileQuestions(targets, {
      minIntervalMs: QUESTION_RECONCILE_INTERVAL_MS,
      budgetMs: QUESTION_RECONCILE_TUI_BUDGET_MS,
      now,
    });
    return res.resolved.length > 0 ? loadFleets() : fleets;
  } catch {
    return fleets;
  }
}

function getMachineStats(): MachineStats {
  const totalGB = os.totalmem() / 1024 ** 3;
  let usedGB = (os.totalmem() - os.freemem()) / 1024 ** 3;
  if (process.platform === "darwin") {
    const vm = safeExec("vm_stat");
    const pm = vm.match(/page size of (\d+) bytes/);
    const ps = pm ? Number(pm[1]) : 16384;
    const grab = (k: string): number => {
      const m = vm.match(new RegExp(`${k}:\\s+(\\d+)\\.`));
      return m ? Number(m[1]) * ps : 0;
    };
    const freeBytes = grab("Pages free") + grab("Pages speculative") + grab("Pages inactive");
    if (freeBytes > 0) usedGB = Math.max(0, (os.totalmem() - freeBytes) / 1024 ** 3);
  }
  const ramPct = Math.min(100, Math.round((usedGB / totalGB) * 100));
  const load1 = os.loadavg()[0] || 0;
  const cpuPct = sampleCpuPct();

  let diskFreeGB = 0;
  const df = safeExec(`df -k "${process.cwd()}"`);
  if (df) {
    const last = (df.split("\n").pop() ?? "").trim().split(/\s+/);
    diskFreeGB = Math.round(Number(last[3]) / (1024 * 1024));
  }
  const procs = safeExec("pgrep -f '(claude|codex|herdr)' | wc -l");
  const agentProcs = Number(procs) || 0;
  return { totalGB, usedGB, ramPct, cpuPct, load1, diskFreeGB, agentProcs };
}

function resolveTargetRepo(stateData: FleetState | null | undefined): { repo: string; cwd: string | null } {
  if (stateData?.targetRepo) return { repo: stateData.targetRepo, cwd: stateData.targetCwd || null };
  if (stateData?.targetCwd && fs.existsSync(stateData.targetCwd)) return { repo: "", cwd: stateData.targetCwd };
  for (const wsPath of WORKSPACES_PATHS) {
    try {
      const ws = registryWorkspaces(JSON.parse(fs.readFileSync(wsPath, "utf8")));
      const entry = stateData?.targetWorkspace ? ws[stateData.targetWorkspace] : null;
      if (entry?.githubRepo) return { repo: entry.githubRepo, cwd: entry.path || null };
      if (entry?.path && fs.existsSync(entry.path)) return { repo: "", cwd: entry.path };
    } catch {
      // ignore missing/unreadable registry
    }
  }
  return { repo: "", cwd: process.cwd() };
}

function fetchBlockedDetail(address: string): string {
  try {
    const out = execFileSync("hc", ["get", String(address), "--json"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return "";
    // Reads only `status` (for its msg): drift in any other field, or no address or state, changes nothing.
    const parsed = parseHcJson(out, decodeHcFields(["status"]));
    return normalizeHcStatus(parsed?.status).msg || "";
  } catch {
    return "";
  }
}

function getHcSnapshot(): HcSnapshot {
  const now = Date.now();
  if (now - hcCache.at < 2000) return hcCache;
  const raw = safeExec("hc ls --json", 2000);
  if (!raw) {
    hcCache = { at: now, terminals: [], machines: [], blockedDetails: {}, ok: false, unreadable: 0 };
    return hcCache;
  }
  try {
    // A wholly unusable reply (not JSON, wrong top-level shape) is "hc unavailable", as a parse error always was.
    // PR §5 #6: for JSON with a wrong top-level shape, the old code showed an empty agent list with no warning.
    // One entry with a broken field the panel reads is skipped and counted; the others are still shown.
    const parsed = parseHcJson(raw, (value) => decodeHcLsFor(value, TUI_READS));
    if (parsed === null) throw new Error("hc ls --json broke the contract");
    const terminals = parsed.terminals;
    const blockedDetails: Record<string, string> = {};
    for (const t of terminals) {
      if (t?.state !== "finished" && t?.address && normalizeHcStatus(t.status).state === "blocked") {
        const msg = fetchBlockedDetail(t.address);
        if (msg) blockedDetails[t.address] = msg;
      }
    }
    hcCache = {
      at: now,
      terminals,
      machines: parsed.machines,
      blockedDetails,
      ok: true,
      unreadable: parsed.bad.length + parsed.badMachines,
    };
  } catch {
    hcCache = { at: now, terminals: [], machines: [], blockedDetails: {}, ok: false, unreadable: 0 };
  }
  return hcCache;
}

/**
 * Deduplicates open questions by `(fleetId, topic || id)` keeping the most recently updated entry,
 * so each topic renders as at most one line per fleet.
 */
function dedupByTopic(openQs: NeedsYouQuestion[], owner: "operator" | "coordinator", now: number): { fleetId: string; raw: NeedsYouQuestion }[] {
  const byKey = new Map<string, { fleetId: string; raw: NeedsYouQuestion; ts: number }>();
  const order: string[] = [];
  for (const raw of openQs) {
    const norm = normalizeQuestion(raw);
    if (norm.owner !== owner) continue;
    if (!isQuestionVisible(raw, now)) continue;
    const fleetId = String(raw.fleetId || "default");
    const topicKey = `${fleetId}::${norm.topic || norm.id}`;
    const ts = norm.updatedAt ?? norm.createdAt ?? 0;
    const prev = byKey.get(topicKey);
    if (!prev) {
      order.push(topicKey);
      byKey.set(topicKey, { fleetId, raw, ts });
    } else if (ts >= prev.ts) {
      byKey.set(topicKey, { fleetId, raw, ts });
    }
  }
  return order.map((k) => {
    const hit = byKey.get(k)!;
    return { fleetId: hit.fleetId, raw: hit.raw };
  });
}

/**
 * Aggregates everything needing operator input across open `owner=operator` questions past
 * `notBefore`, live blocked `hc` terminals (matching Herdr's sidebar "Needs you"), and blocked
 * fleet lanes without duplicates.
 */
export function collectNeedsYouItems({
  openQs = [],
  allLanes = [],
  hcAgents = [],
  blockedDetails = {},
  now = Date.now(),
}: {
  openQs?: NeedsYouQuestion[];
  allLanes?: NeedsYouLane[];
  hcAgents?: TuiTerminal[];
  blockedDetails?: Record<string, string>;
  now?: number;
} = {}): NeedsYouItem[] {
  const items: NeedsYouItem[] = [];
  const coveredTerminals = new Set<string>();
  const coveredLaneKeys = new Set<string>();
  const visibleOpQs = dedupByTopic(openQs, "operator", now);

  for (const { fleetId, raw } of visibleOpQs) {
    const norm = normalizeQuestion(raw);
    const topic = norm.topic || norm.id;
    items.push({
      tag: `${fleetId}:${norm.id}`,
      text: norm.text,
      kind: "question",
      fleetId,
      topic,
      questionKind: norm.kind,
      age: formatQuestionAge(raw, now),
      stale: isQuestionStale(raw, now),
    });
    if (fleetId && norm.id) coveredLaneKeys.add(`${fleetId}:${norm.id}`);
  }

  for (const a of hcAgents) {
    if (!a || a.state === "finished") continue;
    const norm = normalizeHcStatus(a.status);
    if (norm.state !== "blocked") continue;
    const addr = String(a.address || "");
    if (addr && visibleOpQs.some(({ raw }) => String(raw.text || "").includes(addr))) {
      coveredTerminals.add(addr);
      continue;
    }
    const label = a.name || a.template || a.agent || "agent";
    const detail = norm.msg || blockedDetails[addr] || "";
    const text = detail ? `${label} (${detail})` : `${label} needs input`;
    items.push({
      tag: `hc:${addr || label}`,
      text,
      kind: "hc-blocked",
      fleetId: "hc",
      topic: addr || label,
      questionKind: "blocked",
      age: "",
      stale: false,
      ...(addr ? { address: addr } : {}),
    });
    if (addr) coveredTerminals.add(addr);
  }

  for (const l of allLanes) {
    if (!l || l.status !== "blocked") continue;
    const fleetId = String(l.fleetId || "default");
    const laneId = String(l.id || "lane");
    const laneKey = `${fleetId}:${laneId}`;
    if (coveredLaneKeys.has(laneKey)) continue;
    if (l.terminal && coveredTerminals.has(String(l.terminal))) continue;
    const text = [l.title, l.note].filter(Boolean).join(" — ") || "blocked";
    items.push({
      tag: laneKey,
      text,
      kind: "lane-blocked",
      fleetId,
      topic: laneId,
      questionKind: "blocked",
      age: formatQuestionAge({ updatedAt: l.updatedAt }, now),
      stale: false,
    });
    coveredLaneKeys.add(laneKey);
  }

  return items;
}

/** Collects `owner=coordinator` items past `notBefore`, deduplicated to one line per topic per fleet. */
export function collectCoordinatorItems({
  openQs = [],
  now = Date.now(),
}: {
  openQs?: NeedsYouQuestion[];
  now?: number;
} = {}): CoordinatorItem[] {
  return dedupByTopic(openQs, "coordinator", now).map(({ fleetId, raw }) => {
    const norm = normalizeQuestion(raw);
    const topic = norm.topic || norm.id;
    return {
      tag: `${fleetId}:${norm.id}`,
      text: norm.text,
      fleetId,
      id: norm.id,
      topic,
      questionKind: norm.kind,
      age: formatQuestionAge(raw, now),
      stale: isQuestionStale(raw, now),
    };
  });
}

function formatMetaBadge(kind: string, age: string, stale: boolean): string {
  const parts = [kind];
  if (age) parts.push(age);
  if (stale) parts.push("stale?");
  const color = stale ? YELLOW : DIM;
  return `${color}[${parts.join(" ")}]${R}`;
}

function renderGroupedItems<T extends { fleetId: string; topic: string; text: string; questionKind: string; age: string; stale: boolean; kind?: string; address?: string }>(
  items: T[],
  bullet: string,
  maxItems: number,
): string[] {
  const sliced = items.slice(0, maxItems);
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const item of sliced) {
    const list = groups.get(item.fleetId);
    if (list) list.push(item);
    else {
      order.push(item.fleetId);
      groups.set(item.fleetId, [item]);
    }
  }
  const out: string[] = [];
  for (const fleetId of order) {
    out.push(`  ${BOLD}${fleetId}${R}`);
    for (const item of groups.get(fleetId)!) {
      const badge = formatMetaBadge(item.questionKind, item.age, item.stale);
      if (item.kind === "hc-blocked") {
        const addrSuffix = item.address ? ` ${DIM}[hc:${item.address}]${R}` : "";
        out.push(`   ${bullet} ${badge} ${item.text}${addrSuffix}`);
      } else {
        out.push(`   ${bullet} ${badge} ${BOLD}${item.topic}:${R} ${item.text}`);
      }
    }
  }
  return out;
}

function getOpenPRs(fleets: FleetFile[]): PrCache {
  const codeTargets: { repo: string; cwd: string | null }[] = [];
  const seen = new Set<string>();
  for (const { state } of fleets) {
    if (state.kind === "local") continue;
    const t = resolveTargetRepo(state);
    const k = t.repo || t.cwd || "";
    if (!k || seen.has(k)) continue;
    seen.add(k);
    codeTargets.push(t);
  }
  const key = codeTargets.map((t) => t.repo || t.cwd).join("|");
  const now = Date.now();
  if (now - prCache.at < 30_000 && prCache.key === key) return prCache;

  const items: PrItem[] = [];
  for (const target of codeTargets.slice(0, 3)) {
    let raw = "";
    if (target.repo) {
      raw = safeExec(`gh pr list -R "${target.repo}" --limit 5 --json number,title,headRefName,isDraft`, 4000);
    } else if (target.cwd && fs.existsSync(target.cwd)) {
      raw = safeExec("gh pr list --limit 5 --json number,title,headRefName,isDraft", 4000, target.cwd);
    }
    try {
      // gh output, not hc: iterated as before; a non-iterable payload throws and is ignored below.
      const parsed = (raw ? JSON.parse(raw) : []) as Iterable<Omit<PrItem, "repoLabel">>;
      for (const pr of parsed) {
        items.push({ ...pr, repoLabel: (target.repo ? target.repo.split("/").pop() : path.basename(target.cwd ?? "")) ?? "" });
      }
    } catch {
      // ignore
    }
  }
  prCache = { at: now, items, key };
  return prCache;
}

function bar(pct: number, width: number, color: string): string {
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return `${color}${"█".repeat(filled)}${DIM}${"░".repeat(width - filled)}${R}`;
}

function rule(title: string, width: number, right = ""): string {
  const cleanRight = right ? ` ${right}` : "";
  const left = `${BOLD}${CYAN}${title}${R} `;
  const used = title.length + 1 + cleanRight.length;
  const dashes = Math.max(2, width - used);
  return `${left}${DIM}${"─".repeat(dashes)}${cleanRight}${R}`;
}

function trunc(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, Math.max(1, max - 1)) + "…";
}

function statusBadge(st: string | null | undefined): string {
  switch (st) {
    case "done": return `${GREEN}✓ done${R}`;
    case "running":
    case "working": return `${YELLOW}▶ running${R}`;
    case "verifying": return `${CYAN}◎ verifying${R}`;
    case "blocked": return `${RED}⏸ blocked${R}`;
    case "stale": return `${DIM}◌ stale${R}`;
    case "failed": return `${RED}✗ failed${R}`;
    case "error": return `${RED}✗ error${R}`;
    case "idle": return `${DIM}○ idle${R}`;
    default: return `${DIM}○ queued${R}`;
  }
}

function renderLines(width: number): string[] {
  const now = Date.now();
  const fleets = maybeReconcileQuestions(loadFleets(), now);
  const latestMtime = Math.max(...fleets.map((f) => f.mtimeMs), now);
  const allLanes = fleets.flatMap((f) => (f.state.lanes || []).map((l) => ({ ...l, fleetId: f.state.fleetId })));
  const openQs = fleets.flatMap((f) =>
    (f.state.questions || []).filter((q) => !q.answered).map((q) => ({ ...q, fleetId: f.state.fleetId })),
  );
  const answered = fleets.reduce(
    (acc, f) => acc + Number(f.state.answeredCount || 0) + (f.state.questions || []).filter((q) => q.answered).length,
    0,
  );
  const stats = getMachineStats();
  const prs = getOpenPRs(fleets);
  const hcSnap = getHcSnapshot();
  const quotaStr = formatQuotaSummary(readClaudeQuota());

  const hcAgents = hcSnap.terminals.filter(
    (t) =>
      t.template ||
      t.name ||
      t.status ||
      ["claude", "claude-code", "codex", "pi"].includes(String(t.agent || "").toLowerCase()),
  );
  const hcShells = Math.max(0, hcSnap.terminals.length - hcAgents.length);
  const connectedMachines = hcSnap.machines.filter((m) => m.state === "connected").map((m) => m.name);

  const active = allLanes.filter((l) => ["running", "working", "verifying"].includes(l.status ?? "")).length;
  const queued = allLanes.filter((l) => l.status === "queued").length;
  const done = allLanes.filter((l) => l.status === "done").length;

  const needsYou = collectNeedsYouItems({
    openQs,
    allLanes,
    hcAgents,
    blockedDetails: hcSnap.blockedDetails || {},
    now,
  });
  const coordinatorItems = collectCoordinatorItems({ openQs, now });

  const lines: string[] = [];
  lines.push(`${BOLD}${WHITE}♦ MULTI-FLEET${R} ${CYAN}${fleets.length} fleet(s)${R}   ${active > 0 ? `${GREEN}● ${active} active${R}` : `${DIM}○ idle${R}`} · ${YELLOW}${queued} queued${R} · ${CYAN}${done} done${R}`);
  if (quotaStr) lines.push(`${DIM}quota: ${quotaStr}${R}`);
  lines.push("");

  lines.push(rule("NEEDS YOU", width, `${needsYou.length} open · ${answered} answered`));
  if (needsYou.length === 0) {
    lines.push(`  ${GREEN}✓ Nothing needs you${R}`);
  } else {
    lines.push(...renderGroupedItems(needsYou, `${RED}!${R}`, 10));
  }
  lines.push("");

  lines.push(rule("COORDINATOR", width, `${coordinatorItems.length} open`));
  if (coordinatorItems.length === 0) {
    lines.push(`  ${DIM}✓ No coordinator to-dos${R}`);
  } else {
    lines.push(...renderGroupedItems(coordinatorItems, `${CYAN}•${R}`, 8));
  }
  lines.push("");

  lines.push(rule("FLEETS", width, `${fleets.length} tracked`));
  for (const { state } of fleets) {
    const fLanes = state.lanes || [];
    const fActive = fLanes.filter((l) => ["running", "working", "verifying"].includes(l.status ?? "")).length;
    const fDone = fLanes.filter((l) => l.status === "done").length;
    const kindBadge = state.kind === "local" ? `${DIM}[local]${R}` : `${CYAN}[code]${R}`;
    const ms = state.milestone ? ` · ${trunc(state.milestone, 24)}` : "";
    lines.push(`  ${BOLD}${state.fleetId || state.targetWorkspace || "default"}${R} ${kindBadge} ${GREEN}${fActive}▶${R} ${DIM}${fDone}/${fLanes.length} done${ms}${R}`);
    for (const l of fLanes.filter((x) => x.status !== "done").slice(0, 4)) {
      const note = l.note ? ` ${DIM}${trunc(l.note, Math.max(8, width - 44))}${R}` : "";
      lines.push(`    ${BOLD}${l.id}${R} ${trunc(String(l.title || ""), 20)} ${statusBadge(l.status)}${note}`);
    }
  }
  lines.push("");

  lines.push(rule("PULL REQUESTS", width, `${prs.items.length} open`));
  if (prs.items.length === 0) {
    lines.push(`  ${DIM}no open PRs${R}`);
  } else {
    for (const pr of prs.items.slice(0, 8)) {
      const draftTag = pr.isDraft ? `${DIM}[draft] ${R}` : "";
      lines.push(`  ${CYAN}#${pr.number}${R} ${DIM}${pr.repoLabel}${R} ${draftTag}${trunc(pr.title || "", Math.max(12, width - 26))}`);
    }
  }
  lines.push("");

  const remoteTag = connectedMachines.length > 0 ? ` · remote: ${connectedMachines.join(",")}` : "";
  lines.push(rule("HC AGENTS", width, `${hcAgents.length} live · ${hcShells} shells${remoteTag}`));
  if (hcSnap.unreadable > 0) {
    lines.push(`  ${YELLOW}${hcSnap.unreadable} unreadable hc ls ${hcSnap.unreadable === 1 ? "entry" : "entries"} skipped${R}`);
  }
  if (!hcSnap.ok) {
    lines.push(`  ${DIM}hc unavailable${R}`);
  } else if (hcAgents.length === 0) {
    lines.push(`  ${DIM}No active hc agents (${hcShells} idle shells${remoteTag})${R}`);
  } else {
    for (const a of hcAgents.slice(0, 10)) {
      const label = a.name || a.template || a.agent || "agent";
      const where = a.where || path.basename(a.cwd || "");
      const st = normalizeHcStatus(a.status).state || (a.state === "live" ? "running" : "done");
      lines.push(`  ${BOLD}${CYAN}${a.address}${R} ${trunc(String(label), 18)} ${statusBadge(st)} ${DIM}${trunc(where, Math.max(8, width - 42))}${R}`);
    }
  }
  lines.push("");

  const barW = Math.max(10, Math.min(34, width - 28));
  const ramColor = stats.ramPct >= 95 ? RED : stats.ramPct >= 80 ? YELLOW : GREEN;
  const cpuColor = stats.cpuPct >= 85 ? RED : stats.cpuPct >= 60 ? YELLOW : GREEN;
  const machineMeta = width >= 58
    ? `CPU ${stats.cpuPct}% · load ${stats.load1.toFixed(1)} · RAM ${stats.ramPct}% · Disk ${stats.diskFreeGB}G free`
    : `CPU ${stats.cpuPct}% · RAM ${stats.ramPct}% · Disk ${stats.diskFreeGB}G free`;
  lines.push(rule("MACHINE", width, machineMeta));
  lines.push(`  CPU ${bar(stats.cpuPct, barW, cpuColor)} ${String(stats.cpuPct).padStart(3)}% ${DIM}load ${stats.load1.toFixed(1)}${R}`);
  lines.push(`  RAM ${bar(stats.ramPct, barW, ramColor)} ${stats.usedGB.toFixed(1)}/${stats.totalGB.toFixed(0)} GB`);
  lines.push(`  ${DIM}agent processes: ${stats.agentProcs} · hc terminals: ${hcSnap.terminals.length}${remoteTag}${R}`);

  const ageSec = Math.max(0, Math.round((Date.now() - latestMtime) / 1000));
  const ageStr = ageSec < 60 ? `${ageSec}s ago` : `${Math.round(ageSec / 60)}m ago`;
  lines.push("");
  // The age goes first, so a clip in a narrow pane cuts the long path, not the age.
  lines.push(`${DIM}updated ${ageStr} · ${FLEETS_DIR}${R}`);
  lines.push(`${DIM}q quit · r refresh · j/k scroll${R}`);
  return lines;
}

/**
 * The lines one frame shows in a pane `columns` wide and `rows` high (`rows` null: every line, as `--once` prints).
 * A line wider than the pane wraps, and the extra rows push the top of the frame off the screen. So every line is
 * cleaned and clipped to the pane (keeping the 1-column margin), even when the layout is wider (panes under 45
 * columns). `offset` is the scroll position, clamped to the frame; the clamped value comes back too.
 */
export function frameLines(columns: number, rows: number | null, offset: number): { lines: string[]; offset: number } {
  const width = Math.max(44, columns - 1);
  const clip = Math.max(1, columns - 1);
  const lines = renderLines(width).map((line) => clipToWidth(line, clip));
  if (rows === null) return { lines, offset: 0 };
  const maxScroll = Math.max(0, lines.length - rows);
  const clamped = Math.max(0, Math.min(offset, maxScroll));
  return { lines: lines.slice(clamped, clamped + rows), offset: clamped };
}

function draw(): void {
  const columns = process.stdout.columns || 78;
  if (ONCE) {
    process.stdout.write(frameLines(columns, null, 0).lines.join("\n") + "\n");
    return;
  }
  const frame = frameLines(columns, process.stdout.rows || 40, scrollOffset);
  scrollOffset = frame.offset;
  process.stdout.write("\x1b[2J\x1b[H" + frame.lines.join("\n"));
}

export type KeyAction = "quit" | "refresh" | "down" | "up" | null;

/**
 * What one stdin chunk does. Up/Down come as `ESC [ A`/`ESC [ B` (normal cursor mode) or as `ESC O A`/`ESC O B`
 * (application cursor mode, which some panes switch on).
 */
export function keyAction(key: string): KeyAction {
  switch (key) {
    case "q":
    case "\u0003": return "quit";
    case "r": return "refresh";
    case "j":
    case "\x1b[B":
    case "\x1bOB": return "down";
    case "k":
    case "\x1b[A":
    case "\x1bOA": return "up";
    default: return null;
  }
}

function runCli(): void {
  if (ONCE) {
    draw();
    process.exit(0);
  }

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key: string) => {
      const action = keyAction(key);
      if (action === "quit") cleanup();
      else if (action === "refresh") {
        prCache.at = 0;
        hcCache.at = 0;
        draw();
      } else if (action === "down") {
        scrollOffset += 1;
        draw();
      } else if (action === "up") {
        scrollOffset = Math.max(0, scrollOffset - 1);
        draw();
      }
    });
  }

  function cleanup(): void {
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.exit(0);
  }

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.stdout.on("resize", draw);

  draw();
  setInterval(draw, 2000);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
