#!/usr/bin/env node
/**
 * Atomic heavy-run slot lock (MAX_SLOTS = 2 by default) with crash-safe stale-PID recovery.
 * Replaces ad-hoc `/tmp/heavy.sh` scripts and fixes non-interactive shell PATH failures.
 *
 * Formally verified by `verification/factory-control-plane/SlotLock.tla`:
 *   - ONE exclusive POSIX mkdir mutex (`slots.lock`) protects the lease table (`slots.json`).
 *   - Reclaims dead PIDs (`process.kill(pid, 0) === ESRCH`) atomically inside the mutex (no slot stealing!).
 *   - Releases ONLY when both `pid` AND unique monotonic `token` match.
 *
 * Usage:
 *   node fleet/slot-lock.ts run [--label <name>] [--max 2] [--timeout 1800] -- <command...>
 *   node fleet/slot-lock.ts status
 *   node fleet/slot-lock.ts --selftest
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FLEET_HOME } from "./resolve-workspace.ts";
import { withFileLock } from "./state.ts";

export type SlotEntry = { slot: number; pid: number; token: number; label: string; acquiredAt: number };
type SlotTable = { nextToken: number; slots: Record<string, SlotEntry> };
export type SlotLease = { acquired: true; slot: number; token: number; pid: number; activeSlots: number };
export type AcquireResult = SlotLease | { acquired: false; holders: SlotEntry[] };
export type ClampResult = { cmd: string[]; clamped: boolean; from: string | null; to: number | null };
export type SlotStatus = { maxSlots: number; active: number; slots: SlotEntry[]; reclaimedCount: number };
type PlaywrightMode = "playwright" | "e2e-script";

const SLOTS_DIR = process.env.FLEET_SLOTS_DIR || path.join(FLEET_HOME, "slots");
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function buildSafePath(): string {
  const home = os.homedir();
  const nodeDir = path.dirname(process.execPath);
  const parts = [
    nodeDir,
    path.join(home, ".local", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    process.env.PATH || "/usr/bin:/bin",
  ];
  return [...new Set(parts.filter(Boolean))].join(":");
}

/** Reads this lock's own lease table; a missing or unreadable file is an empty table. */
function readTableUnlocked(tablePath: string): SlotTable {
  try {
    const parsed = JSON.parse(fs.readFileSync(tablePath, "utf8")) as Partial<SlotTable> | null;
    return {
      nextToken: Number(parsed?.nextToken || 1),
      slots: parsed?.slots && typeof parsed.slots === "object" ? parsed.slots : {},
    };
  } catch {
    return { nextToken: 1, slots: {} };
  }
}

function writeTableUnlocked(table: SlotTable, tablePath: string): void {
  fs.mkdirSync(path.dirname(tablePath), { recursive: true });
  const tmp = `${tablePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(table, null, 2)}\n`);
  fs.renameSync(tmp, tablePath);
}

/**
 * Clamps Playwright / E2E worker flags when another heavy slot is already active
 * so concurrent Electron/Chromium suites do not thrash RAM and CPU.
 */
function resolveWorkerCount(raw: unknown, cpuCount: number): number | null {
  const s = String(raw || "").trim();
  if (/^\d+$/.test(s)) return Number(s);
  const pct = s.match(/^(\d+(?:\.\d+)?)%$/);
  if (pct) return Math.max(1, Math.floor((cpuCount * Number(pct[1])) / 100));
  return null;
}

function detectPlaywrightMode(cmd: string[]): PlaywrightMode | null {
  let pwIdx = -1;
  for (let i = 0; i < cmd.length; i++) {
    const a = String(cmd[i] || "");
    if (/(?:^|[\\/])playwright(?:\.cmd)?$/i.test(a) || /playwright[\\/]cli\.js$/i.test(a)) {
      pwIdx = i;
      break;
    }
  }
  if (pwIdx >= 0) {
    const rest = cmd.slice(pwIdx + 1);
    const hasTest = rest.some((a) => a === "test");
    const isMeta = rest.some((a) => a === "--help" || a === "-h" || a === "--list");
    return hasTest && !isMeta ? "playwright" : null;
  }
  if (cmd.some((a) => /(?:^|:)e2e(?:$|:)/i.test(String(a || "")))) {
    return "e2e-script";
  }
  return null;
}

