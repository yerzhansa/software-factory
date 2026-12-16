#!/usr/bin/env node
/**
 * Automatically launches the next milestone (M2, M3, ...) in a brand-new `hc` (herdr-core) session
 * and docks it as a visible tab in Herdr.app, so context stays clean with zero manual copy-paste.
 *
 * Plain deterministic code (zero LLM calls of its own).
 * Serialized by `.launch.lock` around governor check -> duplicate milestone check -> `hc run`
 * so concurrent invocations cannot exceed `maxConcurrentLanes` or spawn duplicate orchestrators.
 *
 * Usage:
 *   # When M2 already has a merged spec (e.g. Release 2 in an existing spec):
 *   node fleet/next-milestone.ts --workspace my-web-app --milestone "M2: Calendar" \
 *     --spec specs/004-feature/spec.md [--handoff /path/to/handoff.md]
 *
 *   # When M2 needs its own Spec PR first from an ADR:
 *   node fleet/next-milestone.ts --workspace my-web-app --milestone "M2: Calendar" \
 *     --adr docs/adr/0001-feature.md [--handoff /path/to/handoff.md]
 *
 *   # Flags:
 *   --cwd <dir>          Override target repo folder (otherwise resolved from ~/.fleet/workspaces.json or auto-detected)
 *   --mode fleet|spec-pr Override auto mode (default: fleet if --spec given, spec-pr if --adr only)
 *   --machine <name>     Optional remote hc machine (see `hc machine ls`)
 *   --dry-run            Validate inputs + governor and print planned hc command without launching
 *   --skip-governor      Skip governor.ts --check
 *   --selftest           Run built-in unit checks
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decodeHcLsEntries, decodeHcLsFor, parseHcOutput, readHcLaunch, type HcTerminalView } from "./hc-contract.ts";
import { resolveStatePath, updateStateFile, withFileLock, type Lane } from "./state.ts";
import {
  USER_WORKSPACES_PATH,
  registryWorkspaces,
  resolveWorkspace,
  type WorkspaceEntry,
  type WorkspaceInfo,
} from "./resolve-workspace.ts";

export type KickoffMode = "fleet" | "spec-pr";

export type KickoffPromptInput = {
  mode: string;
  milestone: string;
  specRel?: string;
  specAbs?: string;
  adrRel?: string;
  handoffAbs?: string;
  workspaceAlias?: string;
  coordinatorId?: string;
  fleetId?: string;
  specsGitignored?: boolean;
};

type MatchedWorkspace = WorkspaceEntry & { alias: string };
type GovernorResult = { ok: true } | { ok: false; code: number; message: string };
type LaunchResult = { ok: true; address: string } | { ok: false; code: number; message: string };

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACES_PATH = path.join(FACTORY, "fleet", "workspaces.json");
const EXAMPLE_WORKSPACES_PATH = path.join(FACTORY, "fleet", "workspaces.example.json");
const GOVERNOR_PATH = path.join(FACTORY, "fleet", "governor.ts");
const LAUNCH_LOCK = path.join(FACTORY, "fleet", ".launch.lock");

function fail(message: string, code = 2): never {
  console.error(`next-milestone: ${message}`);
  process.exit(code);
}

export function slugify(text: unknown, maxLen = 20): string {
  return (
    String(text || "next")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen)
      .replace(/-+$/, "") || "next"
  );
}

/** hc --name requires 1-32 chars of [a-z0-9_-]. */
export function buildAgentName(mode: string, milestone: string, suffix: string = Date.now().toString(36).slice(-4)): string {
  const prefix = mode === "spec-pr" ? "spec" : "fleet";
  const maxSlug = Math.max(4, 32 - prefix.length - suffix.length - 2);
  const slug = slugify(milestone, maxSlug);
  return `${prefix}-${slug}-${suffix}`.slice(0, 32);
}

