#!/usr/bin/env node
/**
 * Atomic, cross-process locked Multi-Fleet state store (`~/.fleet/fleets/<fleet-id>.json`).
 *
 * Formally verified by:
 *   - `verification/factory-control-plane/StateStore.tla` (serialized RMW, no lost updates)
 *   - `verification/factory-control-plane/MultiFleetStore.tla` (independent per-fleet locks + lock-inside-reconcile)
 *   - `verification/factory-control-plane/VerificationGateAndMessaging.tla` (SHA-stamped gates, no premature ready)
 *
 * Usage:
 *   node fleet/state.ts [--fleet <id>] set-target --workspace <id> [--kind code|local] [--repo owner/repo] [--cwd <dir>] [--milestone "<text>"] [--coordinator <hc-id>]
 *   node fleet/state.ts [--fleet <id>] set-orch   --status working|idle [--model "Opus 5.5 high"] [--pane <hc-id>]
 *   node fleet/state.ts [--fleet <id>] set-lane   --id <id> --title "<title>" --status queued|running|verifying|blocked|failed|stale|done [--note "<note>"] [--terminal <hc-id>]
 *   node fleet/state.ts [--fleet <id>] remove-lane --id <id>
 *   node fleet/state.ts [--fleet <id>] set-gate   --gate <name> --status pass|fail|skipped --sha <headSha> [--report <path>] [--note "<text>"]
 *   node fleet/state.ts [--fleet <id>] carry-gate --gate <name> --to <headSha> --reason "<why untouched>" [--from <prevSha>]
 *   node fleet/state.ts [--fleet <id>] check-ready --sha <headSha> [--ui] [--models] [--no-e2e] [--no-formal]
 *   node fleet/state.ts [--fleet <id>] ask        --id <id> --text "<question>"
 *   node fleet/state.ts [--fleet <id>] answer     --id <id>
 *   node fleet/state.ts [--fleet <id>] set-cron   --name "<name>" --schedule "<cron>" --status active|paused
 *   node fleet/state.ts [--fleet <id>] clear-crons
 *   node fleet/state.ts [--fleet <id>] reconcile  (syncs running lanes against live `hc ls --json` INSIDE the fleet lock)
 *   node fleet/state.ts [--fleet <id>] show
 *   node fleet/state.ts list
 *   node fleet/state.ts archive --fleet <id>
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decodeHcLsFor, parseHcOutput, type HcTerminalView } from "./hc-contract.ts";
import { FLEET_HOME, resolveWorkspace, slugifyId } from "./resolve-workspace.ts";

/** A string that is known not to be empty (made only by `nonEmpty` / `isNonEmpty`). */
export type NonEmpty<T extends string = string> = T & { readonly __nonEmpty: true };

/** A fleet state file path. Never "": an empty path used to fall back to some other fleet's file. */
export type StatePath = NonEmpty;

/** False for "" and for anything that is not a string at run time (null from an untyped JS caller). */
export function isNonEmpty<T extends string>(value: T | null | undefined): value is NonEmpty<T> {
  return typeof value === "string" && value.length > 0;
}

/** Returns `value` as NonEmpty, or throws when it is "" (or not a string at run time). */
export function nonEmpty<T extends string>(value: T, what = "value"): NonEmpty<T> {
  if (!isNonEmpty(value)) {
    throw new TypeError(`${what} must be a non-empty string, got ${JSON.stringify(value)}`);
  }
  return value;
}

export type LaneStatus = "queued" | "running" | "working" | "verifying" | "blocked" | "failed" | "stale" | "done" | (string & {});

export type Lane = {
  id: string;
  title?: string;
  status?: LaneStatus;
  note?: string;
  terminal?: string;
  updatedAt?: number;
  [extra: string]: unknown;
};

export type Gate = {
  status: string;
  sha?: string;
  report?: string;
  note?: string;
  carriedFrom?: string;
  carryReason?: string;
  updatedAt?: number;
};

export type Question = { id: string; text: string; answered?: boolean; [extra: string]: unknown };
export type Cron = { name: string; schedule: string; status?: string };

