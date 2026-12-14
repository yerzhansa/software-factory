---
name: design-diff
description: Use when checking an implemented page, modal or drawer against its design element by element (typography, colour, borders, radius, shadow, size, padding, gap, alignment, icons, order, missing and extra elements), against a Claude Design prototype or a Figma frame, or when checking a page for visual regressions against an earlier capture. Triggers: "compare with the design", "does it match Figma", "design QA", "check paddings and font sizes", "what changed visually".
---

# design-diff: design vs implementation, element by element

Two **captures** (the computed styles and boxes of every visible element in a **scope**: a page, a modal, a drawer, or one section) go into `compare.py`, which **pairs** elements and reports every difference with the design token behind each value. With screenshots it also draws a **board**: both sides next to each other with each finding boxed and numbered.

`$DD` below is `~/.software-factory/.claude/skills/design-diff/scripts` (also symlinked at `~/.claude/skills/design-diff/scripts` and `~/.agents/skills/design-diff/scripts`). `<run>` is a new scratchpad folder for this check. Use `~/.fleet/venv/bin/python` (which has `Pillow` installed for boxed `board.png` + `--pixel` heatmaps; falls back to `python3`).

## Fast Headless Mode (Default for `/fleet` Workers — Zero Manual Clicks)

When comparing a local Claude Design `.dc.html` board or a live local web/Storybook/Electron URL inside an automated `hc` worker, run `capture-playwright.mjs` directly (uses a **fresh Playwright page per capture**, includes leaf-text **WCAG AA contrast** + horizontal overflow checks, and automatically invokes `compare.py --pixel --pairs`):

```bash
node $DD/capture-playwright.mjs compare \
  --design <board.dc.html> \
  --impl <http://127.0.0.1:PORT/path-or-html> \
  --out <run>/<pair> \
  --width 1280 --height 860 \
  [--mode regression] [--pixel]
```

This writes `<run>/<pair>/diff/{report.md,findings.json,board.png,pairs.tsv}` and `<run>/<pair>/impl.wcag.json`. Then jump straight to **Step 5 (Triage every row)**.

## Interactive Browser Mode (Chrome / Edge / Figma)

Browser steps below work in Chrome or Edge (e.g., via `claude-in-chrome` or Chrome DevTools MCP).

## Procedure

### 1. List the pairs

One comparison covers one scope in one state. Write the list before capturing: each screen, modal and drawer × each state the design shows (empty, filled, error, open dropdown, selected tab). For each pair, note the design source (prototype screen, Figma node id, or baseline) and how to reach the same state in the implementation. Done when every state the design shows has a row.

### 2. Capture the implementation

1. Start the receiver in the background: `python3 -I $DD/receiver.py --out <run> --port 8777`. It serves the extractor and saves captures.
2. Open the page in Edge and reach the state. Wait for data to load. Move the mouse out of the scope with `computer` → `hover` on a point outside it: a hover state changes colours, and the cursor shows in screenshots. For DOM-vs-DOM pairs (prototype or regression), give both sides the same window width with `resize_window`.
3. Load and run the extractor with `javascript_tool`:
   `await import('http://127.0.0.1:8777/extract.js?v=<n>'); await window.__designDiff.run({ label: 'impl-<screen>-<state>', scope: 'auto' })`
   - `scope: 'auto'` takes the open dialog or drawer, otherwise the whole body. For a page, pass `'main'` to leave the app's sidebar and header out. `window.__designDiff.scopes()` lists the open dialogs and drawers; pass a CSS selector to pick one.
   - For a section with no single element around it, set `data-dd-scope="<name>"` on the nearest common ancestor and pass `[data-dd-scope="<name>"]`. Remove the attribute in step 6.
   - Bump `v` after every edit of `extract.js`, because Edge caches modules.
   - The first import on an https site makes Edge ask to allow local network access. The user has to allow it in Edge.
   - If the import fails with `Failed to fetch`, or the console shows a CSP error, use the pasted path in [sources.md](references/sources.md#strict-csp-pages).
4. Screenshot the scope for the board: `computer` → `zoom` with `region` set to the scope rect in viewport coordinates (`meta.scope.rect`, or `getBoundingClientRect()`) and `save_to_disk: true`; copy the saved PNG into `<run>`. The PNG must show exactly the scope rect, or exactly the frame rect when you crop with `--impl-frame`. A scope taller than the viewport gets no board.

Done when `<run>/impl-<screen>-<state>.json` exists, its node count is plausible, and `truncated` is false.

### 3. Capture the design

- **Claude Design prototype**: serve its standalone HTML on localhost, open it in Edge, reach the same state, then capture it as in step 2 with the label `design-<screen>-<state>`. See [sources.md](references/sources.md#claude-design-prototype).
- **Figma frame**: run `figma-extract.js` through `use_figma`, then save the result with `save-capture.py`. See [sources.md](references/sources.md#figma-frame).
- **Regression baseline**: capture the same page and state on the baseline build (production, or `master`'s review environment) with the same window width. Label it `base-<screen>-<state>`.

### 4. Compare

```bash
~/.fleet/venv/bin/python -I $DD/compare.py --design <design.json> --impl <impl.json> --out <run>/<pair> \
  [--design-png D.png --impl-png I.png] [--impl-frame X,Y,W,H] [--mode regression --pixel] [--pairs]
```

- `--impl-frame X,Y,W,H` keeps only that region of the implementation scope, in scope coordinates. Use it when the design frame shows only part of the scope, for example a Figma frame of the content column inside a full-width page. Take X and Y from the rects of the first elements the frame shows. `--design-frame` does the same on the design side; crop both to the visible part when a scope is taller than the window and you want a board.
- `--mode regression` labels the sides Baseline and Current. `--pixel` adds a pixel heatmap. Use both for regression checks.
- `--pairs` writes `pairs.tsv`: every pairing and the method that made it.

The script prints the match count and severities. Output is `report.md`, `findings.json`, `board.png` (with both PNGs) and `pairs.tsv`.

### 5. Triage every row

Open `board.png` and read `report.md`. Give every row a verdict:

- **real**: the implementation is wrong. Name the CSS property or token that fixes it.
- **mock data**: the content differs (different tenant data, a seeded record), so text, widths and pills differ.
- **state**: the two sides show different states (selected tab, hover, feature flag, permissions, per-tenant options).
- **stale design**: the design predates agreed behaviour. Say what the newer source is.
- **pairing error**: `pairs.tsv` shows that a `neighbour` or `position` match joined two unrelated elements. Rerun with `--pairs` and check the rows the finding names.

A Figma design is often at a different breakpoint than the browser window: widths that follow a wider container are not compared, and the report says so. [checks.md](references/checks.md) lists every check, the tolerances and severities, and why a difference can go unreported.

Done when every row has a verdict and each real row has a fix hint.

### 6. Report and clean up

- Lead with the real differences: element, property, design → implementation value with token names, and the fix. Attach or point to `board.png`. List the other verdicts in one short block with their reasons.
- Text that leaves this machine (Linear, Slack, PRs) contains no local paths and no capture files. Share only the board PNG, and only after the user agrees.
- Stop the receiver and any `http.server` you started, by task id. Remove every `data-dd-scope` attribute you set. Close the tabs you opened.
