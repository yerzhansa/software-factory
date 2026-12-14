#!/usr/bin/env node
/**
 * One-command deterministic formal verification runner for the Factory v3 control plane.
 * Runs TLC (tla2tools 1.7.4 on Java Temurin 25, -workers 1 -fp 0 -lncheck final) on each
 * modular TLA+ model, checking every invariant individually so all proved properties and
 * all counterexamples are reported in a single fast run, followed by bounded generated-input
 * checks on the real pure JS parsers.
 *
 * Usage:
 *   node verification/factory-control-plane/verify.mjs
 *   node verification/factory-control-plane/verify.mjs --model StateStore
 *   node verification/factory-control-plane/verify.mjs --parsers-only
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const TLC_TOOL =
  "http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4";
const JAVA_TOOL = "java@temurin-25";

const MODELS = [
  {
    name: "StateStore",
    tla: path.join(DIR, "StateStore.tla"),
    cfg: path.join(DIR, "StateStore.cfg"),
    covers: "fleet/state.mjs:39-52,102-150 & fleet/spec-review.mjs:100-126,291-297",
  },
  {
    name: "MultiFleetStore",
    tla: path.join(DIR, "MultiFleetStore.tla"),
    cfg: path.join(DIR, "MultiFleetStore.cfg"),
    covers: "fleet/state.mjs (per-fleet ~/.fleet/fleets/*.json + locked reconcile)",
  },
  {
    name: "SlotLock",
    tla: path.join(DIR, "SlotLock.tla"),
    cfg: path.join(DIR, "SlotLock.cfg"),
    covers: "fleet/slot-lock.mjs (atomic MAX_SLOTS=2 heavy-run lease pool + stale-PID recovery)",
  },
  {
    name: "VerificationGateAndMessaging",
    tla: path.join(DIR, "VerificationGateAndMessaging.tla"),
    cfg: path.join(DIR, "VerificationGateAndMessaging.cfg"),
    covers: ".claude/skills/fleet/SKILL.md & coordinator/SKILL.md (SHA-stamped release gates + bounded peer chat)",
  },
  {
    name: "MilestoneHandoff",
    tla: path.join(DIR, "MilestoneHandoff.tla"),
    cfg: path.join(DIR, "MilestoneHandoff.cfg"),
    covers: "fleet/next-milestone.mjs:54-59,120-127,190-302 & fleet/governor.mjs:70-97",
  },
  {
    name: "SpecReviewLifecycle",
    tla: path.join(DIR, "SpecReviewLifecycle.tla"),
    cfg: path.join(DIR, "SpecReviewLifecycle.cfg"),
    covers: "fleet/spec-review.mjs:95-98,178-289 & .claude/skills/spec-pr/SKILL.md:45-68",
  },
];

function findTlc() {
  const envJar = process.env.TLA2TOOLS;
  const envJava = process.env.JAVA;
  if (envJar && fs.existsSync(envJar)) {
    return { jar: envJar, java: envJava || "java" };
  }

  // Prefer pinned mise installs, with local cache fallback
  const miseJava = path.join(os.homedir(), ".local/share/mise/installs/java/temurin-25/bin/java");
  const miseJar = path.join(os.homedir(), ".local/share/mise/installs/http-tla2tools/1.7.4/tla2tools.jar");
  const cacheJar = path.join(os.homedir(), ".cache/software-factory/tla2tools-1.7.4.jar");

  if (fs.existsSync(miseJava) && fs.existsSync(miseJar)) {
    return { jar: miseJar, java: envJava || miseJava };
  }
  if (fs.existsSync(miseJava) && fs.existsSync(cacheJar)) {
    return { jar: cacheJar, java: envJava || miseJava };
  }

  try {
    const jarDir = execFileSync("mise", ["where", TLC_TOOL], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const javaBin = execFileSync("mise", ["which", "java", "--tool", JAVA_TOOL], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return { jar: path.join(jarDir, "tla2tools.jar"), java: envJava || javaBin };
  } catch (err) {
    console.error("Could not locate Java Temurin 25 + tla2tools 1.7.4.");
    console.error("Install via mise or set JAVA and TLA2TOOLS environment variables.");
    console.error(String(err?.stderr || err?.message || err));
    process.exit(2);
  }
}

function parseCfg(cfgPath) {
  const lines = fs.readFileSync(cfgPath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const specLine = lines.find((l) => l.startsWith("SPECIFICATION ")) || "SPECIFICATION Spec";
  const invariants = lines.filter((l) => l.startsWith("INVARIANT ")).map((l) => l.slice("INVARIANT ".length).trim());
  const properties = lines.filter((l) => l.startsWith("PROPERTY ")).map((l) => l.slice("PROPERTY ".length).trim());
  return { specLine, invariants, properties };
}

function runTlcSingle(tlc, modelTla, specLine, checkName, kind = "invariant") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-tlc-"));
  const cfgName = `${checkName}.cfg`;
  const cfgFile = path.join(tmp, cfgName);
  const metaDir = path.join(tmp, "meta");
  const moduleName = path.basename(modelTla, ".tla");
  const cfgBody =
    kind === "deadlock"
      ? `${specLine}\n`
      : kind === "property"
        ? `${specLine}\nPROPERTY ${checkName}\n`
        : `${specLine}\nINVARIANT ${checkName}\n`;
  fs.writeFileSync(cfgFile, cfgBody);
  const t0 = Date.now();
  try {
    const out = execFileSync(
      tlc.java,
      [
        `-Djava.io.tmpdir=${tmp}`,
        `-DTLA-Library=${path.dirname(modelTla)}`,
        "-XX:+UseParallelGC",
        "-cp",
        tlc.jar,
        "tlc2.TLC",
        "-workers",
        "1",
        "-fp",
        "0",
        "-lncheck",
        "final",
        ...(kind === "deadlock" ? [] : ["-deadlock"]),
        "-metadir",
        metaDir,
        "-config",
        cfgName,
        moduleName,
      ],
      { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
    );
    const statesMatch = out.match(/(\d+) distinct states found/);
    return {
      invariant: checkName,
      status: "PROVED",
      distinctStates: statesMatch ? Number(statesMatch[1]) : null,
      ms: Date.now() - t0,
      trace: null,
    };
  } catch (err) {
    const combined = `${err?.stdout || ""}\n${err?.stderr || ""}`;
    const exitCode = err?.status ?? 2;
    const statesMatch = combined.match(/(\d+) distinct states found/);
    if (
      exitCode === 12 ||
      exitCode === 11 ||
      exitCode === 13 ||
      combined.includes("is violated.") ||
      combined.includes("Deadlock reached.") ||
      combined.includes("Temporal properties were violated.")
    ) {
      const steps = [...combined.matchAll(/^State (\d+): <([^>]+)>/gm)].map((m) => `${m[1]}. ${m[2]}`);
      return {
        invariant: checkName,
        status: "VIOLATED",
        distinctStates: statesMatch ? Number(statesMatch[1]) : null,
        ms: Date.now() - t0,
        trace: steps,
      };
    }
    throw new Error(`TLC error on ${path.basename(modelTla)} (${checkName}, exit ${exitCode}):\n${combined.slice(-1500)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const modelFilterIdx = args.indexOf("--model");
const modelFilter = modelFilterIdx >= 0 ? args[modelFilterIdx + 1] : null;
const parsersOnly = args.includes("--parsers-only");

let anyViolation = false;

if (!parsersOnly) {
  const tlc = findTlc();
  const selected = modelFilter ? MODELS.filter((m) => m.name === modelFilter) : MODELS;
  if (selected.length === 0) {
    console.error(`Unknown model: ${modelFilter}. Available: ${MODELS.map((m) => m.name).join(", ")}`);
    process.exit(2);
  }
  console.log(`TLC runner: ${path.basename(tlc.jar)} | Java: ${tlc.java}\n`);
  for (const m of selected) {
    const { specLine, invariants, properties } = parseCfg(m.cfg);
    console.log(`=== ${m.name} (${m.covers}) ===`);
    const checks = [
      ...invariants.map((inv) => ({ name: inv, kind: "invariant" })),
      ...properties.map((prop) => ({ name: prop, kind: "property" })),
      { name: "NoDeadlock", kind: "deadlock" },
    ];
    for (const c of checks) {
      const res = runTlcSingle(tlc, m.tla, specLine, c.name, c.kind);
      if (res.status !== "PROVED") anyViolation = true;
      const stateInfo = res.distinctStates != null ? `${res.distinctStates} distinct states` : "checked";
      console.log(`  [${res.status}] ${res.invariant} (${stateInfo}, ${res.ms}ms)`);
      if (res.trace && res.trace.length > 0) {
        console.log(`      Shortest path: ${res.trace.join(" -> ")}`);
      }
    }
    console.log("");
  }
}

if (!modelFilter) {
  console.log("=== Real JS Parser Property Checks (fleet/spec-review.mjs & fleet/next-milestone.mjs) ===");
  try {
    const out = execFileSync(process.execPath, [path.join(DIR, "check-parsers.mjs")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    process.stdout.write(out);
  } catch (err) {
    anyViolation = true;
    process.stdout.write(String(err?.stdout || ""));
    if (err?.stderr) process.stderr.write(String(err.stderr));
  }
  console.log("");
}

console.log(anyViolation ? "RESULT: VIOLATIONS FOUND (real findings or regression)" : "RESULT: ALL CHECKS PROVED");
process.exit(anyViolation ? 1 : 0);
