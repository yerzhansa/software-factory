# Capture sources

How to get a capture from each kind of design source, and from pages that block the normal path. `$DD` is `~/.claude/skills/design-diff/scripts`.

## Claude Design prototype

A Claude Design prototype is a claude.ai artifact. Its preview runs in a cross-origin iframe, so the extractor cannot run there. Serve the prototype from localhost instead:

1. `list_files` (claude-artifacts) on the artifact's slug or link. Find its standalone HTML, usually `project/<name> - standalone.html`.
2. `read_file` with that path saves a local copy and names where. Copy it into a new folder as `proto.html`.
3. Serve it in the background: `python3 -I -m http.server 8765 --bind 127.0.0.1 --directory <folder>`. Open `http://127.0.0.1:8765/proto.html` in Edge.
4. Reach the state inside the prototype (its own sidebar, tabs or state switcher). Resize the window to the implementation's width. Capture as in SKILL.md step 2, with the label `design-<screen>-<state>`.

The artifact viewer's Export → HTML also gives a standalone file, but it is a download: ask the user first.

## Figma frame

1. Load the `figma:figma-use` skill, which `use_figma` requires. Call `create_session` with the file key and reuse the session id.
2. Take the node id from the frame's URL: `node-id=31179-29044` is `31179:29044`. Use the frame of one screen, modal or drawer.
3. Send the text of `$DD/figma-extract.js` as the `use_figma` code, with `NODE_ID` and `CAPTURE_ID` set in its first lines. `CAPTURE_ID` must be unique in the session, for example `figma-<screen>-<4 random letters>`: `save-capture.py` finds the result by it. The script only reads. It throws above 70 KB: pick a smaller frame.
4. Save the capture: `python3 -I $DD/save-capture.py --id <CAPTURE_ID> --out <run>/design-<screen>.json [--png <figma.png>]`. It reads the result from this session's transcript, so the JSON never passes through a message.
5. For the board, `get_screenshot` on the node returns a short-lived image URL. Fetching it is a download: ask the user, then `curl -sf -L -o <run>/dl/figma.png "<url>"` into a folder of its own. Keep the URL out of messages and files. `--png` crops the image to the frame, because shadows widen the rendered bounds.

What a Figma capture holds:

- Only the styles a layer sets; compare.py counts every other property as its CSS default.
- Text: family, weight from the style name, size, colour, line height, letter spacing, case, decoration and truncation, from the first styled run.
- Boxes: solid fills (gradients and images are only noted), strokes per side, corner radii, drop and inner shadows, opacity.
- Layout: padding, gap and `justify-content` exist only on auto-layout frames, so compare.py checks padding only there.
- Control kinds and roles are guessed from layer names (button, input, tab, link, checkbox, …). Role, accessible name and cursor checks are skipped for Figma.
- No hover, focus or disabled styles unless the frame shows that variant. Hidden layers and layers clipped away by a parent are left out.

A Figma frame often has a different width from the implementation's container (another breakpoint or a wider column). Crop the implementation to the matching region with `--impl-frame`. Widths that follow a container of a different width are not compared.

## Strict-CSP pages

Some sites block scripts and requests to 127.0.0.1 (web-next review environments do). The import then fails with `Failed to fetch`. Capture without the receiver:

1. Read `$DD/extract.js` and send its whole text as the `javascript_tool` script. It installs `window.__designDiff`.
2. `await window.__designDiff.run({ label, scope, post: false })` returns `{ captureId, parts }`. This capture keeps only the properties compare.py reads.
3. Return `window.__designDiff.part(i)` for each `i` from 0 to `parts - 1`, one call each. Each part fits under the browser tool's 50 KB output limit.
4. `python3 -I $DD/save-capture.py --id <captureId> --out <run>/<label>.json` joins the parts from the transcript. If it names missing parts, return those and run it again.

## Regression baseline

Capture the same page, state, tenant, record and window width on the baseline build (production, or `master`'s review environment) and on the change. Run compare with `--mode regression --pixel`. A record whose data differs between the two shows up as mock-data rows, so pick one that is the same on both.
