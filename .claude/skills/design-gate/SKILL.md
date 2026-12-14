---
name: design-gate
description: Repo-agnostic UI Design Gate (Pre-Build Claude Design + Export Format + Fresh Design Review + Post-Build `design-diff` Element-by-Element Parity with boxed `board.png`, WCAG AA, focus checks, and `break-ui`). Runs automatically inside `/fleet` whenever a PR touches UI.
---

<!-- factory-paths -->
> **Paths.** This skill runs from any folder. The factory is `~/.software-factory`.
> - Resolve target repo design rules via `node ~/.software-factory/fleet/resolve-workspace.mjs --cwd <repo>` (reads optional private overrides from `~/.fleet/repos/<id>.json` — zero project-specific hardcoding in this skill).
> - Post-build parity uses `/design-diff` (`~/.software-factory/.claude/skills/design-diff/scripts/capture-playwright.mjs` + `compare.py`).

# `/design-gate` — UI Design, Export & `design-diff` Parity Gate

Runs automatically inside `/fleet` whenever `spec.md` declares `ui_change: true` or a PR changes user-visible UI.

## Operating Rules

- **Never draw from memory or by eye.** Ground every "before" and "after" artboard in the target repo's real design tokens, CSS variables, and real current-state screenshots.
- **Obey target repo `designSystem` constraints** returned by `resolve-workspace.mjs` (if configured, e.g., guarded font/radius scales and helper copy caps).
- **Present visual proof in three places:**
  1. Published **`design_url`** (`https://claude.ai/artifact/...`) if Claude Design was used,
  2. Boxed & numbered **`board.png`** + `report.md` from `design-diff` (open locally or inspect with `Read`), and
  3. Embedded `board.png`, screenshots, and before/after video on the GitHub PR via `gh pr create|comment --attach <file>`.
- Never edit production code during Phases 1–3.

---

## Phase 1: Pre-Build Design (Ground in Production)

1. Run `node ~/.software-factory/fleet/resolve-workspace.mjs --cwd <repo>` to locate the repo's `designSystem.tokens`, `baselinesDir`, and `readOnStart` docs.
2. Read the repo's real token CSS and existing UI components, plus current-state screenshots.
3. Build/update Claude Design artboards (`Artifact { action: "quickstart", intent: "design" }`) covering every state in `spec.md`: before vs after, empty, active, loading, error, light + dark, wide + compact.

## Phase 2: Export Design Bundle

Save the local design bundle in `<repo>/.verification/<slug>/design/` (gitignored) using Claude Design Canvas v3 format (`canvas.json`, `*.dc.html`, `img/`) — or record the Figma node IDs if Figma is the source of truth. Record both `design_url` and `design_dir` in `spec.md` frontmatter.

## Phase 3: Fresh Design Review (Read-Only, Max 2 Rounds)

Dispatch a separate fresh reviewer (given ONLY `spec.md` + `design_url` + `<design_dir>`) applying `impeccable` + `emil-design-eng` (plus `expo-native-ui` for mobile repos):
- Verify token-scale & copy-limit compliance (from `resolve-workspace.mjs`).
- Verify every state in `spec.md` is drawn cleanly with zero invented chrome.
- Verdict: `PASS` | `REVISE` (tight fix list back to design agent, max 2 rounds) | `NEEDS_HUMAN`.

## Phase 4: Post-Build Element-by-Element Parity (`design-diff` + WCAG + `break-ui`)

Runs automatically in `/fleet` after UI implementation (on **both single PRs to `main` and umbrella PRs**):

1. **Run `design-diff` headless capture & compare** on every designed state (fresh Playwright page per capture — zero Chromium tiling bugs!):
   ```bash
   node ~/.software-factory/.claude/skills/design-diff/scripts/capture-playwright.mjs compare \
     --design <board.dc.html> \
     --impl <live-url-or-captured-html> \
     --out <scratch>/design-diff/<state> \
     --width 1280 --height 860 --pixel
   ```
   *(For live Electron / interactive browser states or Figma frames, capture with `extract.js` / `figma-extract.js` and run `~/.fleet/venv/bin/python -I .../design-diff/scripts/compare.py --pixel --pairs` — see `/design-diff`.)*
2. **Checks automatically covered:**
   - All 10 `design-diff` property groups: typography, color, borders, radius, shadow, **size (`width`/`height`)**, **padding**, **gap & rendered spacing**, icons, reading order, missing/extra elements — mapped to CSS tokens, with boxed & numbered **`board.png`** + pixel diff heatmap.
   - Leaf-text **WCAG AA contrast** (`impl.wcag.json`, ≥4.5:1 normal / ≥3.0:1 large) + `docOverflowX == 0`.
   - **Accessibility & keyboard focus:** `@axe-core` / verify focus never drops to `<body>` after primary interactions.
   - **Worst-case UI stress (`/break-ui`):** long unbreakable strings, non-Latin text, emoji ZWJ, zero items, max counts.
   - **Visual regression (`--mode regression --pixel`):** compare touched existing screens against `main` to catch unintended regressions.
3. **Mandatory 100% Row Triage Gate:**
   - Open `board.png` and read `report.md` + `impl.wcag.json`.
   - Give **every row** a verdict: `real` | `mock data` | `state` | `stale design` | `pairing error`.
   - **Hard block:** Any unfixed `real` high/medium finding or **any real WCAG AA contrast failure** blocks merge until fixed (or explicitly approved by the operator).
   - Attach `board.png` and list every accepted build-vs-design deviation (with reason) in the PR body.
