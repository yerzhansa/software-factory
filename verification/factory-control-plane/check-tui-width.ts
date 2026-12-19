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
 *   - A "dirty" fixture puts line breaks, tabs and escape codes into hc messages, questions, notes
 *     and PR titles. Its frames (`--once`, the exported frameLines(), and the live frame) must hold
 *     only printable text and SGR codes, and have as many rows as the clean fixture.
 *   - Docs: the `herdr-app do terminal.open` line in README.md and SETUP.md runs in bash (and zsh
 *     when installed) with a stub `herdr-app`, and its JSON starts argv with node's full path.
 *
 * Prints `selftest: N/N passed`; exits 1 on any failure.
 */
import { spawn, spawnSync } from "node:child_process";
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
/**
 * Any C0 control, DEL or C1 control. Tested after removing SGR codes, so an ESC that is left over (a sequence cut in
 * half, a cursor move, an OSC) or a tab or line break fails. Written apart from term-width.ts's own grammar.
 */
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const controlFree = (line: string) => !CONTROL.test(line.replace(SGR, ""));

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
  ["cursor-move CSI takes 0", "\x1b[10Aab", 2],
  ["lone ESC is removed (0 columns)", "\x1bxyz", 3],
  ["tab is one column (one space)", "a\tb", 3],
  ["newline is one column (one space)", "a\nb", 3],
  ["CR LF is one column (one space)", "a\r\nb", 3],
  ["CR is one column (one space)", "a\rb", 3],
  ["a line break after a ZWJ still takes 1", "a\u200d\nb", 3],
  ["OSC 8 hyperlink (ST) takes 0", "\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\", 4],
  ["OSC terminated by BEL takes 0", "\x1b]0;title\x07ab", 2],
  ["unterminated OSC at the end takes 0", "ab\x1b]8;;https://example.invalid", 2],
  ["unterminated OSC ends before the next ESC", `\x1b[2m\x1b]8;;u${R}x`, 1],
  ["NUL, DEL and C1 controls take 0", "a\x00b\x7fc\x85d\x9b", 4],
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
  // Changed in the repair round: a non-SGR CSI used to be kept whole; now it is removed whole.
  ["non-m CSI removed whole", "\x1b[1;2Habcdef", 3, `ab…${R}`],
  ["cursor-move and erase CSI removed from a line that fits", "\x1b[10Aab\x1b[2J", 10, "ab"],
  ["tab becomes one space", "a\tb", 10, "a b"],
  ["newline becomes one space", "a\nb", 10, "a b"],
  ["CR LF becomes one space", "a\r\nb", 10, "a b"],
  ["CR becomes one space", "a\rb", 10, "a b"],
  ["tabs count before the cut", "a\tb\tc\td", 5, `a b …${R}`],
  ["OSC 8 (ST) removed, link text kept", "\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\", 10, "link"],
  ["OSC 8 removed when the cut falls in the link text", "\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\", 3, `li…${R}`],
  ["OSC (BEL) removed", "\x1b]0;title\x07ab", 10, "ab"],
  ["unterminated OSC removed to the end", "abcdef\x1b]8;;https://example.invalid", 4, `abc…${R}`],
  ["unterminated OSC keeps the reset after it", `\x1b[2m\x1b]8;;u${R}`, 10, `\x1b[2m${R}`],
  ["lone ESC removed", "\x1bxyz", 10, "xyz"],
  ["lone ESC right at the cut removed", "abc\x1bdef", 4, `abc…${R}`],
  ["trailing lone ESC removed", "ab\x1b", 2, "ab"],
  ["incomplete CSI loses its ESC", "ab\x1b[1", 10, "ab[1"],
  ["NUL, DEL and C1 controls removed", "a\x00b\x7fc\x85d\x9b", 10, "abcd"],
  ["SGR kept around cleaned text", `\x1b[31ma\tb${R}`, 10, `\x1b[31ma b${R}`],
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
      if (!controlFree(got)) return `control character left in ${show(got)}`;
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
/** Text from outside the panel, clean or with line breaks, tabs and escape codes in it (the dirty fixture). */
type Texts = { questionId: string; question: string; blockedMsg: string; longNote: string; blockedNote: string; shortPr: string };
const CLEAN: Texts = {
  questionId: "question-with-a-long-identifier-0001",
  question: "Which of the two storage designs should the demo use? 🚀 長い質問のテキストです",
  blockedMsg: "Allow Bash: a very long command line that goes on and on 日本語 🚀",
  longNote: "a long note that keeps going well past the right edge of any pane 日本語のメモ",
  blockedNote: "waiting on a decision about the 한국어 schema 🚀 and more text after it",
  shortPr: "fix: short",
};
const DIRTY: Texts = {
  // A short id, so the question text (not only its tag) reaches the frame at pane 44.
  questionId: "q",
  question: "Pick:\tA\tB\tC\tD\tE\tF\tG",
  blockedMsg: "Allow Bash: cd demo &&\n  run step",
  longNote: "\x1b[10Aa long note\r\nthat moves the cursor up \x1b[2Jand keeps going past the edge",
  blockedNote: "waiting on \x1b]8;;https://example.invalid\x1b\\a link\x1b]8;;\x1b\\ and a bell\x07 here",
  shortPr: "fix:\tshort\x00",
};

function fixture(t: Texts): { fleets: Record<string, unknown>; hcLs: string; ghPrs: string } {
  const fleets: Record<string, unknown> = {
    "demo-code-fleet-with-a-rather-long-name.json": {
      fleetId: "demo-code-fleet-with-a-rather-long-name",
      kind: "code",
      targetRepo: "example-org/demo-repo",
      milestone: "M3: a milestone name that is much longer than the badge allows",
      lanes: [
        { id: LONG_ID, title: "A lane title that is longer than twenty columns", status: "running", note: t.longNote, updatedAt: 1 },
        // CJK notes in both parities, so a wide character lands right on the clip edge at some width.
        { id: "lane-cjk-even", title: "日本語のタイトルです長い", status: "verifying", note: "日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語", updatedAt: 1 },
        { id: "lane-cjk-odd", title: "Emoji 🚀 title ✅ here", status: "working", note: "x日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語", updatedAt: 1 },
        { id: "l2", title: "Short", status: "queued", updatedAt: 1 },
        { id: "lane-blocked-with-a-long-identifier-0002", title: "Blocked lane title", status: "blocked", note: t.blockedNote, updatedAt: 1 },
      ],
      questions: [{ id: t.questionId, text: t.question, answered: false }],
    },
    "demo-local-track.json": { fleetId: "demo-local-track", kind: "local", lanes: [] },
  };
  const hcLs = JSON.stringify({
    terminals: [
      { address: "term-a1", name: "demo-reviewer-with-a-very-long-terminal-name", agent: "claude", state: "live", status: "working", where: "a-long-where-label-for-the-demo-terminal-xyz", cwd: "/srv/demo" },
      { address: "term-a2", name: "demo-blocked", agent: "claude", state: "live", status: { state: "blocked", msg: t.blockedMsg }, where: "local" },
    ],
    machines: [
      { name: "demo-remote-machine-alpha-with-long-name", state: "connected" },
      { name: "demo-remote-machine-beta-with-long-name", state: "connected" },
    ],
  });
  const ghPrs = JSON.stringify([
    { number: 4242, title: "feat: a pull request title that is far too long for a narrow pane 日本語のタイトル 🚀", headRefName: "feat/demo", isDraft: true },
    { number: 7, title: t.shortPr, headRefName: "fix/demo", isDraft: false },
  ]);
  return { fleets, hcLs, ghPrs };
}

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
/**
 * Loads the TUI in one of three modes. `once`: sets the pane width, then runs it as `fleet-view-tui.ts --once`.
 * `live`: sets the pane width and height, then runs it as `fleet-view-tui.ts` (the live frame; the test kills it).
 * `frames`: imports it as a module (argv[1] stays this wrapper, so it does not start) and prints frameLines() as JSON.
 */
const WRAPPER = `import { pathToFileURL } from "node:url";
const [mode, tui, cols, rows] = process.argv.slice(2);
const set = (k, v) => Object.defineProperty(process.stdout, k, { value: Number(v), configurable: true });
if (mode === "frames") {
  const mod = await import(pathToFileURL(tui).href);
  const c = Number(cols);
  const out = { all: mod.frameLines(c, null, 0), live: mod.frameLines(c, 12, 5), clamped: mod.frameLines(c, 12, 1000) };
  process.stdout.write(JSON.stringify(out));
} else {
  if (cols) set("columns", cols);
  if (rows) set("rows", rows);
  process.argv = [process.argv[0], tui, ...(mode === "once" ? ["--once"] : [])];
  await import(pathToFileURL(tui).href);
}
`;
const LIVE_ROWS = 100;
const FRAME_END = "j/k scroll";

type Mode = "once" | "live" | "frames" | "piped";
type Frame = { status: number | null; stdout: string; stderr: string; calls: string[]; fleetsDir: string };

/**
 * Runs the real TUI once in a temp HOME with the fake hc and stub gh. `piped`: run it directly with `--once`, piped
 * (no columns, so the 78 default). `live`: kill it once the first frame is written.
 */
async function runTui(mode: Mode, columns: number, t: Texts): Promise<Frame> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tui-width-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    const fleetsDir = path.join(home, ".fleet", "fleets");
    for (const d of [bin, fleetsDir, work]) fs.mkdirSync(d, { recursive: true });
    const fx = fixture(t);
    for (const [name, state] of Object.entries(fx.fleets)) fs.writeFileSync(path.join(fleetsDir, name), JSON.stringify(state));
    for (const [name, text] of [["hc", FAKE_HC], ["gh", FAKE_GH]] as const) {
      fs.writeFileSync(path.join(bin, name), text);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    fs.writeFileSync(path.join(root, "ls.json"), fx.hcLs);
    fs.writeFileSync(path.join(root, "prs.json"), fx.ghPrs);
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
    const args = mode === "piped" ? [TUI, "--once"] : [wrapper, mode, TUI, String(columns), String(LIVE_ROWS)];
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end();
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        stdout += d;
        if (mode === "live" && stdout.includes(FRAME_END)) child.kill("SIGKILL");
      });
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status: mode === "live" && stdout.includes(FRAME_END) ? 0 : status, stdout, stderr });
      });
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { ...r, calls, fleetsDir };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The lines of a `--once` frame, or of the first live frame (after the clear-screen code, before the next one). */
function frameRows(mode: Mode, stdout: string): string[] {
  if (mode !== "live") return stdout.replace(/\n$/, "").split("\n");
  const CLEAR = "\x1b[2J\x1b[H";
  const start = stdout.indexOf(CLEAR);
  if (start < 0) return [];
  const body = stdout.slice(start + CLEAR.length);
  const next = body.indexOf(CLEAR);
  return (next < 0 ? body : body.slice(0, next)).split("\n");
}