export function clampPlaywrightWorkers(
  cmd: readonly string[] | unknown,
  {
    activeSlots = 1,
    maxWorkers = Number(process.env.FLEET_PLAYWRIGHT_CONCURRENT_MAX_WORKERS || 2),
    cpuCount = os.cpus().length || 1,
  }: { activeSlots?: number; maxWorkers?: number; cpuCount?: number } = {},
): ClampResult {
  const out: string[] = Array.isArray(cmd) ? [...(cmd as string[])] : [];
  if (activeSlots <= 1 || !Number.isInteger(maxWorkers) || maxWorkers < 1) {
    return { cmd: out, clamped: false, from: null, to: null };
  }
  const mode = detectPlaywrightMode(out);
  if (!mode) return { cmd: out, clamped: false, from: null, to: null };

  let clamped = false;
  let from: string | null = null;
  for (let i = 0; i < out.length; i++) {
    const arg = String(out[i] ?? "");
    const eqMatch = mode === "playwright"
      ? arg.match(/^(--workers|-j)=(.+)$/)
      : arg.match(/^(--workers)=(.+)$/);
    if (eqMatch) {
      const count = resolveWorkerCount(eqMatch[2], cpuCount);
      if (count !== null && count > maxWorkers) {
        out[i] = `${eqMatch[1]}=${maxWorkers}`;
        clamped = true;
        from = eqMatch[2] ?? null;
      }
      continue;
    }
    if ((arg === "--workers" || (mode === "playwright" && arg === "-j")) && i + 1 < out.length) {
      const val = String(out[i + 1] ?? "");
      const count = resolveWorkerCount(val, cpuCount);
      if (count !== null && count > maxWorkers) {
        out[i + 1] = String(maxWorkers);
        clamped = true;
        from = val;
      }
      i++;
      continue;
    }
    if (mode === "playwright") {
      const shortMatch = arg.match(/^-j(\d+(?:\.\d+)?%?)$/);
      if (shortMatch) {
        const count = resolveWorkerCount(shortMatch[1], cpuCount);
        if (count !== null && count > maxWorkers) {
          out[i] = `-j${maxWorkers}`;
          clamped = true;
          from = shortMatch[1] ?? null;
        }
      }
    }
  }
  return { cmd: out, clamped, from, to: clamped ? maxWorkers : null };
}

/** Atomically acquires a free slot (or reclaims a dead PID's slot) under the exclusive mutex. */
export function tryAcquireSlot({
  slotsDir = SLOTS_DIR,
  maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2),
  pid = process.pid,
  label = "",
}: { slotsDir?: string; maxSlots?: number; pid?: number; label?: string } = {}): AcquireResult {
  const tablePath = path.join(slotsDir, "slots.json");
  const lockDir = path.join(slotsDir, "slots.lock");
  return withFileLock(lockDir, (): AcquireResult => {
    const table = readTableUnlocked(tablePath);
    // Clean up any crashed holders first (inside mutex!)
    for (const key of Object.keys(table.slots)) {
      const entry = table.slots[key];
      if (!entry || !isPidAlive(entry.pid)) {
        delete table.slots[key];
      }
    }
    for (let s = 1; s <= maxSlots; s++) {
      const key = String(s);
      if (!table.slots[key]) {
        const token = table.nextToken++;
        table.slots[key] = { slot: s, pid, token, label, acquiredAt: Date.now() };
        const activeSlots = Object.keys(table.slots).length;
        writeTableUnlocked(table, tablePath);
        return { acquired: true, slot: s, token, pid, activeSlots };
      }
    }
    writeTableUnlocked(table, tablePath);
    return { acquired: false, holders: Object.values(table.slots) };
  });
}

