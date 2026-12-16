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
        ],
        expect: /\S/,
        mask: [ISO_TIME, /"updatedAt": \d+/g],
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
    ],
  },
  {
    shim: "fleet/next-milestone.mjs",
    importable: true,
    cases: [{ steps: [{ args: ["--selftest"] }], expect: /next-milestone selftest: \d+\/\d+ passed/, viaSymlink: true }],
  },
  {
    shim: "herdr-plugin/bin/fleet-view-tui.mjs",
    importable: true,
    cases: [],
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
    cases: [{ steps: [{ args: ["--json"] }], expect: /"passed"/ }],
  },
  {
    shim: "verification/factory-control-plane/verify.mjs",
    importable: false,
    cases: [{ steps: [{ args: ["--parsers-only"] }], expect: /\S/ }],
  },
  {
    shim: ".claude/skills/design-diff/scripts/capture-playwright.mjs",
    importable: false,
    cases: [{ steps: [{ args: ["--help"] }], expect: /\S/ }],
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
    cases: [{ steps: [{ args: [] }], expect: /\S/, timeoutMs: 600_000 }],
  },
];

/** Writes a file under `dir`, creating parent folders. For case `setup` hooks. */
export function writeFixture(dir: string, rel: string, text: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