/** The last SGR code of a line is a reset (or it has none), so its color cannot bleed into the next line. */
const endsReset = (line: string) => {
  const codes = line.match(SGR);
  return !codes || codes.at(-1) === R;
};

/** Every line fits, holds no control character outside SGR codes, leaks no color and splits no surrogate pair. */
function checkLines(label: string, lines: string[], clip: number): void {
  check(`${label}: every line is at most ${clip} columns`, () => {
    const wide = lines.map((l, i) => ({ i, w: visibleWidth(l), l })).filter((x) => x.w > clip);
    return wide.length === 0 ? null : `${wide.length}/${lines.length} lines too wide:\n${wide.map((x) => `  [${x.i}] ${x.w} cols: ${show(x.l.replace(SGR, ""))}`).join("\n")}`;
  });
  check(`${label}: no line holds a control character other than an SGR code`, () => {
    const bad = lines.filter((l) => !controlFree(l));
    return bad.length === 0 ? null : bad.map(show).join("\n");
  });
  check(`${label}: no line leaks color or splits a surrogate pair`, () => {
    const bad = lines.filter((l) => !endsReset(l) || LONE_SURROGATE.test(l));
    return bad.length === 0 ? null : bad.map(show).join("\n");
  });
}

async function checkFrame(label: string, mode: "once" | "piped", columns: number): Promise<number> {
  const clip = Math.max(1, columns - 1);
  const frame = await runTui(mode, columns, CLEAN);
  const lines = frameRows(mode, frame.stdout);
  label = `frame ${label}`;
  check(`${label}: renders with the fake hc and stub gh only`, () => {
    if (frame.status !== 0) return `exit ${frame.status}\n${frame.stderr.slice(0, 800)}`;
    if (!frame.calls.some((c) => c.startsWith("ls "))) return `fake hc never called: ${show(frame.calls.join("|"))}`;
    if (!frame.calls.some((c) => c.startsWith("gh pr list"))) return `stub gh never called: ${show(frame.calls.join("|"))}`;
    if (!frame.stdout.includes("#4242")) return "the stub gh PR is not in the frame";
    return null;
  });
  checkLines(label, lines, clip);
  check(`${label}: long rows are clipped at the edge with … and a reset`, () => {
    const row = lines.find((l) => l.includes(LONG_ID));
    if (!row) return `no row for ${LONG_ID}`;
    const w = visibleWidth(row);
    if (!row.endsWith(`…${R}`) && !row.endsWith(R)) return `row does not end with a reset: ${show(row)}`;
    if (!row.replace(SGR, "").endsWith("…") || w < clip - 1 || w > clip) return `row is not clipped at the edge (${w} cols, clip ${clip}): ${show(row)}`;
    return null;
  });
  if (columns === 83) {
    // The odd-parity CJK note puts a wide character across the edge: it is dropped whole, so the row is 1 short.
    check(`${label}: a wide char that would cross the edge is dropped, not hung over it`, () => {
      const row = lines.find((l) => l.includes("lane-cjk-odd"));
      const text = row?.replace(SGR, "") ?? "";
      return row && visibleWidth(row) === clip - 1 && /[日本語]…$/.test(text) ? null : `row ${show(text)} is ${visibleWidth(row ?? "")} cols, want ${clip - 1} ending in CJK + …`;
    });
  }
  check(`${label}: lines that fit are byte-identical`, () => {
    for (const want of [`\x1b[2mq quit · r refresh · j/k scroll${R}`, `    \x1b[1ml2${R} Short \x1b[2m○ queued${R}`]) {
      if (!lines.includes(want)) return `missing exact line ${show(want)}`;
    }
    return null;
  });
  // The footer puts the age first, so a clip in a narrow pane cuts the long fleets path, not the age.
  check(`${label}: the footer starts with the age${columns === 44 ? ", which survives the clip" : ""}`, () => {
    const footer = (lines.at(-2) ?? "").replace(SGR, "");
    if (!/^updated \d+[sm] ago · /.test(footer)) return `footer ${show(footer)} does not start with "updated <age> · "`;
    if (columns === 44 && !/^updated \d+s ago · .*…$/.test(footer)) return `at pane 44 the path is not the cut part: ${show(footer)}`;
    if (columns !== 44 && !footer.endsWith(frame.fleetsDir) && !footer.endsWith("…")) return `footer ${show(footer)} lost the fleets path`;
    return null;
  });
  return lines.length;
}

