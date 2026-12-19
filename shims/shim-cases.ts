/**
 * The shim inventory and the invocations prove-shims.ts runs through each shim
 * and its `.ts` file. Every fixture here is synthetic and lives in a temp dir.
 */
import fs from "node:fs";
import path from "node:path";

export type CaseDirs = { root: string; home: string; work: string; repo: string };

export type ShimStep = {
  /** Arguments after the script path. `{home}`, `{work}` and `{repo}` are replaced. */
  args: string[];
  stdin?: string;
  /** Default: the case's empty temp work dir. */
  cwd?: "work" | "repo";
  env?: Record<string, string>;
};

export type ShimCase = {
  steps: ShimStep[];
  /** Writes synthetic fixtures into the fresh temp dirs before each run. */
  setup?: (dirs: CaseDirs) => void;
  /** The `.ts` run's last step must print this (stdout + stderr). Proves the CLI ran. */
  expect?: RegExp;
  expectStatus?: number;
  /** Live readings (clock, RAM, disk) that differ between two runs; replaced by `<masked>` on both sides. */
  mask?: RegExp[];
  /** Also run through a temp symlink to the repo root, like `~/.software-factory`. */
  viaSymlink?: boolean;
  timeoutMs?: number;
};

export type ShimSpec = {
  /** Repo-relative path of the `.mjs` shim. */
  shim: string;
  /** True when importing the module has no side effects (it guards its CLI). */
  importable: boolean;
  cases: ShimCase[];
};

const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

const view = (name: string): ShimSpec => ({
  shim: `verification/factory-control-plane/${name}.view.mjs`,
  importable: true,
  cases: [],
});

const SAFE_PRE_TOOL = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "ls -la" },
});

// Built from parts so this file's text never matches the live guard's own patterns.
const BLOCKED_PRE_TOOL = JSON.stringify({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: ["git", "push", `--${"force"}`, "origin", "main"].join(" ") },
});

const SYNTHETIC_QUOTA = JSON.stringify({
  samples: [
    { org: "00000000-0000-4000-8000-00000000000a", t: 1700000000, u: { fh: 0.42, sd: 0.17 } },
    { org: "00000000-0000-4000-8000-00000000000b", t: 1700000100, u: { fh: 12, sd: 64 } },
  ],
});

const SYNTHETIC_FLEET = JSON.stringify({
  fleetId: "demo-fleet",
  kind: "code",
  milestone: "M1: Demo",
  lanes: [
    { id: "lane-a", title: "Demo lane", status: "running", note: "building", terminal: "term-a1" },
    { id: "lane-b", title: "Blocked lane", status: "blocked", note: "needs a decision" },
  ],
  questions: [{ id: "q1", text: "Pick a database?", answered: false }],
  gates: {},
  crons: [],
});