/** Releases a slot ONLY if both pid and unique token still match. */
export function releaseSlot({
  slotsDir = SLOTS_DIR,
  slot,
  token,
  pid = process.pid,
}: { slotsDir?: string; slot?: number; token?: number; pid?: number } = {}): boolean {
  const tablePath = path.join(slotsDir, "slots.json");
  const lockDir = path.join(slotsDir, "slots.lock");
  return withFileLock(lockDir, () => {
    const table = readTableUnlocked(tablePath);
    const key = String(slot);
    const cur = table.slots[key];
    if (cur && cur.pid === pid && cur.token === token) {
      delete table.slots[key];
      writeTableUnlocked(table, tablePath);
      return true;
    }
    return false;
  });
}

export function getSlotStatus({
  slotsDir = SLOTS_DIR,
  maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2),
}: { slotsDir?: string; maxSlots?: number } = {}): SlotStatus {
  const tablePath = path.join(slotsDir, "slots.json");
  const lockDir = path.join(slotsDir, "slots.lock");
  return withFileLock(lockDir, () => {
    const table = readTableUnlocked(tablePath);
    const live: SlotEntry[] = [];
    const reclaimed: (SlotEntry | undefined)[] = [];
    for (const key of Object.keys(table.slots)) {
      const entry = table.slots[key];
      if (entry && isPidAlive(entry.pid)) {
        live.push(entry);
      } else {
        reclaimed.push(entry);
        delete table.slots[key];
      }
    }
    if (reclaimed.length > 0) writeTableUnlocked(table, tablePath);
    return { maxSlots, active: live.length, slots: live, reclaimedCount: reclaimed.length };
  });
}

