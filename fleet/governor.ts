#!/usr/bin/env node
/**
 * Deterministic Resource Governor (macOS / Linux) driven by `governor.json`.
 * Plain deterministic code (zero LLM calls):
 *   - Measures RAM usage %, free disk GB, and live `hc` agent lane count.
 *   - Admission control by default (blocks new lane spawns above RAM, disk, or maxConcurrentLanes limits).
 *   - At critical thresholds, optionally runs `docker pause` on the newest `fleet-lane-*` container — NEVER deletes work.
 *
 * Usage:
 *   node fleet/governor.ts --check     # print JSON status, exit 0 if OK, 1 if pressure/at-cap
 *   node fleet/governor.ts --enforce   # also docker-pause newest fleet lane if critical
 */

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeHcLsFor, parseHcOutput } from "./hc-contract.ts";

/** The fields of `fleet/governor.json` (tracked in this repo) that this script reads. */
type GovernorConfig = { limits: { ramMaxUsedPct: number; diskMinFreeGB: number; maxConcurrentLanes?: number } };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "governor.json"), "utf8")) as GovernorConfig;
const enforce = process.argv.includes("--enforce");
const cwdIdx = process.argv.indexOf("--cwd");
const cwdArg = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : undefined;
const targetCwd = cwdArg ? cwdArg : process.cwd();

const AGENT_BINARIES = new Set(["claude", "claude-code", "codex", "pi"]);
const NON_WORKER_TEMPLATES = new Set(["coordinator", "orchestrator"]);

function getDiskFreeGB(targetPath: string): number {
  const checkPath = fs.existsSync(targetPath) ? targetPath : process.cwd();
  const out = execFileSync("df", ["-k", checkPath], { encoding: "utf8" }).trim().split("\n");
  const cols = (out[out.length - 1] ?? "").trim().split(/\s+/);
  const availKB = Number(cols[3]);
  return Number((availKB / (1024 * 1024)).toFixed(2));
}

function getRamUsedPct(): number {
  const totalBytes = os.totalmem();
  if (process.platform === "darwin") {
    try {
      const vm = execSync("vm_stat", { encoding: "utf8" });
      const pageMatch = vm.match(/page size of (\d+) bytes/);
      const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
      const grab = (label: string): number => {
        const m = vm.match(new RegExp(`${label}:\\s+(\\d+)\\.`));
        return m ? Number(m[1]) * pageSize : 0;
      };
      const free = grab("Pages free") + grab("Pages speculative") + grab("Pages inactive");
      const used = Math.max(0, totalBytes - free);
      return Number(((used / totalBytes) * 100).toFixed(1));
    } catch {
      // fallback below
    }
  }
  const used = totalBytes - os.freemem();
  return Number(((used / totalBytes) * 100).toFixed(1));
}

/** The `hc ls` fields the lane count reads. Drift in any other field changes nothing. */
const GOVERNOR_READS = { fields: ["state", "address", "template", "parent", "name", "agent"], labels: ["role", "lane"] } as const;

/**
 * Live hc worker lanes. Three outcomes:
 *   - hc not runnable (missing, non-zero exit, timeout): 0 and no error, as before;
 *   - the whole `hc ls --json` reply unusable (empty, not JSON, wrong top-level
 *     shape): an error, which makes the governor fail closed (CRITICAL);
 *   - otherwise each entry is checked only on the fields counted below. An entry
 *     that breaks one of them counts as one live agent (fail closed), so a bad
 *     entry never lowers the count. `readable` is the count without bad entries:
 *     only it can pause a running lane.
 */
function getLiveHcAgentCount(): { count: number; readable: number; error: string | null } {
  let raw: string;
  try {
    raw = execFileSync("hc", ["ls", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  } catch {
    return { count: 0, readable: 0, error: null };
  }
  const ls = parseHcOutput(raw, (value) => decodeHcLsFor(value, GOVERNOR_READS));
  if (!ls.ok) return { count: 0, readable: 0, error: `hc ls --json contract violation: ${ls.error}` };
  const selfId = process.env.HC_TERMINAL_ID || "";
  const readable = ls.value.terminals.filter((t) => {
    if (!t || t.state === "finished") return false;
    if (selfId && t.address === selfId) return false;
    if (NON_WORKER_TEMPLATES.has(String(t.template || "").toLowerCase())) return false;
    if (t.labels?.role === "coordinator" || t.labels?.role === "orchestrator") return false;
    const isWorker =
      Boolean(t.parent) ||
      Boolean(t.labels?.lane) ||
      Boolean(t.labels?.role) ||
      Boolean(t.template) ||
      (Boolean(t.name) && AGENT_BINARIES.has(String(t.agent || "").toLowerCase()));
    return isWorker;
  }).length;
  return { count: ls.value.bad.length + readable, readable, error: null };
}

function pauseNewestFleetContainer(): string | null {
  try {
    const out = execSync(
      'docker ps --filter "name=fleet-lane-" --format "{{.CreatedAt}}\t{{.Names}}"',
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!out) return null;
    const sorted = out.split("\n").sort().reverse();
    const newest = (sorted[0] ?? "").split("\t")[1];
    execSync(`docker pause "${newest}"`, { stdio: "ignore" });
    return newest ?? null;
  } catch {
    return null;
  }
}

const ramUsedPct = getRamUsedPct();
const diskFreeGB = getDiskFreeGB(targetCwd);
const { count: liveAgents, readable: readableAgents, error: hcError } = getLiveHcAgentCount();
const maxConcurrentLanes = Number(process.env.FLEET_MAX_LANES || config.limits.maxConcurrentLanes || 6);

const ramCritical = ramUsedPct >= config.limits.ramMaxUsedPct;
const diskCritical = diskFreeGB < config.limits.diskMinFreeGB;
const lanesCritical = liveAgents >= maxConcurrentLanes;
// Fail closed: an unusable hc ls reply must not read as "no lanes running".
const hcCritical = hcError !== null;
const critical = ramCritical || diskCritical || lanesCritical || hcCritical;
// Only real pressure pauses a running lane (--enforce): RAM, disk, or the readable lanes at the cap, as before.
// An unusable hc ls reply, or unreadable entries in it, only block new lanes.
const pauseWorthy = ramCritical || diskCritical || readableAgents >= maxConcurrentLanes;

let action = "none";
let pausedContainer: string | null = null;
if (pauseWorthy && enforce) {
  pausedContainer = pauseNewestFleetContainer();
  action = pausedContainer ? `docker_pause:${pausedContainer}` : "block_new_lanes_only";
} else if (critical) {
  action = "block_new_lanes";
}

const report = {
  timestamp: new Date().toISOString(),
  status: critical ? "CRITICAL_PRESSURE" : "OK",
  ramUsedPct,
  ramLimitPct: config.limits.ramMaxUsedPct,
  ramCritical,
  diskFreeGB,
  diskMinFreeGB: config.limits.diskMinFreeGB,
  diskCritical,
  liveAgents,
  maxConcurrentLanes,
  lanesCritical,
  hcCritical,
  hcError,
  action,
  neverDeletesWork: true,
};

console.log(JSON.stringify(report, null, 2));
process.exit(critical ? 1 : 0);
