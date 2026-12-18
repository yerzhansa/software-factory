# Setup Guide

This guide walks through setting up Software Factory on a fresh machine, keeping all machine-specific settings private under `~/.fleet/` while sharing the control plane from `~/.software-factory`.

## 1. Prerequisites

| Tool | Required? | Purpose |
| --- | --- | --- |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`) | Required | Runs the orchestrator, coordinator, builder, and reviewer sessions |
| [Node.js](https://nodejs.org/) 22.18+ | Required | Runs `fleet/*.ts`, safety hooks, and the Herdr TUI panel directly (built-in type stripping, no build step) |
| `git` + [GitHub CLI (`gh`)](https://cli.github.com/) | Required | Worktrees, PR creation, CI checks, and `--attach` media uploads (`gh auth login`) |
| [Herdr](https://github.com/herdr-dev/herdr) (`hc` / `herdr`) | Required for `/fleet`, `/coordinator`, `/spec-pr` | Spawns and messages background agent terminals (`hc run`, `hc wait`, `hc send`) |
| Python 3 + Pillow (`~/.fleet/venv`) | Optional | Generates boxed `board.png` visual comparisons in `/design-diff` |
| Playwright | Optional | Runs headless browser captures in `/design-diff` |
| Java 21+ + `tla2tools.jar` | Optional | Runs local TLA+/TLC proofs in `bash fleet/check-factory.sh` |
| Remote SSH host paired in Herdr | Optional | Offloads heavy builds/tests via `hc run --on <machine>` |

## 2. Install and check

Clone the repo anywhere and run the installer:

```bash
git clone https://github.com/yerzhansa/software-factory.git
cd software-factory
./install.sh
```

`./install.sh` does four things:
1. Links `~/.software-factory` to your clone.
2. Links all 24 bundled skills into `~/.claude/skills/` and `~/.agents/skills/`.
3. Links the 8 Herdr agent templates (`coordinator`, `orchestrator`, `spec-author`, `spec-reviewer`, `developer`, `reviewer`, `tester`, `researcher`) into `~/.config/herdr-core/templates/` without overwriting any custom files you already edited (pass `--force` to replace them).
4. Creates `~/.fleet/{fleets,repos,slots}` and links the `software-factory.fleet-view` plugin if `herdr` is installed.

Run the read-only preflight check to confirm everything is wired:

```bash
./install.sh --check
```

### Customizing template models

Each template under `herdr-templates/` defaults to `claude --model claude-opus-5-5 --effort high`. To use a different model or effort level for a role without editing tracked files, replace that template's symlink in `~/.config/herdr-core/templates/<role>.md` with a regular file. Future `./install.sh` runs leave regular files untouched.

## 3. Wire `~/.claude/settings.json`

`install.sh` never modifies your personal `~/.claude/settings.json`. Add two things there:

1. **The safety hook** (`PreToolUse` and `UserPromptSubmit`), which blocks secret reads (`.env*`, `.ssh`, `.aws`), literal secret writes, recursive destructive `rm`/git/DB/cloud commands, and `gh pr merge --admin`.
2. **Read permission** for `~/.software-factory/**`, so Claude Code does not prompt on every skill or script read.

Merge this into `~/.claude/settings.json` (replace `/path/to/your/home` with your `$HOME` path if your hook shell does not expand `$HOME`):

```json
{
  "permissions": {
    "allow": [
      "Read(~/.software-factory/**)",
      "Read(~/.agents/skills/**)"
    ],
    "additionalDirectories": [
      "~/.software-factory",
      "~/.agents/skills"
    ]
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Read|Edit|Write|MultiEdit|NotebookEdit|Bash|Grep|Glob",
        "hooks": [
          {
            "type": "command",
            "command": "\"$(command -v node || echo /usr/local/bin/node)\" \"$HOME/.software-factory/.claude/hooks/secret-and-safety-guard.ts\" pre-tool",
            "timeout": 5
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "\"$(command -v node || echo /usr/local/bin/node)\" \"$HOME/.software-factory/.claude/hooks/secret-and-safety-guard.ts\" prompt",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

If you use `nvm` or `mise` and Claude Code launches hooks from a non-interactive shell without Node on `PATH`, put your absolute Node binary path as the fallback after `|| echo` (for example `/Users/you/.nvm/versions/node/v24.x.x/bin/node`).

## 4. Keep personal and repo configs in `~/.fleet/`

All machine-specific paths, private design rules, and live fleet state stay under `~/.fleet/` on your machine and never enter this repository:

```text
~/.fleet/
├── fleets/           # auto-managed live state per fleet (<fleet-id>.json)
├── repos/            # optional per-repo private config (<id>.json)
├── workspaces.json   # optional alias map (copied from fleet/workspaces.example.json)
├── slots/            # atomic heavy-run slot lock (auto-managed)
└── venv/             # optional Python venv with Pillow for design-diff
```

Zero-registration auto-discovery works from any folder without creating any file in `~/.fleet/`. Add files under `~/.fleet/repos/` only when a project needs custom rules.

### Example: code repo with design tokens and local checks

Save as `~/.fleet/repos/my-app.json`:

```json
{
  "id": "my-app",
  "kind": "code",
  "path": "/Users/you/projects/my-app",
  "githubRepo": "org/my-app",
  "worktreeDir": "/Users/you/projects/my-app/.worktrees",
  "gitAllowed": true,
  "docsGitignored": false,
  "specsGitignored": false,
  "readOnStart": ["CLAUDE.md", "AGENTS.md", "src/styles/tokens.css"],
  "designSystem": {
    "tokens": "src/styles/tokens.css",
    "fontSizesPx": [12, 14, 16, 20, 24],
    "radiiPx": [4, 8, 12, 9999],
    "helperCopyMaxWords": 18
  },
  "localTlaCommand": "pnpm check:tla:changed",
  "mutationCommand": "pnpm test:mutate:diff",
  "defaultSpecDir": "/Users/you/projects/my-app/specs"
}
```

### Example: non-git local folder (research, writing, personal plans)

Save as `~/.fleet/repos/research.json`:

```json
{
  "id": "research",
  "kind": "local",
  "path": "/Users/you/notes/research",
  "gitAllowed": false,
  "readOnStart": ["/Users/you/notes/research/STATE.md"],
  "stateFile": "/Users/you/notes/research/STATE.md"
}
```

Verify how any folder resolves:

```bash
node ~/.software-factory/fleet/resolve-workspace.ts --cwd /path/to/your/folder
```

### Global alias map (optional)

If you want short aliases across several repos or folders (used by `--workspace <alias>`), copy the example file and edit it locally:

```bash
cp ~/.software-factory/fleet/workspaces.example.json ~/.fleet/workspaces.json
```

## 5. Bundled skills vs optional companion skills

`./install.sh` installs **24 skills** bundled with this repo:
- Orchestration and spec flow: `/coordinator`, `/fleet`, `/grill-me`, `/spec-pr`
- `spec-kit`: `/speckit-constitution`, `/speckit-specify`, `/speckit-clarify`, `/speckit-plan`, `/speckit-tasks`, `/speckit-analyze`, `/speckit-checklist`, `/speckit-implement`, `/speckit-converge`
- `review-kit`: `/review-spec`, `/review-plan`, `/review-tasks`, `/review-impl`, `/review-pr`
- Design and writing: `/design-gate`, `/design-diff`, `/humanizer`, `/asd-ste100`
- Factory self-verification: `/verify-factory-control-plane`, `/verify-safety-guard`

Some optional verification gates in `/fleet` and `/design-gate` can also invoke companion skills if you have them installed in `~/.agents/skills/` or `~/.claude/skills/`:
- **UI polish and stress testing:** `impeccable`, `emil-design-eng`, `break-ui`
- **E2E video review:** `e2e-verification`
- **Formal modeling and statecharts:** `create-formal-verification-skill`, `maintain-formal-verification-skill`, `statechart`

If a companion skill is not installed, `/fleet` runs the bundled checks and falls back to plain instructions for that gate. Note: if you install formal-verification skills that set `disable-model-invocation: true`, make sure your worker-callable copy allows model invocation so `/fleet` verifier lanes can load it.

## 6. Optional add-ons

### Boxed visual diffs (`design-diff` `board.png`)

```bash
python3 -m venv ~/.fleet/venv
~/.fleet/venv/bin/pip install pillow
```

For headless HTML/DOM captures with `capture-playwright.ts`, ensure Playwright and Chromium are installed in your target repo (or globally).

### Multi-Fleet TUI side panel in Herdr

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

### Local TLA+ self-verification (`check-factory.sh`)

Run `npm ci` once in `~/.software-factory` first: `check-factory.sh` type-checks the code with `tsc --noEmit` from `node_modules`. The factory itself has no runtime dependencies.

Running `bash ~/.software-factory/fleet/check-factory.sh` runs `tsc --noEmit`, all 6 TLA+ models, 29 parser, `hc` contract and `hc` call-site checks, 1,237 safety-guard cases (on the `.ts` hook and through its `.mjs` shim), the built-in selftests, and the `.mjs` shim proof. To enable the TLA+ step, install Java 21+ and download `tla2tools.jar`, then set `TLA2TOOLS=/path/to/tla2tools.jar` (or place it where `verification/factory-control-plane/verify.ts` checks).

### Remote machine offload (`--on <machine>`)

If you pair a second machine in Herdr (visible in `hc ls --json` under `machines`), `/fleet` can offload heavy builds, E2E suites, and TLC runs there via `hc run --on <machine>` so your main laptop stays responsive.

## 7. Troubleshooting

- **`hc run ... developer` says template not found:** Run `./install.sh` and check `ls ~/.config/herdr-core/templates/`.
- **Safety hook fails with `node: command not found`:** Use the absolute path to your Node binary in `~/.claude/settings.json` (see section 3).
- **`design-diff` skips `board.png`:** Install Pillow into `~/.fleet/venv` (section 6) and re-run `./install.sh --check`.
- **Stale `"running"` lanes after a crash or reboot:** Run `node ~/.software-factory/fleet/state.ts --fleet <id> reconcile`.
