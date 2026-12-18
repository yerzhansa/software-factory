# Software Factory

A portable, formally verified **Multi-Fleet Agentic Software Factory** control plane built around Claude Code, [`hc` (`herdr-core`)](https://github.com/herdr-dev/herdr), `spec-kit`, fresh read-only review gates, element-by-element visual diffing (`design-diff`), deterministic safety hooks, and TLA+/TLC proofs.

One global control plane that works from **any folder** — **1 thin Layer-1 Coordinator** (`/coordinator`) supervising **N independent fleets** (`~/.fleet/fleets/<id>.json`), covering both **code repositories** (`kind: "code"`) and **local non-git tracks** (`kind: "local"`, `gitAllowed: false`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/factory-dark.svg">
  <img src="assets/factory-light.svg" width="960" alt="You work with /grill-me on a decision record split into milestones, then /spec-pr writes the spec and runs up to four fresh /review-spec rounds. Once you merge the spec and start /fleet, UI changes go through /design-gate in Claude Design with a fresh review, and complex state goes through TLA+ modeling with an independent audit before coding starts. Up to six developer agents build in separate worktrees, each with a fresh reviewer, before opening a pull request to main. Fresh agents isolated from the builders run up to seven checks; if they find a serious bug, builders fix it and re-run, and check-ready only passes when every check is green on the latest commit. /fleet merges on green CI and starts the next milestone automatically in a fresh session, while releases and deploys wait for you. /coordinator watches multiple fleets at once, and an optional safety hook blocks secret reads and destructive commands.">
</picture>

## Live Workspace in Herdr

`/coordinator` running in Claude Code on the left, paired with the `software-factory.fleet-view` multi-fleet side panel on the right tracking active fleets, lanes, pull requests, `hc` agents, quota, and machine health.

<img src="assets/herdr-coordinator-tui.png" width="960" alt="Herdr window split into two panes. On the left, a Claude Code session running /coordinator tracks three active fleets and receives an hc message from an orchestrator. On the right, the live Multi-Fleet TUI side panel shows quota across two accounts, Needs You status, three tracked fleets with running and queued lanes, five open pull requests, seven live hc agents, and CPU and RAM usage.">

---

## Architecture Overview

### 1. Specification & Review Engine (`.claude/skills/` + `.specify/`)
- **`/grill-me`** — Grounded one-question-at-a-time specification interview with live repo inspection, domain glossary, automatic milestone splitting (`M1`, `M2`, …), and MADR 4.0 ADR output (`docs/adr/`).
- **`/spec-pr`** — Takes an accepted ADR to a human-ready spec: writes `spec.md`, runs `/humanizer` + `/asd-ste100` (`ste-lint.py`), checks 100% ADR decision/behavior coverage (`fleet/spec-review.ts coverage`), and runs fresh isolated `/review-spec` rounds over `hc`. Opens a draft Spec PR when `specs/` is tracked, or stays local on disk (`--local`, no PR) automatically when `specs/` is gitignored (`specsGitignored: true`).
- **`spec-kit` v1.5.0** — `.specify/` scripts/templates + all 9 skills: `/speckit-constitution`, `/speckit-specify`, `/speckit-clarify`, `/speckit-plan`, `/speckit-tasks`, `/speckit-analyze`, `/speckit-checklist`, `/speckit-implement`, `/speckit-converge`.
- **`review-kit`** (5 read-only stages; credits in `.claude/skills/review-kit-format.md`):
  - `/review-spec` — Product value, untestable requirements, adversarial triggers, security, cross-spec consistency
  - `/review-plan` — 1:1 requirement-to-design coverage, failure modes, constitution check
  - `/review-tasks` — Requirement + test-task coverage + phantom `[X]` completion detector
  - `/review-impl` — Exact `0–100%` Spec Adherence Score + code-to-spec traceability & drift audit
  - `/review-pr` — 5-pass Staff PR merge gate + file change-history audit (blocks only on high-confidence `P0`/`P1`, max 3–4 rounds)
- **`/humanizer`** (MIT) + **`/asd-ste100`** (MIT, with `ste-lint.py`) — Keep specs and PR descriptions concise and scannable.

### 2. Multi-Fleet Orchestrator & Automatic Verification (`fleet/` + `.claude/skills/`)
- **`/coordinator`** — Single ultra-thin Layer-1 foreman watching all active fleets (`~/.fleet/fleets/*.json`), checking quota (`fleet/quota.ts`), steering fleets over `hc send`, and surfacing only human decisions.
- **`/fleet`** — Orchestrates ephemeral `hc` workers per milestone with:
  - **Zero-registration workspace auto-discovery** (`fleet/resolve-workspace.ts`): detects git root, GitHub remote, `docs/` and `specs/` gitignore rules (`docsGitignored`, `specsGitignored`), and optional private overrides in `~/.fleet/repos/<id>.json` or `~/.fleet/workspaces.json`.
  - **Mandatory Automatic Verification Flow** on every single PR to `main` and every umbrella PR: `spec-verification`, `e2e-video-verification` (blind video review), `design-diff` (element-by-element parity + boxed `board.png` + WCAG AA + focus + `break-ui`), `regression-check`, `local-subsystem-models`, `formal-verification`, and isolated `fresh-code-review`.
  - **SHA-stamped readiness gate** (`fleet/state.ts set-gate` / `check-ready --sha <headSha>`): repair commits automatically invalidate stale gate approvals.
  - **Deterministic Resource Governor** (`fleet/governor.ts` + `fleet/governor.json`) and **atomic heavy-run slot lock** (`fleet/slot-lock.ts`, max 2 concurrent local builds/E2E/TLC runs with stale-PID recovery).
  - **Auto-chained next milestones** (`fleet/next-milestone.ts`): launches `M2`, `M3`, … in a clean Herdr session automatically after `M1` merges.
- **`/design-gate` & `/design-diff`** — Pre-build design grounding + headless Playwright element-by-element visual diffing (`capture-playwright.ts` + `compare.py --pixel --pairs` → boxed `board.png` + `wcag.json`).
- **Herdr Multi-Fleet TUI Panel** (`herdr-plugin/`) — Zero-dependency ANSI side panel showing all active fleets, lanes, open PRs, `Needs You` questions, quota, and live `hc` agents.

### 3. Deterministic Safety Hooks & Formal Verification (`verification/`)
- **Secret & Destructive-Action Guard** (`.claude/hooks/secret-and-safety-guard.ts`): `PreToolUse` + `UserPromptSubmit` hook blocking `.env*`/`.ssh`/`.aws` reads, literal secrets across all edit tools/prompts, recursive shell-wrapper destructive `rm`/git/DB/cloud commands, `gh pr merge --admin`, and mock-server env unsets.
- **Formally Verified Control Plane (`bash fleet/check-factory.sh`):**
  - **6 TLA+ / TLC models** (`StateStore`, `MultiFleetStore`, `SlotLock`, `VerificationGateAndMessaging`, `MilestoneHandoff`, `SpecReviewLifecycle`) + **29 real JS parser, `hc` contract and call-site checks** (`check-parsers.ts`).
  - **1,200+ combinatorial safety-guard bypass & non-interference tests** (`verification/safety-guard/verify-guard.ts`) + built-in selftests.
- **Ready-to-Use Herdr Agent Templates (`herdr-templates/`):** 8 role templates (`coordinator`, `orchestrator`, `spec-author`, `spec-reviewer`, `developer`, `reviewer`, `tester`, `researcher`) linked by `./install.sh` into `~/.config/herdr-core/templates/`.

---

## Quick Start

> For prerequisites, `~/.claude/settings.json` permissions, private `~/.fleet/repos/<id>.json` examples, optional companion skills, and troubleshooting, read **[SETUP.md](SETUP.md)**.

### 1. Prerequisites
- **Required:** [Claude Code](https://docs.anthropic.com/en/docs/claude-code), Node.js 22.18+ (runs the `.ts` files directly with built-in type stripping, no build step), `git`, [GitHub CLI (`gh`)](https://cli.github.com/), and [Herdr (`hc`)](https://github.com/herdr-dev/herdr).
- **Optional:** Python 3 + Pillow (`~/.fleet/venv`) for boxed `design-diff` boards, Playwright for headless visual diffing, Java 21+ + `tla2tools.jar` for local TLA+ proofs.

### 2. Install & Verify Wiring
Clone anywhere and run the installer. It links `~/.software-factory`, exposes all 24 skills to `~/.claude/skills` and `~/.agents/skills`, links the 8 Herdr templates into `~/.config/herdr-core/templates/`, creates `~/.fleet/`, and links the Herdr TUI plugin when `herdr` is installed:

```bash
git clone https://github.com/yerzhansa/software-factory.git
cd software-factory
./install.sh
./install.sh --check
```

Private per-machine configs live under `~/.fleet/` (`~/.fleet/repos/<id>.json`, `~/.fleet/workspaces.json`, `~/.fleet/fleets/<id>.json`) and never enter this repository. Zero-registration auto-discovery works from any folder without them; see [SETUP.md](SETUP.md#4-keep-personal-and-repo-configs-in-fleet) for examples.

### 3. Wire the Global Safety Hook (Recommended)
Add the deterministic `PreToolUse` and `UserPromptSubmit` hooks (plus `Read(~/.software-factory/**)` permissions) to `~/.claude/settings.json` — full copy-paste snippet in [SETUP.md](SETUP.md#3-wire-claudesettingsjson):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.software-factory/.claude/hooks/secret-and-safety-guard.ts\" pre-tool"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.software-factory/.claude/hooks/secret-and-safety-guard.ts\" prompt"
          }
        ]
      }
    ]
  }
}
```

### 4. Run the Workflow
1. **Grill → ADR:** In any project folder, run `/grill-me <feature idea>` and answer one question at a time until it saves an ADR and kicks off `/spec-pr`.
2. **Review & Approve Spec:** Review top-level behaviors and the Mermaid diagram on the draft Spec PR and merge — or reply `"go"` in chat when `specs/` is gitignored locally (`specsGitignored: true`).
3. **Orchestrate & Verify:** Run `/fleet Implement specs/001-<slug>/spec.md` (or run `/coordinator` in a dedicated Herdr pane to supervise multiple fleets at once).
4. **Dock the Live Multi-Fleet View in Herdr:**
   - **Herdr.app (macOS GUI):**
     ```bash
     herdr-app do terminal.open '{"place":"right","name":"fleet-view-tui","folder":"'"$HOME"'/.software-factory","argv":["'"$(command -v node)"'","'"$HOME"'/.software-factory/herdr-plugin/bin/fleet-view-tui.ts"]}'
     ```
     Run it in a shell where `node` is on PATH and is not an alias or function; otherwise `$(command -v node)` is empty or wrong.
   - **`herdr` TUI plugin:**
     ```bash
     herdr plugin link ~/.software-factory/herdr-plugin
     herdr plugin pane open --plugin software-factory.fleet-view --entrypoint pane --placement split --direction right --cwd ~/.software-factory --no-focus
     ```

### 5. Self-Verify Locally
Verify all 6 TLA+ models (requires Java + `tla2tools.jar` via `mise` or `TLA2TOOLS`/`JAVA` env vars), 8 JS property checks, 1,200+ safety-guard cases, slot-lock, and selftests:

```bash
npm ci   # once: installs TypeScript for the `tsc --noEmit` step
bash fleet/check-factory.sh
```