/** The dirty fixture: `--once` and the live frame stay clean, fit, and have as many rows as the clean frame. */
async function checkDirtyFrame(mode: "once" | "live", columns: number, cleanRows: number): Promise<void> {
  const clip = Math.max(1, columns - 1);
  const label = `dirty ${mode} frame pane ${columns}`;
  const frame = await runTui(mode, columns, DIRTY);
  const lines = frameRows(mode, frame.stdout);
  check(`${label}: renders the dirty texts`, () => {
    if (frame.status !== 0) return `exit ${frame.status}\n${frame.stderr.slice(0, 800)}`;
    const text = lines.join("\n").replace(SGR, "");
    // At pane 44 the long fleet id in the question's tag leaves no room for the question text.
    const wants = columns === 44 ? ["Allow Bash:", LONG_ID] : ["Pick: A B C", "Allow Bash: cd demo &&   run step", LONG_ID];
    for (const want of wants) if (!text.includes(want)) return `frame lacks ${show(want)}`;
    return null;
  });
  checkLines(label, lines, clip);
  check(`${label}: stdout has as many rows as the clean frame (${cleanRows})`, () =>
    lines.length === cleanRows ? null : `${lines.length} rows, want ${cleanRows}`,
  );
}

/** frameLines(): the function both branches of draw() use, at a full height, a scrolled window and a clamped offset. */
async function checkFrameLines(columns: number, cleanRows: number): Promise<void> {
  const clip = Math.max(1, columns - 1);
  const label = `frameLines pane ${columns}`;
  const frame = await runTui("frames", columns, DIRTY);
  type Out = { lines: string[]; offset: number };
  let parsed: { all: Out; live: Out; clamped: Out } | null = null;
  check(`${label}: is exported and returns JSON-able frames`, () => {
    if (frame.status !== 0) return `exit ${frame.status}\n${frame.stderr.slice(0, 800)}`;
    parsed = JSON.parse(frame.stdout) as { all: Out; live: Out; clamped: Out };
    return null;
  });
  if (!parsed) return;
  const { all, live, clamped } = parsed as { all: Out; live: Out; clamped: Out };
  checkLines(`${label} (all rows)`, all.lines, clip);
  checkLines(`${label} (rows 12, offset 5)`, live.lines, clip);
  // The machine and footer lines change between calls (CPU, age); the lines above them are stable.
  const stable = (l: string) => !/CPU|RAM|load|agent processes|updated/.test(l);
  check(`${label}: all rows has the clean frame's row count`, () => (all.lines.length === cleanRows ? null : `${all.lines.length}, want ${cleanRows}`));
  check(`${label}: rows 12 at offset 5 is that window of the frame`, () => {
    if (live.offset !== 5 || live.lines.length !== 12) return `offset ${live.offset}, ${live.lines.length} lines`;
    const want = all.lines.slice(5, 17);
    const diff = live.lines.findIndex((l, i) => stable(l) && stable(want[i] ?? "") && l !== want[i]);
    return diff < 0 ? null : `line ${diff}: ${show(live.lines[diff] ?? "")} != ${show(want[diff] ?? "")}`;
  });
  check(`${label}: an offset past the end is clamped to the last window`, () =>
    clamped.offset === all.lines.length - 12 && clamped.lines.length === 12 ? null : `offset ${clamped.offset}, ${clamped.lines.length} lines`,
  );
}

