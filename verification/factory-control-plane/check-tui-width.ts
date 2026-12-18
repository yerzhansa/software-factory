/**
 * The fleet view TUI never draws a line wider than its pane. A wider line wraps, and the extra
 * rows push the top of the frame off the screen (scrolling cannot help: the line count fits).
 *
 *   - Unit cases for visibleWidth/clipToWidth (herdr-plugin/bin/term-width.ts) and keyAction.
 *   - Whole frames: the real TUI renders synthetic fleets with long ids, titles, notes, PR titles,
 *     hc agent names and CJK/emoji text, in a child process with a temp HOME, a fake `hc` and a
 *     stub `gh` first on PATH (never the real ones, never the real ~/.fleet). Pane widths 44 and 83
 *     go through a small wrapper that sets process.stdout.columns before the TUI loads; a plain
 *     piped `--once` run checks the 78-column default.
 *
 * Prints `selftest: N/N passed`; exits 1 on any failure.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clipToWidth, visibleWidth } from "../../herdr-plugin/bin/term-width.ts";

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TUI = fs.realpathSync(path.join(FACTORY, "herdr-plugin", "bin", "fleet-view-tui.ts"));
const R = "\x1b[0m";
const SGR = /\x1b\[[0-9;]*m/g;
/** A high surrogate without a low one after it, or a low surrogate without a high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** An ESC that does not start a whole CSI sequence (a sequence cut in half). */
const BROKEN_ESCAPE = /\x1b(?!\[[0-?]*[ -/]*[@-~])/;

let passed = 0;
const failures: string[] = [];
function check(name: string, fn: () => string | null): void {
  let err: string | null;
  try {
    err = fn();
  } catch (e) {
    err = `threw: ${e instanceof Error ? e.stack || e.message : String(e)}`;
  }
  if (err === null) passed += 1;
  else failures.push(`${name}: ${err}`);
}
const show = (s: string) => JSON.stringify(s);

// ---- visibleWidth / clipToWidth ----

const WIDTH_CASES: [string, string, number][] = [
  ["empty string", "", 0],
  ["plain ASCII", "abc def", 7],
  ["SGR codes take 0", `\x1b[1m\x1b[36mabc${R}`, 3],
  ["non-m CSI (erase line, cursor position) takes 0", "\x1b[2K\x1b[1;2Habc", 3],
  ["lone ESC is a 0-column control char", "\x1bxyz", 3],
  ["CJK is wide", "日本語", 6],
  ["Hangul is wide", "한국", 4],
  ["fullwidth form is wide", "ＡＢ", 4],
  ["emoji is wide", "🚀✅", 4],
  ["wide emoji next to the panel's ⏸ (⏩ ⏳ ◽)", "⏩⏳◽", 6],
  ["combining mark takes 0", "café", 4],
  ["ZWJ emoji sequence is one wide glyph", "👨‍👩‍👧", 2],
  ["VS16 after a narrow char makes it wide", "❤️", 2],
  ["VS16 after a wide emoji adds nothing", "✅️", 2],
  ["surrogate pair counts once", "😀a", 3],
  ["every panel symbol is 1 column", "█░─♦●○✓▶◎⏸◌✗…·", 14],
];

const CLIP_CASES: [string, string, number, string][] = [
  ["empty string", "", 5, ""],
  ["ASCII that fits is unchanged", "abcde", 5, "abcde"],
  ["ASCII cut with … in the last column", "abcdefghij", 5, `abcd…${R}`],
  ["SGR kept, cut, reset added", `\x1b[31mabcdef${R}`, 4, `\x1b[31mabc…${R}${R}`],
  ["colored line that fits is byte-identical", `\x1b[2mq quit${R}`, 6, `\x1b[2mq quit${R}`],
  ["non-m CSI kept whole", "\x1b[1;2Habcdef", 3, `\x1b[1;2Hab…${R}`],
  ["wide char that would cross the limit is dropped (even)", "ab日本", 4, `ab…${R}`],
  ["wide char that would cross the limit is dropped (odd)", "a日本", 4, `a日…${R}`],
  ["wide chars that fit exactly are unchanged", "日本", 4, "日本"],
  ["combining mark stays with its kept base", "café au lait", 5, `café…${R}`],
  ["surrogate pairs stay whole", "😀😀😀", 4, `😀…${R}`],
  ["ZWJ sequence kept whole", "👨‍👩‍👧xyz", 4, `👨‍👩‍👧x…${R}`],
  ["max 1 leaves only …", "abc", 1, `…${R}`],
  ["max below 1 counts as 1", "abc", 0, `…${R}`],
  ["escapes after the cut are kept (no cut inside one)", `abcd\x1b[1mef${R}`, 3, `ab…\x1b[1m${R}${R}`],
];

function checkHelpers(): void {
  for (const [name, s, want] of WIDTH_CASES) {
    check(`visibleWidth: ${name}`, () => (visibleWidth(s) === want ? null : `visibleWidth(${show(s)}) = ${visibleWidth(s)}, want ${want}`));
  }
  for (const [name, s, max, want] of CLIP_CASES) {
    check(`clipToWidth: ${name}`, () => {
      const got = clipToWidth(s, max);
      if (got !== want) return `clipToWidth(${show(s)}, ${max}) = ${show(got)}, want ${show(want)}`;
      if (visibleWidth(got) > Math.max(1, max)) return `width ${visibleWidth(got)} > ${max}`;
      return null;
    });
  }
}

// ---- keyAction ----

async function checkKeys(): Promise<void> {
  const tui = (await import("../../herdr-plugin/bin/fleet-view-tui.ts")) as { keyAction?: (k: string) => string | null };
  const cases: [string, string | null][] = [
    ["q", "quit"], ["\u0003", "quit"], ["r", "refresh"],
    ["j", "down"], ["\x1b[B", "down"], ["\x1bOB", "down"],
    ["k", "up"], ["\x1b[A", "up"], ["\x1bOA", "up"],
    ["x", null], ["\x1b[C", null], ["\x1bOC", null], ["", null],
  ];
  for (const [key, want] of cases) {
    check(`keyAction(${show(key)})`, () => {
      if (typeof tui.keyAction !== "function") return "fleet-view-tui.ts exports no keyAction";
      const got = tui.keyAction(key);
      return got === want ? null : `got ${show(String(got))}, want ${show(String(want))}`;
    });
  }
}

// ---- whole frames ----

const LONG_ID = "lane-with-a-very-long-identifier-0001";
const FLEETS: Record<string, unknown> = {
  "demo-code-fleet-with-a-rather-long-name.json": {
    fleetId: "demo-code-fleet-with-a-rather-long-name",
    kind: "code",
    targetRepo: "example-org/demo-repo",
    milestone: "M3: a milestone name that is much longer than the badge allows",
    lanes: [
      { id: LONG_ID, title: "A lane title that is longer than twenty columns", status: "running", note: "a long note that keeps going well past the right edge of any pane 日本語のメモ", updatedAt: 1 },
      // CJK notes in both parities, so a wide character lands right on the clip edge at some width.
      { id: "lane-cjk-even", title: "日本語のタイトルです長い", status: "verifying", note: "日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語", updatedAt: 1 },
      { id: "lane-cjk-odd", title: "Emoji 🚀 title ✅ here", status: "working", note: "x日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語", updatedAt: 1 },
      { id: "l2", title: "Short", status: "queued", updatedAt: 1 },
      { id: "lane-blocked-with-a-long-identifier-0002", title: "Blocked lane title", status: "blocked", note: "waiting on a decision about the 한국어 schema 🚀 and more text after it", updatedAt: 1 },
    ],
    questions: [{ id: "question-with-a-long-identifier-0001", text: "Which of the two storage designs should the demo use? 🚀 長い質問のテキストです", answered: false }],
  },
  "demo-local-track.json": { fleetId: "demo-local-track", kind: "local", lanes: [] },
};
const HC_LS = JSON.stringify({
  terminals: [
    { address: "term-a1", name: "demo-reviewer-with-a-very-long-terminal-name", agent: "claude", state: "live", status: "working", where: "a-long-where-label-for-the-demo-terminal-xyz", cwd: "/srv/demo" },
    { address: "term-a2", name: "demo-blocked", agent: "claude", state: "live", status: { state: "blocked", msg: "Allow Bash: a very long command line that goes on and on 日本語 🚀" }, where: "local" },
  ],
  machines: [
    { name: "demo-remote-machine-alpha-with-long-name", state: "connected" },
    { name: "demo-remote-machine-beta-with-long-name", state: "connected" },
  ],
});
const GH_PRS = JSON.stringify([
  { number: 4242, title: "feat: a pull request title that is far too long for a narrow pane 日本語のタイトル 🚀", headRefName: "feat/demo", isDraft: true },
  { number: 7, title: "fix: short", headRefName: "fix/demo", isDraft: false },
]);

const FAKE_HC = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "ls" ]; then cat "$FAKE_HC_LS"; fi
exit 0
`;
const FAKE_GH = `#!/bin/sh
printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then cat "$FAKE_GH_PRS"; fi
exit 0
`;
/** Sets the pane width, then loads the TUI as if run as `fleet-view-tui.ts --once`. */
const WRAPPER = `import { pathToFileURL } from "node:url";
const [tui, cols] = process.argv.slice(2);
if (cols) Object.defineProperty(process.stdout, "columns", { value: Number(cols), configurable: true });
process.argv = [process.argv[0], tui, "--once"];
await import(pathToFileURL(tui).href);
`;

type Frame = { status: number | null; stdout: string; stderr: string; calls: string[] };

/** One `--once` frame of the real TUI. `columns` null: run it directly, piped (no columns, so the 78 default). */
function renderFrame(columns: number | null): Frame {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tui-width-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    const fleets = path.join(home, ".fleet", "fleets");
    for (const d of [bin, fleets, work]) fs.mkdirSync(d, { recursive: true });
    for (const [name, state] of Object.entries(FLEETS)) fs.writeFileSync(path.join(fleets, name), JSON.stringify(state));
    for (const [name, text] of [["hc", FAKE_HC], ["gh", FAKE_GH]] as const) {
      fs.writeFileSync(path.join(bin, name), text);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    fs.writeFileSync(path.join(root, "ls.json"), HC_LS);
    fs.writeFileSync(path.join(root, "prs.json"), GH_PRS);
    const wrapper = path.join(root, "wrapper.mjs");
    fs.writeFileSync(wrapper, WRAPPER);
    const log = path.join(root, "calls.log");
    // Built from scratch, so FLEET_STATE_FILE and the real PATH (real hc, real gh) never reach the child.
    const env: NodeJS.ProcessEnv = {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      FLEET_HOME: path.join(home, ".fleet"),
      FAKE_LOG: log,
      FAKE_HC_LS: path.join(root, "ls.json"),
      FAKE_GH_PRS: path.join(root, "prs.json"),
    };
    const args = columns === null ? [TUI, "--once"] : [wrapper, TUI, String(columns)];
    const r = spawnSync(process.execPath, args, { cwd: work, env, input: "", encoding: "utf8", timeout: 60_000 });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", calls };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The last SGR code of a line is a reset (or it has none), so its color cannot bleed into the next line. */
const endsReset = (line: string) => {
  const codes = line.match(SGR);
  return !codes || codes.at(-1) === R;
};

function checkFrame(label: string, columns: number | null): void {
  const clip = Math.max(1, (columns ?? 78) - 1);
  const frame = renderFrame(columns);
  const lines = frame.stdout.replace(/\n$/, "").split("\n");
  check(`frame ${label}: renders with the fake hc and stub gh only`, () => {
    if (frame.status !== 0) return `exit ${frame.status}\n${frame.stderr.slice(0, 800)}`;
    if (!frame.calls.some((c) => c.startsWith("ls "))) return `fake hc never called: ${show(frame.calls.join("|"))}`;
    if (!frame.calls.some((c) => c.startsWith("gh pr list"))) return `stub gh never called: ${show(frame.calls.join("|"))}`;
    if (!frame.stdout.includes("#4242")) return "the stub gh PR is not in the frame";
    return null;
  });
  check(`frame ${label}: every line is at most ${clip} columns`, () => {
    const wide = lines.map((l, i) => ({ i, w: visibleWidth(l), l })).filter((x) => x.w > clip);
    return wide.length === 0 ? null : `${wide.length}/${lines.length} lines too wide:\n${wide.map((x) => `  [${x.i}] ${x.w} cols: ${show(x.l.replace(SGR, ""))}`).join("\n")}`;
  });
  check(`frame ${label}: no line leaks color, splits an escape or a surrogate pair`, () => {
    const bad = lines.filter((l) => !endsReset(l) || BROKEN_ESCAPE.test(l) || LONE_SURROGATE.test(l));
    return bad.length === 0 ? null : bad.map(show).join("\n");
  });
  check(`frame ${label}: long rows are clipped at the edge with … and a reset`, () => {
    const row = lines.find((l) => l.includes(LONG_ID));
    if (!row) return `no row for ${LONG_ID}`;
    const w = visibleWidth(row);
    if (!row.endsWith(`…${R}`) && !row.endsWith(R)) return `row does not end with a reset: ${show(row)}`;
    if (!row.replace(SGR, "").endsWith("…") || w < clip - 1 || w > clip) return `row is not clipped at the edge (${w} cols, clip ${clip}): ${show(row)}`;
    return null;
  });
  if (columns === 83) {
    // The odd-parity CJK note puts a wide character across the edge: it is dropped whole, so the row is 1 short.
    check(`frame ${label}: a wide char that would cross the edge is dropped, not hung over it`, () => {
      const row = lines.find((l) => l.includes("lane-cjk-odd"));
      const text = row?.replace(SGR, "") ?? "";
      return row && visibleWidth(row) === clip - 1 && /[日本語]…$/.test(text) ? null : `row ${show(text)} is ${visibleWidth(row ?? "")} cols, want ${clip - 1} ending in CJK + …`;
    });
  }
  check(`frame ${label}: lines that fit are byte-identical`, () => {
    for (const want of [`\x1b[2mq quit · r refresh · j/k scroll${R}`, `    \x1b[1ml2${R} Short \x1b[2m○ queued${R}`]) {
      if (!lines.includes(want)) return `missing exact line ${show(want)}`;
    }
    return null;
  });
}

checkHelpers();
await checkKeys();
checkFrame("pane 44", 44);
checkFrame("pane 83", 83);
checkFrame("piped --once (78 default)", null);

for (const f of failures) console.error(`FAIL ${f}`);
const total = passed + failures.length;
console.log(`selftest: ${passed}/${total} passed`);
process.exit(failures.length === 0 ? 0 : 1);
