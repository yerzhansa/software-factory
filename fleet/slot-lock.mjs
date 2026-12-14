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
 *   node fleet/slot-lock.mjs run [--label <name>] [--max 2] [--timeout 1800] -- <command...>
 *   node fleet/slot-lock.mjs status
 *   node fleet/slot-lock.mjs --selftest
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FLEET_HOME } from "./resolve-workspace.mjs";
import { withFileLock } from "./state.mjs";

const SLOTS_DIR = process.env.FLEET_SLOTS_DIR || path.join(FLEET_HOME, "slots");
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user
    return err?.code === "EPERM";
  }
}

function buildSafePath() {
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

function readTableUnlocked(tablePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(tablePath, "utf8"));
    return {
      nextToken: Number(parsed?.nextToken || 1),
      slots: parsed?.slots && typeof parsed.slots === "object" ? parsed.slots : {},
    };
  } catch {
    return { nextToken: 1, slots: {} };
  }
}

function writeTableUnlocked(table, tablePath) {
  fs.mkdirSync(path.dirname(tablePath), { recursive: true });
  const tmp = `${tablePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(table, null, 2)}\n`);
  fs.renameSync(tmp, tablePath);
}

/** Atomically acquires a free slot (or reclaims a dead PID's slot) under the exclusive mutex. */
export function tryAcquireSlot({
  slotsDir = SLOTS_DIR,
  maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2),
  pid = process.pid,
  label = "",
} = {}) {
  const tablePath = path.join(slotsDir, "slots.json");
  const lockDir = path.join(slotsDir, "slots.lock");
  return withFileLock(lockDir, () => {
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
        writeTableUnlocked(table, tablePath);
        return { acquired: true, slot: s, token, pid };
      }
    }
    writeTableUnlocked(table, tablePath);
    return { acquired: false, holders: Object.values(table.slots) };
  });
}

/** Releases a slot ONLY if both pid and unique token still match. */
export function releaseSlot({ slotsDir = SLOTS_DIR, slot, token, pid = process.pid } = {}) {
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

export function getSlotStatus({ slotsDir = SLOTS_DIR, maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2) } = {}) {
  const tablePath = path.join(slotsDir, "slots.json");
  const lockDir = path.join(slotsDir, "slots.lock");
  return withFileLock(lockDir, () => {
    const table = readTableUnlocked(tablePath);
    const live = [];
    const reclaimed = [];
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

function runSelftest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slot-lock-test-"));
  try {
    // 1. Acquire up to maxSlots=2; 3rd must block/reject
    const a1 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w1" });
    const a2 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w2" });
    const a3 = tryAcquireSlot({ slotsDir: tmpDir, maxSlots: 2, pid: process.pid, label: "w3" });
    if (!a1.acquired || !a2.acquired || a3.acquired) {
      throw new Error(`Expected 2 slots acquired and 3rd denied: ${JSON.stringify({ a1, a2, a3 })}`);
    }
    // 2. Wrong token cannot steal/release slot 1
    const wrongRel = releaseSlot({ slotsDir: tmpDir, slot: a1.slot, token: 999999, pid: process.pid });
    if (wrongRel) throw new Error("Wrong token released live slot!");
    // 3. Reclaim dead PID atomically
    const tablePath = path.join(tmpDir, "slots.json");
    const raw = JSON.parse(fs.readFileSync(tablePath, "utf8"));
    raw.slots["1"].pid = 99999999; // dead PID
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
    console.log("slot-lock selftest: 4/4 passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runCli() {
  const argv = process.argv.slice(2);
  if (argv.includes("--selftest")) {
    runSelftest();
    process.exit(0);
  }
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log("Usage: slot-lock.mjs run [--label name] [--max 2] [--timeout 1800] -- <cmd...> | status | --selftest");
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
  let label = childCmd[0];
  let maxSlots = Number(process.env.FLEET_MAX_HEAVY_SLOTS || 2);
  let timeoutSec = 1800;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--label" && flags[i + 1]) label = flags[++i];
    else if (flags[i] === "--max" && flags[i + 1]) maxSlots = Number(flags[++i]);
    else if (flags[i] === "--timeout" && flags[i + 1]) timeoutSec = Number(flags[++i]);
  }

  const deadline = Date.now() + timeoutSec * 1000;
  let lease = null;
  while (Date.now() < deadline) {
    const attempt = tryAcquireSlot({ maxSlots, pid: process.pid, label });
    if (attempt.acquired) {
      lease = attempt;
      break;
    }
    sleepSync(1000);
  }
  if (!lease) {
    console.error(`slot-lock: timed out waiting for heavy slot after ${timeoutSec}s`);
    process.exit(124);
  }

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

  try {
    const res = spawnSync(childCmd[0], childCmd.slice(1), {
      stdio: "inherit",
      env: { ...process.env, PATH: buildSafePath() },
    });
    cleanup();
    process.exit(res.status ?? 1);
  } catch (err) {
    cleanup();
    console.error(`slot-lock: failed to run ${childCmd[0]}: ${err?.message || err}`);
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