// ---- docs: the Herdr.app terminal.open example ----

const DOC_LINE = "herdr-app do terminal.open";

/** Runs each doc's example with a stub `herdr-app` that prints its last argument, in bash and (if installed) zsh. */
function checkDocs(): string[] {
  const shells = ["bash"];
  if (spawnSync("sh", ["-c", "command -v zsh"], { encoding: "utf8" }).status === 0) shells.push("zsh");
  const nodeDir = path.dirname(process.execPath);
  for (const doc of ["README.md", "SETUP.md"]) {
    const found = fs.readFileSync(path.join(FACTORY, doc), "utf8").split("\n").filter((l) => l.includes(DOC_LINE)).map((l) => l.trim());
    check(`docs ${doc}: has exactly one ${DOC_LINE} example`, () => (found.length === 1 ? null : `found ${found.length}`));
    for (const line of found) {
      for (const shell of shells) {
        check(`docs ${doc} (${shell}): argv[0] is node's full path, argv[1] the fleet view`, () => {
          const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-docs-"));
          try {
            const script = `herdr-app() { for a in "$@"; do last="$a"; done; printf '%s' "$last"; }\n${line}\n`;
            const args = shell === "bash" ? ["--noprofile", "--norc", "-c", script] : ["-f", "-c", script];
            const r = spawnSync(shell, args, { env: { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin` }, encoding: "utf8" });
            if (r.status !== 0) return `exit ${r.status}: ${r.stderr}`;
            const spec = JSON.parse(r.stdout) as { argv?: string[]; folder?: string };
            const [node, tui] = spec.argv ?? [];
            if (node !== path.join(nodeDir, "node") || !path.isAbsolute(node)) return `argv[0] ${show(String(node))}, want ${show(path.join(nodeDir, "node"))}`;
            if (tui !== path.join(home, ".software-factory/herdr-plugin/bin/fleet-view-tui.ts")) return `argv[1] ${show(String(tui))}`;
            if (spec.folder !== path.join(home, ".software-factory")) return `folder ${show(String(spec.folder))}`;
            return null;
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        });
      }
    }
  }
  return shells;
}

/**
 * Two-section frame check (NEEDS YOU + COORDINATOR): verifies operator vs coordinator split,
 * fleet grouping, one line per topic, age/kind/stale? display, notBefore hiding, and pane width.
 */
async function checkTwoSectionFrame(columns: number): Promise<void> {
  const clip = Math.max(1, columns - 1);
  const label = `two-section frame pane ${columns}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tui-two-sections-"));
  try {
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const work = path.join(root, "work");
    const fleetsDir = path.join(home, ".fleet", "fleets");
    for (const d of [bin, fleetsDir, work]) fs.mkdirSync(d, { recursive: true });

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;
    const fleets: Record<string, unknown> = {
      "fleet-alpha.json": {
        fleetId: "fleet-alpha",
        kind: "code",
        lanes: [],
        questions: [
          { id: "dup-1", topic: "cutover", kind: "decision", owner: "operator", text: "Older cutover note that should be deduped", createdAt: now - 5 * HOUR, updatedAt: now - 5 * HOUR, answered: false },
          { id: "dup-2", topic: "cutover", kind: "decision", owner: "operator", text: "Latest cutover decision for operator approval", createdAt: now - 5 * HOUR, updatedAt: now - 2 * HOUR, answered: false },
          { id: "stale-op", topic: "stale-op", kind: "operator-step", owner: "operator", text: "Confirm old release checklist item", createdAt: now - 5 * DAY, updatedAt: now - 5 * DAY, answered: false },
          { id: "future-op", topic: "future-op", kind: "operator-step", owner: "operator", text: "HIDDEN_FUTURE_NOT_BEFORE_TEXT", createdAt: now - HOUR, updatedAt: now - HOUR, notBefore: now + 2 * DAY, answered: false },
          { id: "coord-1", topic: "pull-main", kind: "coordinator-todo", owner: "coordinator", text: "Pull main after operator cutover go", createdAt: now - 3 * HOUR, updatedAt: now - 3 * HOUR, answered: false },
        ],
        answeredCount: 2,
      },
      "fleet-beta.json": {
        fleetId: "fleet-beta",
        kind: "local",
        lanes: [],
        questions: [
          { id: "legacy-q", text: "Legacy un-structured free text question", answered: false },
          { id: "coord-stale", topic: "prune-wt", kind: "coordinator-todo", owner: "coordinator", text: "Prune stale worktrees 日本語 🚀", createdAt: now - 4 * DAY, updatedAt: now - 4 * DAY, answered: false },
        ],
        answeredCount: 0,
      },
    };
    for (const [name, data] of Object.entries(fleets)) fs.writeFileSync(path.join(fleetsDir, name), JSON.stringify(data));
    for (const [name, text] of [["hc", FAKE_HC], ["gh", FAKE_GH]] as const) {
      fs.writeFileSync(path.join(bin, name), text);
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    fs.writeFileSync(path.join(root, "ls.json"), JSON.stringify({ terminals: [], machines: [] }));
    fs.writeFileSync(path.join(root, "prs.json"), "[]");
    const wrapper = path.join(root, "wrapper.mjs");
    fs.writeFileSync(wrapper, WRAPPER);
    const r = spawnSync(process.execPath, [wrapper, "once", TUI, String(columns), String(LIVE_ROWS)], {
      cwd: work,
      env: {
        PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: home,
        FLEET_HOME: path.join(home, ".fleet"),
        FAKE_LOG: path.join(root, "calls.log"),
        FAKE_HC_LS: path.join(root, "ls.json"),
        FAKE_GH_PRS: path.join(root, "prs.json"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    const lines = frameRows("once", r.stdout ?? "");
    const plain = lines.map((l) => l.replace(SGR, ""));
    const fullText = plain.join("\n");

    check(`${label}: renders NEEDS YOU and COORDINATOR sections cleanly`, () => {
      if (r.status !== 0) return `exit ${r.status}: ${(r.stderr ?? "").slice(0, 500)}`;
      const needsIdx = plain.findIndex((l) => l.startsWith("NEEDS YOU "));
      const coordIdx = plain.findIndex((l) => l.startsWith("COORDINATOR "));
      const fleetsIdx = plain.findIndex((l) => l.startsWith("FLEETS "));
      if (needsIdx < 0) return "missing NEEDS YOU section";
      if (coordIdx < 0) return "missing COORDINATOR section";
      if (!(needsIdx < coordIdx && coordIdx < fleetsIdx)) return `wrong section order: NEEDS YOU@${needsIdx}, COORDINATOR@${coordIdx}, FLEETS@${fleetsIdx}`;
      const needsBlock = plain.slice(needsIdx, coordIdx).join("\n");
      const coordBlock = plain.slice(coordIdx, fleetsIdx).join("\n");
      if (fullText.includes("HIDDEN_FUTURE_NOT_BEFORE_TEXT")) return "notBefore item leaked into frame";
      if (needsBlock.includes("Pull main") || needsBlock.includes("Prune stale")) return "coordinator todo leaked into NEEDS YOU";
      if (!coordBlock.includes("fleet-alpha") || !coordBlock.includes("fleet-beta")) return `COORDINATOR missing fleet grouping:\n${coordBlock}`;
      if (!needsBlock.includes("fleet-alpha") || !needsBlock.includes("fleet-beta")) return `NEEDS YOU missing fleet grouping:\n${needsBlock}`;
      if (needsBlock.includes("Older cutover note")) return `duplicate topic rendered twice in NEEDS YOU:\n${needsBlock}`;
      if (!needsBlock.includes("stale?")) return `stale operator item missing stale? mark:\n${needsBlock}`;
      if (columns === 83 && !coordBlock.includes("stale?")) return `stale coordinator item missing stale? mark:\n${coordBlock}`;
      if (columns === 83 && (!needsBlock.includes("decision") || !needsBlock.includes("info"))) return `NEEDS YOU missing kind tags:\n${needsBlock}`;
      if (columns === 83 && !coordBlock.includes("coordinator-todo")) return `COORDINATOR missing kind tag:\n${coordBlock}`;
      return null;
    });
    checkLines(label, lines, clip);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

checkHelpers();
await checkKeys();
const cleanRows44 = await checkFrame("pane 44", "once", 44);
const cleanRows83 = await checkFrame("pane 83", "once", 83);
await checkFrame("piped --once (78 default)", "piped", 78);
await checkTwoSectionFrame(44);
await checkTwoSectionFrame(83);
for (const [columns, cleanRows] of [[44, cleanRows44], [83, cleanRows83]] as const) {
  await checkDirtyFrame("once", columns, cleanRows);
  await checkDirtyFrame("live", columns, cleanRows);
  await checkFrameLines(columns, cleanRows);
}
const shells = checkDocs();
console.log(`docs example shells: ${shells.join(", ")}`);

for (const f of failures) console.error(`FAIL ${f}`);
const total = passed + failures.length;
console.log(`selftest: ${passed}/${total} passed`);
process.exit(failures.length === 0 ? 0 : 1);