function readWorkspacesRegistry(explicitPath = ""): Record<string, WorkspaceEntry> {
  const candidates = explicitPath ? [explicitPath] : [WORKSPACES_PATH, USER_WORKSPACES_PATH];
  const merged: Record<string, WorkspaceEntry> = {};
  for (const p of candidates) {
    try {
      const data = registryWorkspaces(JSON.parse(fs.readFileSync(p, "utf8")));
      Object.assign(merged, data);
    } catch {
      // optional registry file
    }
  }
  return merged;
}

function loadWorkspace(alias: string | undefined, explicitPath = ""): WorkspaceEntry | null {
  if (!alias) return null;
  const workspaces = readWorkspacesRegistry(explicitPath);
  const ws = workspaces[alias];
  if (!ws) fail(`unknown workspace "${alias}" in workspaces registry`);
  return ws;
}

/**
 * Matches a resolved filesystem path against configured workspaces, catching `gitAllowed: false`
 * local directories even when callers pass `--cwd` without `--workspace`.
 */
export function matchWorkspaceByPath(targetDir: string, explicitPath = ""): MatchedWorkspace | null {
  const resolved = path.resolve(targetDir);
  const workspaces = readWorkspacesRegistry(explicitPath);
  let best: MatchedWorkspace | null = null;
  let bestLen = -1;
  for (const [alias, ws] of Object.entries(workspaces)) {
    if (!ws?.path) continue;
    const wsPath = path.resolve(ws.path);
    const rel = path.relative(wsPath, resolved);
    const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    if (inside && wsPath.length > bestLen) {
      best = { alias, ...ws };
      bestLen = wsPath.length;
    }
  }
  return best;
}

function resolveFile(cwd: string, maybeRel: string | undefined): string {
  if (!maybeRel) return "";
  return path.isAbsolute(maybeRel) ? maybeRel : path.resolve(cwd, maybeRel);
}