export type FleetState = {
  fleetId: string;
  kind: string;
  targetWorkspace: string;
  targetRepo: string;
  targetCwd: string;
  milestone: string;
  coordinatorPane: string;
  orchestrator: { pane: string; status: string; model: string };
  lanes: Lane[];
  gates: Record<string, Gate>;
  questions: Question[];
  answeredCount: number;
  crons: Cron[];
  updatedAt: number;
  [extra: string]: unknown;
};

export type FleetFile = { path: string; mtimeMs: number; state: FleetState };

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const LEGACY_STATE_PATH: StatePath = nonEmpty(path.join(FACTORY, "fleet", "state.json"), "LEGACY_STATE_PATH");
export const FLEETS_DIR = path.join(FLEET_HOME, "fleets");
export const ARCHIVE_DIR = path.join(FLEET_HOME, "archive");

// Backward-compatible export for existing scripts/tests
export const DEFAULT_STATE_PATH = LEGACY_STATE_PATH;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function fleetFilePath(fleetId: string): StatePath {
  return nonEmpty(path.join(FLEETS_DIR, `${slugifyId(fleetId)}.json`), "fleet file path");
}

/** Never returns "": each empty input (path, FLEET_STATE_FILE, fleet id, FLEET_ID) falls through, and so does a null path. */
export function resolveStatePath(explicitPath: string | null = "", { fleetId = "" }: { fleetId?: string } = {}): StatePath {
  if (isNonEmpty(explicitPath)) return explicitPath;
  const envFile = process.env.FLEET_STATE_FILE ?? "";
  if (isNonEmpty(envFile)) return envFile;
  const chosenId = fleetId || process.env.FLEET_ID || "";
  if (chosenId) return fleetFilePath(chosenId);
  try {
    const ws = resolveWorkspace({ cwd: process.cwd() });
    if (ws?.id && ws.id !== "software-factory") {
      return fleetFilePath(ws.id);
    }
  } catch {
    // fallback below
  }
  return DEFAULT_STATE_PATH;
}

export function defaultState(fleetId = ""): FleetState {
  return {
    fleetId: fleetId || "",
    kind: "code",
    targetWorkspace: "",
    targetRepo: "",
    targetCwd: "",
    milestone: "",
    coordinatorPane: "",
    orchestrator: { pane: "main", status: "idle", model: "Opus 5.5 high" },
    lanes: [],
    gates: {},
    questions: [],
    answeredCount: 0,
    crons: [],
    updatedAt: 0,
  };
}

/**
 * Cross-process atomic lock using POSIX mkdir with stale-lock recovery.
 * Guarantees serialized read-modify-write across concurrent Node processes.
 */