export const SHIM_CASES: ShimSpec[] = [
  {
    shim: "fleet/resolve-workspace.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--cwd", "{work}"] }], expect: /"kind"/, viaSymlink: true },
      { steps: [{ args: ["--cwd", "{repo}"], cwd: "repo" }], expect: /"kind"/ },
    ],
  },
  {
    shim: "fleet/state.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["list"] }], expect: /\S/ },
      {
        steps: [
          { args: ["--fleet", "demo-fleet", "set-lane", "--id", "lane-a", "--title", "Demo lane", "--status", "queued"] },
          { args: ["--fleet", "demo-fleet", "set-gate", "--gate", "static-and-lint-checks", "--status", "pass", "--sha", "0123abcd"] },
          { args: ["--fleet", "demo-fleet", "show"] },
          { args: ["--fleet", "demo-fleet", "check-ready", "--sha", "0123abcd"] },
          // No hc on PATH: reconcile must leave the lanes alone.
          { args: ["--fleet", "demo-fleet", "reconcile"] },
          // Structured ask + reconcile-questions parity through the .mjs shim.
          { args: ["--fleet", "demo-fleet", "ask", "--topic", "shim-topic", "--kind", "decision", "--owner", "operator", "--text", "Shim question"] },
          { args: ["--fleet", "demo-fleet", "reconcile-questions", "--fleet", "demo-fleet"] },
          // An empty --fleet never resolves to an empty state path.
          { args: ["--fleet=", "show"] },
        ],
        expect: /\S/,
        mask: [ISO_TIME, /"(updatedAt|createdAt)": \d+/g],
        viaSymlink: true,
      },
    ],
  },
  {
    shim: "fleet/quota.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--short"] }], expect: /no quota history/ },
      { steps: [{ args: [] }], expect: /"accounts"/ },
      {
        setup: (d) => writeFixture(d.home, "Library/Application Support/Claude/plan-usage-history.json", SYNTHETIC_QUOTA),
        steps: [{ args: ["--short"] }, { args: [] }],
        expect: /"fiveHourPct": 42/,
        mask: [/"sampledAgo": "[^"]*"/g],
      },
    ],
  },
  {
    shim: "fleet/governor.mjs",
    importable: false,
    cases: [
      {
        steps: [{ args: ["--check", "--cwd", "{work}"] }],
        expect: /"neverDeletesWork": true/,
        mask: [ISO_TIME, /"(ramUsedPct|diskFreeGB|status|ramCritical|diskCritical|action)": [^,\n]+/g],
      },
    ],
  },
  {
    shim: "fleet/slot-lock.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--selftest"] }], expect: /slot-lock selftest: \d+\/\d+ passed/, viaSymlink: true },
      { steps: [{ args: ["status"] }], expect: /\S/ },
      { steps: [{ args: ["run", "--label", "shim-proof", "--", "/bin/echo", "hello"] }], expect: /hello/ },
    ],
  },
  {
    shim: "fleet/spec-review.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--selftest"] }], expect: /spec-review selftest: \d+\/\d+ passed/, viaSymlink: true },
      { steps: [{ args: ["no-such-command"] }], expect: /use coverage, review, ready, clear, or --selftest/ },
      {
        setup: (d) => {
          writeFixture(d.work, "adr.md", "- **D-001** choice\n- **B1** rule\n- **B2** other\n");
          writeFixture(d.work, "feature/spec.md", "Covers D-001 and B1.\n");
        },
        steps: [{ args: ["coverage", "--adr", "{work}/adr.md", "--spec", "{work}/feature"] }],
        expect: /"missing": \[\s*"B2"\s*\]/,
        expectStatus: 10,
      },
    ],
  },
  {
    shim: "fleet/next-milestone.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--selftest"] }], expect: /next-milestone selftest: \d+\/\d+ passed/, viaSymlink: true },
      {
        setup: (d) => writeFixture(d.work, "spec.md", "# Demo spec\n"),
        steps: [{ args: ["--milestone", "M9: Demo", "--spec", "spec.md", "--cwd", "{work}", "--skip-governor", "--dry-run"] }],
        expect: /"dryRun": true/,
        // The agent name ends in a time-based suffix.
        mask: [/fleet-m9-demo-[a-z0-9]{4}/g],
        viaSymlink: true,
      },
      {
        setup: (d) => writeFixture(d.work, "adr.md", "# Demo ADR\n"),
        steps: [{ args: ["--milestone", "M9: Demo", "--adr", "adr.md", "--cwd", "{work}", "--skip-governor", "--dry-run"] }],
        expect: /gitAllowed: false/,
        expectStatus: 2,
      },
    ],
  },
  {
    shim: "herdr-plugin/bin/fleet-view-tui.mjs",
    importable: true,
    cases: [
      {
        setup: (d) => writeFixture(d.home, ".fleet/fleets/demo-fleet.json", SYNTHETIC_FLEET),
        steps: [{ args: ["--once"] }],
        expect: /Pick a database\?/,
        // Live machine readings (CPU, RAM, disk, process count) and the age line.
        mask: [/^.*(?:MACHINE|CPU |RAM |agent processes:|updated \d).*$/gm],
        viaSymlink: true,
      },
    ],
  },
  view("StateStore"),
  view("MultiFleetStore"),
  view("SlotLock"),
  view("VerificationGateAndMessaging"),
  view("MilestoneHandoff"),
  view("SpecReviewLifecycle"),
  {
    shim: "verification/factory-control-plane/check-parsers.mjs",
    importable: false,
    // The parser checks start the real scripts many times: minutes on a busy host, so the guard suite's limit.
    cases: [
      { steps: [{ args: [] }], expect: /PROVED \(in grammar\)\] HcJsonContractFixtures/, expectStatus: 0, timeoutMs: 600_000 },
      { steps: [{ args: ["--json"] }], expect: /"passed"/, expectStatus: 0, timeoutMs: 600_000 },
    ],
  },
  {
    shim: "verification/factory-control-plane/verify.mjs",
    importable: false,
    cases: [{ steps: [{ args: ["--parsers-only"] }], expect: /RESULT: ALL CHECKS PROVED/, expectStatus: 0, timeoutMs: 600_000 }],
  },
  {
    shim: ".claude/skills/design-diff/scripts/capture-playwright.mjs",
    importable: false,
    cases: [
      { steps: [{ args: ["--help"] }], expect: /Usage: capture-playwright/, expectStatus: 0 },
      { steps: [{ args: ["capture", "--target", "board.html"] }], expect: /--out <dir> is required/, expectStatus: 2 },
      // No Playwright next to the temp cwd: the loader error, exit 1.
      { steps: [{ args: ["capture", "--target", "board.html", "--out", "{work}/out"] }], expect: /Could not resolve `playwright`/, expectStatus: 1 },
    ],
  },
  {
    shim: ".claude/hooks/secret-and-safety-guard.mjs",
    importable: true,
    cases: [
      { steps: [{ args: ["--selftest"] }], expect: /selftest: \d+\/\d+ passed/, expectStatus: 0, viaSymlink: true },
      { steps: [{ args: ["pre-tool"], stdin: SAFE_PRE_TOOL }], expectStatus: 0, viaSymlink: true },
      // Fail-closed paths: a block is exit 2 with the reason on stderr.
      { steps: [{ args: ["pre-tool"], stdin: BLOCKED_PRE_TOOL }], expect: /fleet guardrail BLOCKED/, expectStatus: 2, viaSymlink: true },
      { steps: [{ args: ["pre-tool"], stdin: "{not json" }], expect: /BLOCKED: malformed-json/, expectStatus: 2, viaSymlink: true },
      // Empty stdin is allowed today (exit 0); the shim must not change that.
      { steps: [{ args: ["pre-tool"], stdin: "" }], expectStatus: 0 },
    ],
  },
  {
    shim: "verification/safety-guard/verify-guard.mjs",
    importable: false,
    cases: [
      { steps: [{ args: [] }], expect: /Failures: 0/, expectStatus: 0, timeoutMs: 600_000 },
      // The full guard suite against the hook's .mjs shim (evaluate + CLI cases through the shim).
      {
        steps: [{ args: ["--guard", "{repo}/.claude/hooks/secret-and-safety-guard.mjs"] }],
        // Positive proof that the shim (not the default .ts) was the guard under test.
        expect: /Guard under test: .*secret-and-safety-guard\.mjs[\s\S]*Failures: 0/,
        expectStatus: 0,
        timeoutMs: 600_000,
      },
    ],
  },
];

/** Writes a file under `dir`, creating parent folders. For case `setup` hooks. */
export function writeFixture(dir: string, rel: string, text: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