function runSelftest(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-lock-test-"));
  try {
    // 1. Acquire up to maxSlots=2; 3rd must block/reject
    const a1 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w1" });
    const a2 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w2" });
    const a3 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w3" });
    if (!a1.acquired || a1.activeSlots !== 1 || !a2.acquired || a2.activeSlots !== 2 || a3.acquired) {
      throw new Error(`Expected 2 slots acquired (activeSlots 1,2) and 3rd denied: ${JSON.stringify({ a1, a2, a3 })}`);
    }
    // 2. Wrong token cannot steal/release slot 1
    const wrongRel = releaseSlot({ slotsDir: tmpDir, slot: a1.slot, token: 999999, pid: process.pid });
    if (wrongRel) throw new Error("Wrong token released live slot!");
    // 3. Reclaim dead PID atomically
    const tablePath = path.join(tmpDir, "slots.json");
    const raw = JSON.parse(fs.readFileSync(tablePath, "utf8")) as SlotTable;
    const slot1 = raw.slots["1"];
    if (!slot1) throw new Error(`Expected slot 1 in ${tablePath}`);
    slot1.pid = 99999999; // dead PID
    fs.writeFileSync(tablePath, JSON.stringify(raw));
    const a4 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "reclaimer" });
    if (!a4.acquired || a4.slot !== 1 || a4.token <= a2.token) {
      throw new Error(`Failed atomic dead-PID reclaim: ${JSON.stringify(a4)}`);
    }
    // 4. Clean release
    if (!releaseSlot({ slotsDir: tmpDir, slot: a4.slot, token: a4.token, pid: process.pid })) {
      throw new Error("Expected clean release of slot 1");
    }
    if (!releaseSlot({ slotsDir: tmpDir, slot: a2.slot, token: a2.token, pid: process.pid })) {
      throw new Error("Expected clean release of slot 2");
    }
    const st = getSlotStatus({ slotsDir: tmpDir, maxSlots: 2 });
    if (st.active !== 0) throw new Error(`Expected 0 active slots after release, got ${st.active}`);
    // 5. Concurrent Playwright E2E worker clamping
    const c1 = clampPlaywrightWorkers(["pnpm", "exec", "playwright", "test", "--workers=3"], { activeSlots: 2 });
    if (!c1.clamped || c1.cmd[4] !== "--workers=2") {
      throw new Error(`Expected --workers=3 clamped to 2 when activeSlots=2: ${JSON.stringify(c1)}`);
    }
    const c2 = clampPlaywrightWorkers(["pnpm", "exec", "playwright", "test", "--workers=3"], { activeSlots: 1 });
    if (c2.clamped || c2.cmd[4] !== "--workers=3") {
      throw new Error(`Expected --workers=3 untouched when activeSlots=1: ${JSON.stringify(c2)}`);
    }
    const c3 = clampPlaywrightWorkers(["cargo", "test", "-j", "8"], { activeSlots: 2 });
    if (c3.clamped || c3.cmd[3] !== "8") {
      throw new Error(`Expected non-Playwright -j untouched: ${JSON.stringify(c3)}`);
    }
    console.log("slot-lock selftest: 5/5 passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runCli(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--selftest")) {
    runSelftest();
    process.exit(0);
  }
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log("Usage: slot-lock.ts run [--label name] [--max 2] [--timeout 1800] -- <cmd...> | status | --selftest");
    process.exit(0);
  }
  if (cmd === "status") {
    console.log(JSON.stringify(getSlotStatus(), null, 2));
    process.exit(0);
  }
  if (cmd !== "run") {
    console.error(`Unknown command: ${cmd}`);
    process.exit(2);
  }

  const sepIdx = argv.indexOf("--");
  if (sepIdx < 0 || sepIdx === argv.length - 1) {
    console.error("slot-lock run requires `-- <command...>`");
    process.exit(2);
  }
  const flags = argv.slice(1, sepIdx);
  const childCmd = argv.slice(sepIdx + 1);
  let label = childCmd[0] ?? "";
  let maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2);
  let timeoutSec = 1800;
  for (let i = 0; i < flags.length; i++) {
    const next = flags[i + 1];
    if (flags[i] === "--label" && next) {
      label = next;
      i++;
    } else if (flags[i] === "--max" && next) {
      maxSlots = Number(next);
      i++;
    } else if (flags[i] === "--timeout" && next) {
      timeoutSec = Number(next);
      i++;
    }
  }

  const deadline = Date.now() + timeoutSec * 1000;
  let acquiredLease: SlotLease | null = null;
  while (Date.now() < deadline) {
    const attempt = tryAcquireSlot({ maxSlots, pid: process.pid, label });
    if (attempt.acquired) {
      acquiredLease = attempt;
      break;
    }
    sleepSync(1000);
  }
  if (!acquiredLease) {
    console.error(`slot-lock: timed out waiting for heavy slot after ${timeoutSec}s`);
    process.exit(124);
  }
  const lease = acquiredLease;

  const cleanup = () => {
    try {
      releaseSlot({ slot: lease.slot, token: lease.token, pid: process.pid });
    } catch {
      // best effort
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  const concurrentMaxWorkers = Number(process.env.FLEET_PLAYWRIGHT_CONCURRENT_MAX_WORKERS || 2);
  const adjusted = clampPlaywrightWorkers(childCmd, {
    activeSlots: lease.activeSlots,
    maxWorkers: concurrentMaxWorkers,
  });
  if (adjusted.clamped) {
    console.error(
      `slot-lock: ${lease.activeSlots}/${maxSlots} heavy slots active; clamping Playwright E2E workers from ${adjusted.from} to ${adjusted.to}`,
    );
  }
  const effectiveCmd = adjusted.cmd;

  try {
    const res = spawnSync(effectiveCmd[0] ?? "", effectiveCmd.slice(1), {
      stdio: "inherit",
      env: {
        ...process.env,
        PATH: buildSafePath(),
        FLEET_ACTIVE_HEAVY_SLOTS: String(lease.activeSlots),
        ...(lease.activeSlots > 1 ? { FLEET_E2E_MAX_WORKERS: String(concurrentMaxWorkers) } : {}),
      },
    });
    cleanup();
    process.exit(res.status ?? 1);
  } catch (err) {
    cleanup();
    console.error(`slot-lock: failed to run ${effectiveCmd[0]}: ${(err as Error | null)?.message || err}`);
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