export function buildKickoffPrompt({
  mode,
  milestone,
  specRel,
  specAbs,
  adrRel,
  handoffAbs,
  workspaceAlias,
  coordinatorId,
  fleetId,
  specsGitignored = false,
}: KickoffPromptInput): string {
  const handoffLine = handoffAbs
    ? `\nRead previous milestone handoff first: \`${handoffAbs}\`.`
    : "";
  const wsLine = workspaceAlias ? `Target workspace: \`${workspaceAlias}\`.` : "";
  const fleetFlag = fleetId ? ` --fleet ${fleetId}` : "";
  const coordLine = coordinatorId
    ? ` Report milestone status, each review round verdict/blockers (especially BLOCK or P0/P1 or cross-milestone contract changes), and Needs-You escalations back to Coordinator via \`hc send ${coordinatorId} "..."\`.`
    : "";

  if (mode === "fleet") {
    const specRef = specsGitignored && specAbs ? specAbs : specRel;
    const localSpecNote = specsGitignored
      ? " (local gitignored spec: pass this absolute path to every worktree worker and never commit specs/ or git add -f specs/)"
      : "";
    return `/fleet Implement ${specRef}${localSpecNote} — **${milestone} ONLY** (fresh hc session; previous milestone is already merged on main). ${wsLine}${handoffLine} Resolve workspace via \`node ${FACTORY}/fleet/resolve-workspace.ts\`, check pressure via \`node ${FACTORY}/fleet/governor.ts --check --cwd .\`, run heavy builds/tests through \`node ${FACTORY}/fleet/slot-lock.ts run -- <cmd>\`, dispatch all workers over \`hc\` (\`hc run --bg\`, \`hc wait --children\`, \`hc send\`), run the Automatic Verification Flow (spec-verification, e2e-video-verification, design-diff, regression-check, local-subsystem-models, formal-verification, fresh-code-review), update Herdr via \`node ${FACTORY}/fleet/state.ts${fleetFlag}\`, and verify readiness with \`check-ready\`.${coordLine}`;
  }
  if (specsGitignored) {
    return `/spec-pr Write and review the local spec (specsGitignored: true, keep specs/ local on disk with no GitHub PR) for **${milestone} ONLY** from \`${adrRel}\`. ${wsLine}${handoffLine} Keep later milestones out of scope, run coverage + ste-lint + fresh /review-spec rounds over hc using \`--local${fleetFlag}\`, and notify the human when the local spec is ready for approval to start /fleet.${coordLine}`;
  }
  return `/spec-pr Write and review the Spec PR for **${milestone} ONLY** from \`${adrRel}\`. ${wsLine}${handoffLine} Keep later milestones out of scope, run coverage + ste-lint + fresh /review-spec rounds over hc${fleetFlag ? ` (passing \`${fleetFlag.trim()}\`)` : ""}, and notify the human when the Spec PR is ready to merge.${coordLine}`;
}

/** Runs hc; returns its parsed JSON (unknown until a decoder checks it), {} for no output, or { raw } for text. */
function hcRun(args: string[], timeout = 120_000): unknown {
  const out = execFileSync("hc", args, { encoding: "utf8", timeout });
  const trimmed = out.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

function hcSafe(args: string[], timeout = 15_000): unknown {
  try {
    return hcRun(args, timeout);
  } catch {
    return {};
  }
}

function cleanupTerminal(address: string): void {
  hcSafe(["kill", address], 15_000);
  hcSafe(["rm", address], 15_000);
}

/** The `hc ls` fields the duplicate guard reads. Drift in any other field changes nothing. */
const GUARD_READS = { fields: ["state", "address", "name"], labels: ["milestone"] } as const;
type GuardTerminal = HcTerminalView<(typeof GUARD_READS.fields)[number], (typeof GUARD_READS.labels)[number]>;

type GuardLs = { kind: "ok"; terminals: GuardTerminal[] } | { kind: "unavailable" } | { kind: "invalid"; error: string };

/**
 * `hc ls --json` for the duplicate guard. hc not runnable (missing, non-zero
 * exit, timeout) is "unavailable", which keeps the old behavior (nothing live).
 * An unusable reply, or ONE entry that breaks a field the guard reads, is
 * "invalid": that entry could be the duplicate, so the caller refuses to launch.
 * An entry that is exactly null is unreadable too (decodeHcLsFor skips it), so it
 * is "invalid" as well.
 */
function hcLsForGuard(args: string[]): GuardLs {
  let out: string;
  try {
    out = execFileSync("hc", args, { encoding: "utf8", timeout: 10_000 });
  } catch {
    return { kind: "unavailable" };
  }
  const res = parseHcOutput(out, (value) => {
    const entries = decodeHcLsEntries(value);
    const nullAt = entries.ok ? entries.value.indexOf(null) : -1;
    if (nullAt >= 0) return { ok: false, error: `hc ls: terminals[${nullAt}] must be an object, got null` };
    return decodeHcLsFor(value, GUARD_READS);
  });
  if (!res.ok) return { kind: "invalid", error: res.error };
  const [bad] = res.value.bad;
  return bad ? { kind: "invalid", error: bad.error } : { kind: "ok", terminals: res.value.terminals };
}

type DuplicateGuard = { ok: true; existing: GuardTerminal | null } | { ok: false; error: string };

function guardRefusal(milestone: string | undefined, error: string): string {
  return `duplicate guard cannot read hc ls --json (${error}); refusing to launch milestone "${milestone}"`;
}

function findExistingLiveMilestoneTerminal(slug: string): DuplicateGuard {
  const labeled = hcLsForGuard(["ls", "--json", "--label", `milestone=${slug}`]);
  if (labeled.kind === "invalid") return { ok: false, error: labeled.error };
  const labeledTerms = labeled.kind === "ok" ? labeled.terminals.filter((t) => t.state !== "finished") : [];
  const [firstLabeled] = labeledTerms;
  if (firstLabeled) return { ok: true, existing: firstLabeled };

  // Fallback: match by deterministic name prefix in case labels were stripped or mocked
  const all = hcLsForGuard(["ls", "--json"]);
  if (all.kind === "invalid") return { ok: false, error: all.error };
  const allTerms = all.kind === "ok" ? all.terminals : [];
  const fleetPrefix = `fleet-${slugify(slug, 20)}-`;
  const specPrefix = `spec-${slugify(slug, 21)}-`;
  const existing =
    allTerms.find(
      (t) =>
        t.state !== "finished" &&
        (t.labels?.milestone === slug ||
          (typeof t.name === "string" &&
            (t.name.startsWith(fleetPrefix) || t.name.startsWith(specPrefix)))),
    ) || null;
  return { ok: true, existing };
}

function keepInHerdrApp(terminalAddr: string): boolean {
  try {
    execFileSync("herdr-app", ["do", "terminal.keep", JSON.stringify({ terminal: terminalAddr, place: "tab" })], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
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
    // Notification is best-effort
  }
}

function checkGovernorResult(): GovernorResult {
  try {
    execFileSync(process.execPath, [GOVERNOR_PATH, "--check"], { stdio: "pipe", timeout: 15_000 });
    return { ok: true };
  } catch (caught) {
    const err = caught as { stdout?: unknown; stderr?: unknown; message?: string };
    const out = String(err.stdout || err.stderr || err.message || "").trim();
    return { ok: false, code: 1, message: `resource governor blocked launch:\n${out}` };
  }
}

function checkGovernor(): void {
  const res = checkGovernorResult();
  if (!res.ok) fail(res.message, res.code);
}

function runSelftest(): never {
  const p1 = buildKickoffPrompt({
    mode: "fleet",
    milestone: "M2: Calendar",
    specRel: "specs/004-feature/spec.md",
    handoffAbs: "/tmp/m1-handoff.md",
    workspaceAlias: "my-web-app",
  });
  if (!p1.startsWith("/fleet Implement specs/004-feature/spec.md")) {
    fail(`selftest failed: bad fleet prompt: ${p1}`, 1);
  }
  if (!p1.includes("M2: Calendar") || !p1.includes("/tmp/m1-handoff.md") || !p1.includes("hc run --bg")) {
    fail("selftest failed: missing milestone, handoff, or hc directive in fleet prompt", 1);
  }

  const p2 = buildKickoffPrompt({
    mode: "spec-pr",
    milestone: "M2: Calendar",
    adrRel: "docs/adr/0001-feature.md",
    workspaceAlias: "my-web-app",
  });
  if (!p2.startsWith("/spec-pr ") || !p2.includes("0001-feature.md")) {
    fail(`selftest failed: bad spec-pr prompt: ${p2}`, 1);
  }

  const ws = loadWorkspace("my-web-app", EXAMPLE_WORKSPACES_PATH);
  if (!ws || ws.githubRepo !== "acme/my-web-app") {
    fail("selftest failed: could not resolve my-web-app from workspaces.example.json", 1);
  }

  const localMatch = matchWorkspaceByPath("/Users/dev/notes/research/sub", EXAMPLE_WORKSPACES_PATH);
  if (!localMatch || localMatch.gitAllowed !== false) {
    fail("selftest failed: matchWorkspaceByPath did not detect gitAllowed:false local dir", 1);
  }

  const n1 = buildAgentName("fleet", "M2: Very Long Calendar Custom Workouts Milestone Name!", "abcd");
  if (!/^[a-z0-9_-]{1,32}$/.test(n1) || n1.length > 32) {
    fail(`selftest failed: invalid hc agentName ${n1}`, 1);
  }

  const pLocalFleet = buildKickoffPrompt({
    mode: "fleet",
    milestone: "M2: Calendar",
    specRel: "specs/004-feature/spec.md",
    specAbs: "/repo/specs/004-feature/spec.md",
    specsGitignored: true,
  });
  const pLocalSpec = buildKickoffPrompt({
    mode: "spec-pr",
    milestone: "M2: Calendar",
    adrRel: "docs/adr/0001-feature.md",
    specsGitignored: true,
  });
  if (
    !pLocalFleet.startsWith("/fleet Implement /repo/specs/004-feature/spec.md") ||
    !pLocalFleet.includes("never commit specs/") ||
    !pLocalSpec.includes("no GitHub PR") ||
    !pLocalSpec.includes("--local")
  ) {
    fail(`selftest failed: bad local-spec kickoff prompts`, 1);
  }

  console.log("next-milestone selftest: 6/6 passed");
  process.exit(0);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      workspace: { type: "string" },
      cwd: { type: "string" },
      milestone: { type: "string" },
      spec: { type: "string" },
      adr: { type: "string" },
      handoff: { type: "string" },
      mode: { type: "string" },
      machine: { type: "string" },
      fleet: { type: "string" },
      coordinator: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "skip-governor": { type: "boolean", default: false },
      selftest: { type: "boolean", default: false },
    },
  });

  if (values.selftest) runSelftest();

  const milestone = values.milestone;
  if (!milestone) fail("--milestone is required (e.g. --milestone \"M2: Calendar\")");
  if (!values.spec && !values.adr) fail("provide --spec <path> (for /fleet) or --adr <path> (for /spec-pr)");

  let ws: WorkspaceInfo | WorkspaceEntry | null = null;
  try {
    ws = values.workspace ? resolveWorkspace({ workspace: values.workspace }) : null;
  } catch {
    ws = loadWorkspace(values.workspace);
  }
  const cwd = path.resolve(values.cwd || ws?.path || process.cwd());
  const autoWs = resolveWorkspace({ cwd });
  const matchedByCwd = matchWorkspaceByPath(cwd);
  if (!values.machine && !fs.existsSync(cwd)) fail(`target cwd does not exist: ${cwd}`);

  const mode = values.mode || (values.spec ? "fleet" : "spec-pr");
  if (mode !== "fleet" && mode !== "spec-pr") fail(`--mode must be "fleet" or "spec-pr"`);
  if (mode === "spec-pr" && (ws?.gitAllowed === false || matchedByCwd?.gitAllowed === false || autoWs?.gitAllowed === false)) {
    const label = values.workspace || matchedByCwd?.alias || autoWs?.id || cwd;
    fail(`workspace "${label}" has gitAllowed: false — cannot run /spec-pr`);
  }

  const specAbs = resolveFile(cwd, values.spec);
  const adrAbs = resolveFile(cwd, values.adr);
  const handoffAbs = resolveFile(cwd, values.handoff);

  if (!values.machine && mode === "fleet" && (!specAbs || !fs.existsSync(specAbs))) {
    let existsInOriginMain = false;
    if (values.spec) {
      try {
        execFileSync("git", ["-C", cwd, "cat-file", "-e", `origin/main:${values.spec}`], { stdio: "ignore" });
        existsInOriginMain = true;
      } catch {
        existsInOriginMain = false;
      }
    }
    if (!existsInOriginMain) fail(`spec not found on disk or origin/main: ${values.spec}`);
  }
  if (!values.machine && mode === "spec-pr" && (!adrAbs || !fs.existsSync(adrAbs))) {
    fail(`ADR not found: ${adrAbs}`);
  }
  if (handoffAbs && !fs.existsSync(handoffAbs)) {
    fail(`handoff file not found: ${handoffAbs}`);
  }

  const slug = slugify(milestone, 24);
  const agentName = buildAgentName(mode, milestone);
  const template = mode === "fleet" ? "orchestrator" : "spec-author";
  const specRel = values.spec || "";
  const adrRel = values.adr || "";
  const fleetId = values.fleet || ws?.id || autoWs?.id || slug;
  const coordinatorId = values.coordinator || process.env.HC_TERMINAL_ID || "";
  const specsGitignored = Boolean(ws?.specsGitignored ?? matchedByCwd?.specsGitignored ?? autoWs?.specsGitignored);
  const prompt = buildKickoffPrompt({
    mode,
    milestone,
    specRel,
    specAbs,
    adrRel,
    handoffAbs,
    workspaceAlias: values.workspace || matchedByCwd?.alias || autoWs?.id,
    coordinatorId,
    fleetId,
    specsGitignored,
  });

  const hcArgs = [
    "run",
    "--bg",
    "--outlive-parent",
    "--no-parent",
    "--keep",
    "--json",
    "--name",
    agentName,
    "--cwd",
    cwd,
    "--label",
    `role=${mode}`,
    "--label",
    `milestone=${slug}`,
  ];
  if (values.machine) hcArgs.push("--on", values.machine);
  hcArgs.push(template, prompt);

  if (values["dry-run"]) {
    if (!values["skip-governor"]) checkGovernor();
    const guard = findExistingLiveMilestoneTerminal(slug);
    if (!guard.ok) fail(guardRefusal(values.milestone, guard.error), 1);
    const existing = guard.existing;
    if (existing) {
      fail(`milestone "${values.milestone}" already has a live hc terminal: ${existing.address || existing.name}`, 1);
    }
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          runtime: "hc",
          mode,
          template,
          milestone: values.milestone,
          workspace: values.workspace || matchedByCwd?.alias || null,
          repo: ws?.githubRepo || matchedByCwd?.githubRepo || null,
          machine: values.machine || "local",
          cwd,
          agentName,
          hcCommand: ["hc", ...hcArgs.slice(0, -1), "<prompt>"],
          prompt,
        },
        null,
        2,
      ),
    );
    return;
  }

  const launchResult = withFileLock(LAUNCH_LOCK, (): LaunchResult => {
    if (!values["skip-governor"]) {
      const gov = checkGovernorResult();
      if (!gov.ok) return gov;
    }

    const guard = findExistingLiveMilestoneTerminal(slug);
    if (!guard.ok) return { ok: false, code: 1, message: guardRefusal(values.milestone, guard.error) };
    const existing = guard.existing;
    if (existing) {
      return {
        ok: false,
        code: 1,
        message: `milestone "${values.milestone}" already has a live hc terminal (${existing.address || existing.name}); refusing to spawn duplicate`,
      };
    }

    // Reads only hc's address and first_message.sent/reason: drift in any other field (such as `name`)
    // never hides a failed delivery, so the --keep terminal is always cleaned up (NoOrphanedKeepTerminal).
    const launched = readHcLaunch(hcRun(hcArgs));
    const address = launched.address || agentName;
    if (launched.undelivered) {
      cleanupTerminal(address);
      return {
        ok: false,
        code: 2,
        message: `hc launched ${address} (${agentName}) but failed to deliver prompt (${launched.undelivered.reason || "unknown"}); cleaned up terminal`,
      };
    }
    return { ok: true, address };
  });

  if (!launchResult.ok) fail(launchResult.message, launchResult.code);
  const { address } = launchResult;
  const docked = keepInHerdrApp(address);

  // Sync Herdr Multi-Fleet View state atomically in one locked transaction
  const targetStatePath = resolveStatePath("", { fleetId });
  updateStateFile((state) => {
    state.fleetId = fleetId;
    state.kind = ws?.kind || autoWs?.kind || "code";
    state.targetCwd = cwd;
    if (coordinatorId) state.coordinatorPane = coordinatorId;
    if (values.workspace || matchedByCwd?.alias || autoWs?.id) {
      state.targetWorkspace = values.workspace || matchedByCwd?.alias || autoWs.id;
    }
    if (ws?.githubRepo || matchedByCwd?.githubRepo || autoWs?.githubRepo) {
      state.targetRepo = ws?.githubRepo || matchedByCwd?.githubRepo || autoWs.githubRepo;
    }
    state.milestone = milestone;
    state.orchestrator = {
      ...(state.orchestrator || { model: "Opus 5.5 high" }),
      pane: address,
      status: "working",
    };
    const laneObj: Lane = {
      id: slug,
      title: milestone,
      status: "running",
      terminal: address,
      note: `hc ${address} (${agentName})`,
      updatedAt: Date.now(),
    };
    const idx = state.lanes.findIndex((l) => l.id === slug);
    if (idx >= 0) state.lanes[idx] = laneObj;
    else state.lanes.push(laneObj);
  }, targetStatePath);

  notifyMac(`Next milestone started: ${values.milestone}`, `Fresh ${mode} session running in Herdr (${address})`);

  console.log(
    JSON.stringify(
      {
        launched: true,
        runtime: "hc",
        mode,
        template,
        milestone: values.milestone,
        agentName,
        address,
        dockedInHerdrApp: docked,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => fail((err as Error | null)?.message || String(err)));
}