export function withFileLock<T>(
  lockDir: string,
  fn: () => T,
  { timeoutMs = 15_000, staleMs = 30_000 }: { timeoutMs?: number; staleMs?: number } = {},
): T {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      try {
        fs.writeFileSync(path.join(lockDir, "owner"), `${process.pid}\n${Date.now()}\n`);
      } catch {
        // best-effort owner metadata
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(10);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for lock ${lockDir} after ${timeoutMs}ms`);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * Reads a fleet state file without the lock. A missing or unreadable file gives
 * defaultState(). The file is this factory's own output, so a parsed object is
 * trusted as FleetState (with array/object fields defaulted, as before).
 */
export function readStateUnlocked(statePath: string = resolveStatePath()): FleetState {
  const inferredId = path.basename(statePath, ".json");
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<FleetState> | null;
    return {
      ...defaultState(inferredId),
      ...parsed,
      fleetId: parsed?.fleetId || parsed?.targetWorkspace || inferredId,
      lanes: Array.isArray(parsed?.lanes) ? parsed.lanes : [],
      gates: parsed?.gates && typeof parsed.gates === "object" ? parsed.gates : {},
      questions: Array.isArray(parsed?.questions) ? parsed.questions : [],
      crons: Array.isArray(parsed?.crons) ? parsed.crons : [],
    };
  } catch {
    return defaultState(inferredId);
  }
}

function writeStateUnlocked(state: FleetState, statePath: StatePath): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  state.updatedAt = Date.now();
  const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, statePath);
}

/**
 * Atomically reads, mutates, and replaces a fleet state file under its exclusive lock.
 * `statePath` omitted (undefined or null) means resolveStatePath(). An empty string is
 * rejected with a TypeError before any lock or write (NonEmpty guard).
 */
export function updateStateFile(mutator: (state: FleetState) => void, statePath?: StatePath | null): FleetState {
  const targetPath = statePath === undefined || statePath === null ? resolveStatePath() : nonEmpty(statePath, "updateStateFile statePath");
  const lockDir = `${targetPath}.lock`;
  return withFileLock(lockDir, () => {
    const state = readStateUnlocked(targetPath);
    mutator(state);
    writeStateUnlocked(state, targetPath);
    return state;
  });
}

export function listAllFleets({ fleetsDir = FLEETS_DIR, includeLegacy = true }: { fleetsDir?: string; includeLegacy?: boolean } = {}): FleetFile[] {
  const out: FleetFile[] = [];
  if (fs.existsSync(fleetsDir)) {
    for (const file of fs.readdirSync(fleetsDir).sort()) {
      if (!file.endsWith(".json")) continue;
      const fullPath = path.join(fleetsDir, file);
      const st = fs.statSync(fullPath);
      out.push({ path: fullPath, mtimeMs: st.mtimeMs, state: readStateUnlocked(fullPath) });
    }
  }
  if (out.length === 0 && includeLegacy && fs.existsSync(LEGACY_STATE_PATH)) {
    const st = fs.statSync(LEGACY_STATE_PATH);
    out.push({ path: LEGACY_STATE_PATH, mtimeMs: st.mtimeMs, state: readStateUnlocked(LEGACY_STATE_PATH) });
  }
  return out;
}

/** The `hc ls` fields reconcile reads. Drift in any other field changes nothing. */
const RECONCILE_READS = { fields: ["state", "address", "name"] } as const;
export type LiveTerminal = HcTerminalView<(typeof RECONCILE_READS.fields)[number], never>;

/**
 * Live terminals for reconcile. `terminals` is null when nothing may be reconciled:
 *   - hc not runnable (missing, non-zero exit, timeout): hcError null, as before;
 *   - the reply is unusable, or ONE entry breaks a field reconcile reads: hcError
 *     says why. A skipped entry could be a live lane, so no lane is marked stale.
 */
export type LiveHcSnapshot = { terminals: LiveTerminal[] | null; hcError: string | null };

function fetchLiveHcTerminals(): LiveHcSnapshot {
  let raw: string;
  try {
    raw = execFileSync("hc", ["ls", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  } catch {
    return { terminals: null, hcError: null };
  }
  const ls = parseHcOutput(raw, (value) => decodeHcLsFor(value, RECONCILE_READS));
  if (!ls.ok) return { terminals: null, hcError: `hc ls --json contract violation: ${ls.error}` };
  const [bad] = ls.value.bad;
  if (bad) return { terminals: null, hcError: `hc ls --json contract violation: ${bad.error}` };
  return { terminals: ls.value.terminals, hcError: null };
}

/**
 * Reconciles running/verifying lanes against live `hc ls --json`.
 * Acquires the fleet lock FIRST, then takes the `hc` snapshot INSIDE the lock
 * (proving ReconcileNeverKillsLiveLane in MultiFleetStore.tla).
 */
export function reconcileFleet(
  statePath: StatePath = resolveStatePath(),
  { getLiveTerminals = fetchLiveHcTerminals }: { getLiveTerminals?: () => LiveHcSnapshot } = {},
): { state: FleetState; reconciled: string[]; hcError: string | null } {
  const changed: string[] = [];
  let hcError: string | null = null;
  const state = updateStateFile((s) => {
    const snapshot = getLiveTerminals();
    hcError = snapshot.hcError;
    const liveTerms = snapshot.terminals;
    if (!Array.isArray(liveTerms)) return;
    const snapTs = Date.now();
    const liveIds = new Set<string>();
    for (const t of liveTerms) {
      if (!t || t.state === "finished") continue;
      if (t.address) liveIds.add(String(t.address));
      if (t.name) liveIds.add(String(t.name));
    }
    for (const lane of s.lanes) {
      if (!["running", "working", "verifying"].includes(lane.status ?? "")) continue;
      const laneTs = Number(lane.updatedAt || 0);
      if (laneTs > snapTs) continue; // Timestamp fence
      const isLive =
        liveIds.has(String(lane.id)) ||
        (lane.terminal && liveIds.has(String(lane.terminal)));
      if (!isLive) {
        lane.status = "stale";
        lane.note = lane.note ? `${lane.note} (reconciled: hc terminal gone)` : "reconciled: hc terminal gone";
        lane.updatedAt = snapTs;
        changed.push(lane.id);
      }
    }
  }, statePath);
  return { state, reconciled: changed, hcError };
}

/**
 * Carries forward an already-passing gate from `prevSha` to `to` when a narrow repair commit
 * did not touch files in that gate's scope. Refuses if the gate has no prior pass, if `from`
 * does not match the recorded pass SHA, or if `reason` is empty.
 */
export type CarryResult =
  | { ok: true; gate: string; carriedFrom: string; sha: string; reason: string }
  | { ok: false; error: string };

export function carryForwardGate(
  state: Pick<FleetState, "gates">,
  { gate, from = "", to = "", reason = "" }: { gate?: string; from?: string; to?: string; reason?: string } = {},
): CarryResult {
  const cleanGate = String(gate || "").trim();
  const cleanTo = String(to || "").trim();
  const cleanFrom = String(from || "").trim();
  const cleanReason = String(reason || "").trim();
  if (!cleanGate) return { ok: false, error: "carry-gate requires --gate" };
  if (!cleanTo) return { ok: false, error: "carry-gate requires --to <headSha>" };
  if (!cleanReason) return { ok: false, error: "carry-gate requires non-empty --reason" };

  const prev = state.gates?.[cleanGate];
  if (!prev) {
    return { ok: false, error: `Cannot carry forward '${cleanGate}': no recorded gate result` };
  }
  if (prev.status !== "pass") {
    return {
      ok: false,
      error: `Cannot carry forward '${cleanGate}': prior status is '${prev.status}', not 'pass'`,
    };
  }
  if (cleanFrom && prev.sha !== cleanFrom) {
    return {
      ok: false,
      error: `Cannot carry forward '${cleanGate}': recorded pass SHA '${prev.sha || "none"}' does not match --from '${cleanFrom}'`,
    };
  }
  const sourceSha = prev.carriedFrom || prev.sha || cleanFrom;
  state.gates ||= {};
  state.gates[cleanGate] = {
    status: "pass",
    sha: cleanTo,
    carriedFrom: sourceSha,
    carryReason: cleanReason,
    report: prev.report || "",
    note: `carried from ${sourceSha || "prior pass"}: ${cleanReason}`,
    updatedAt: Date.now(),
  };
  return { ok: true, gate: cleanGate, carriedFrom: sourceSha, sha: cleanTo, reason: cleanReason };
}

/**
 * Checks VerificationGateAndMessaging.tla's NoPrematureReady invariant:
 * every required gate must have status === "pass" at the CURRENT headSha.
 */
export type ReadyResult = { ok: boolean; sha: string; required: string[]; missing: string[]; stale: string[]; failed: string[] };

export function checkReadyToMerge(
  state: Pick<FleetState, "gates">,
  { sha, ui = false, e2e = true, models = false, formal = true }: { sha?: string; ui?: boolean; e2e?: boolean; models?: boolean; formal?: boolean } = {},
): ReadyResult {
  const required = [
    "spec-verification",
    "regression-check",
    "fresh-code-review",
  ];
  if (e2e) required.push("e2e-video-verification");
  if (ui) required.push("design-diff");
  if (models) required.push("local-subsystem-models");
  if (formal) required.push("formal-verification");

  const missing: string[] = [];
  const stale: string[] = [];
  const failed: string[] = [];
  for (const gateName of required) {
    const g = state.gates?.[gateName];
    if (!g) {
      missing.push(gateName);
    } else if (g.status !== "pass") {
      failed.push(`${gateName} (${g.status})`);
    } else if (sha && g.sha !== sha) {
      stale.push(`${gateName} (verified ${g.sha || "none"}, head ${sha})`);
    }
  }
  const ok = missing.length === 0 && stale.length === 0 && failed.length === 0;
  return { ok, sha: sha || "", required, missing, stale, failed };
}

function runCli(): void {
  const argv = process.argv.slice(2);
  let fleetFlag = "";
  const cleaned: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = argv[i + 1];
    if (arg === "--fleet" && next) {
      fleetFlag = next;
      i++;
    } else if (arg.startsWith("--fleet=")) {
      fleetFlag = arg.slice("--fleet=".length);
    } else {
      cleaned.push(arg);
    }
  }

  const [cmd, ...rest] = cleaned;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      "Commands: list, show, set-target, set-orch, set-lane, remove-lane, set-gate, carry-gate, check-ready, ask, answer, set-cron, clear-crons, reconcile, archive",
    );
    process.exit(0);
  }

  if (cmd === "list") {
    const fleets = listAllFleets().map(({ path: p, state }) => ({
      fleetId: state.fleetId,
      kind: state.kind || "code",
      targetRepo: state.targetRepo,
      milestone: state.milestone,
      activeLanes: state.lanes.filter((l) => ["running", "working", "verifying"].includes(l.status ?? "")).length,
      doneLanes: state.lanes.filter((l) => l.status === "done").length,
      openQuestions: state.questions.filter((q) => !q.answered).length,
      path: p,
    }));
    console.log(JSON.stringify({ fleets }, null, 2));
    process.exit(0);
  }

  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      fleet: { type: "string" },
      workspace: { type: "string" },
      kind: { type: "string" },
      repo: { type: "string" },
      cwd: { type: "string" },
      milestone: { type: "string" },
      coordinator: { type: "string" },
      status: { type: "string" },
      model: { type: "string" },
      pane: { type: "string" },
      id: { type: "string" },
      title: { type: "string" },
      note: { type: "string" },
      terminal: { type: "string" },
      text: { type: "string" },
      name: { type: "string" },
      schedule: { type: "string" },
      gate: { type: "string" },
      sha: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      reason: { type: "string" },
      report: { type: "string" },
      ui: { type: "boolean" },
      e2e: { type: "boolean" },
      "no-e2e": { type: "boolean" },
      models: { type: "boolean" },
      "no-models": { type: "boolean" },
      formal: { type: "boolean" },
      "no-formal": { type: "boolean" },
    },
  });

  const effectiveFleet = values.fleet || fleetFlag || "";
  const statePath = resolveStatePath("", { fleetId: effectiveFleet });

  if (cmd === "show") {
    console.log(JSON.stringify(readStateUnlocked(statePath), null, 2));
    process.exit(0);
  }

  if (cmd === "archive") {
    if (!effectiveFleet) {
      console.error("archive requires --fleet <id>");
      process.exit(2);
    }
    const src = fleetFilePath(effectiveFleet);
    if (!fs.existsSync(src)) {
      console.error(`Fleet file not found: ${src}`);
      process.exit(2);
    }
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const dest = path.join(ARCHIVE_DIR, `${slugifyId(effectiveFleet)}-${Date.now()}.json`);
    fs.renameSync(src, dest);
    console.log(`Archived ${src} -> ${dest}`);
    process.exit(0);
  }

  if (cmd === "reconcile") {
    const { reconciled, hcError } = reconcileFleet(statePath);
    console.log(JSON.stringify({ statePath, reconciled, hcError }, null, 2));
    process.exit(0);
  }

  if (cmd === "check-ready") {
    const state = readStateUnlocked(statePath);
    const res = checkReadyToMerge(state, {
      sha: values.sha || "",
      ui: Boolean(values.ui),
      e2e: values["no-e2e"] ? false : true,
      models: values["no-models"] ? false : Boolean(values.models),
      formal: values["no-formal"] ? false : true,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  switch (cmd) {
    case "set-target":
      updateStateFile((state) => {
        if (effectiveFleet) state.fleetId = slugifyId(effectiveFleet);
        if (values.workspace !== undefined) state.targetWorkspace = values.workspace;
        if (values.kind !== undefined) state.kind = values.kind;
        if (values.repo !== undefined) state.targetRepo = values.repo;
        if (values.cwd !== undefined) state.targetCwd = values.cwd;
        if (values.milestone !== undefined) state.milestone = values.milestone;
        if (values.coordinator !== undefined) state.coordinatorPane = values.coordinator;
      }, statePath);
      break;

    case "set-orch":
      updateStateFile((state) => {
        state.orchestrator ||= { pane: "main", status: "idle", model: "Opus 5.5 high" };
        if (values.status) state.orchestrator.status = values.status;
        if (values.model) state.orchestrator.model = values.model;
        if (values.pane) state.orchestrator.pane = values.pane;
      }, statePath);
      break;

    case "set-lane": {
      const laneId = values.id;
      if (!laneId) {
        console.error("set-lane requires --id");
        process.exit(2);
      }
      updateStateFile((state) => {
        const existing = state.lanes.find((l) => l.id === laneId);
        const updated: Lane = {
          id: laneId,
          title: values.title ?? existing?.title ?? laneId,
          status: values.status ?? existing?.status ?? "queued",
          note: values.note ?? existing?.note ?? "",
          terminal: values.terminal ?? existing?.terminal ?? "",
          updatedAt: Date.now(),
        };
        const idx = state.lanes.findIndex((l) => l.id === laneId);
        if (idx >= 0) state.lanes[idx] = updated;
        else state.lanes.push(updated);
      }, statePath);
      break;
    }

    case "remove-lane":
      if (!values.id) {
        console.error("remove-lane requires --id");
        process.exit(2);
      }
      updateStateFile((state) => {
        state.lanes = state.lanes.filter((l) => l.id !== values.id);
      }, statePath);
      break;

    case "set-gate": {
      const gateName = values.gate;
      const gateStatus = values.status;
      if (!gateName || !gateStatus) {
        console.error("set-gate requires --gate and --status");
        process.exit(2);
      }
      updateStateFile((state) => {
        state.gates ||= {};
        state.gates[gateName] = {
          status: gateStatus,
          sha: values.sha || "",
          report: values.report || "",
          note: values.note || "",
          updatedAt: Date.now(),
        };
      }, statePath);
      break;
    }

    case "carry-gate": {
      let result: CarryResult = { ok: false, error: "carry-gate did not execute" };
      updateStateFile((state) => {
        result = carryForwardGate(state, {
          gate: values.gate || "",
          from: values.from || "",
          to: values.to || values.sha || "",
          reason: values.reason || "",
        });
      }, statePath);
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.ok ? 0 : 1);
      break;
    }

    case "ask": {
      const qId = values.id;
      const qText = values.text;
      if (!qId || !qText) {
        console.error("ask requires --id and --text");
        process.exit(2);
      }
      updateStateFile((state) => {
        state.questions = state.questions.filter((q) => q.id !== qId);
        state.questions.push({ id: qId, text: qText, answered: false });
      }, statePath);
      break;
    }

    case "answer":
      if (!values.id) {
        console.error("answer requires --id");
        process.exit(2);
      }
      updateStateFile((state) => {
        if (state.questions.some((q) => q.id === values.id)) {
          state.questions = state.questions.filter((q) => q.id !== values.id);
          state.answeredCount = Number(state.answeredCount || 0) + 1;
        }
      }, statePath);
      break;

    case "set-cron": {
      const cronName = values.name;
      const cronSchedule = values.schedule;
      if (!cronName || !cronSchedule) {
        console.error("set-cron requires --name and --schedule");
        process.exit(2);
      }
      updateStateFile((state) => {
        state.crons = (state.crons || []).filter((c) => c.name !== cronName);
        state.crons.push({ name: cronName, schedule: cronSchedule, status: values.status || "active" });
      }, statePath);
      break;
    }

    case "clear-crons":
      updateStateFile((state) => {
        state.crons = [];
      }, statePath);
      break;

    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(2);
  }

  console.log(`Updated ${statePath}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
