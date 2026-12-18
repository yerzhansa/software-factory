/**
 * Terminal column width of a frame line, and clipping a line to a column limit.
 * Zero dependencies. Used by fleet-view-tui.ts so no frame line is wider than the pane:
 * a wider line wraps, and the extra rows push the top of the frame off the screen.
 *
 * A clipped line holds only printable text and SGR color codes. Text from outside the panel (hc messages, questions,
 * notes, PR titles) can hold line breaks, tabs and other escape codes, which a terminal draws as extra rows or
 * columns. So `\r\n`, `\n`, `\r` and `\t` become one space each, every other control character and every non-SGR
 * escape sequence is removed, and the width is the width of that cleaned line.
 */

const RESET = "\x1b[0m";
const ELLIPSIS = "…";
/** One whole CSI escape sequence (SGR colors, and any other CSI such as cursor or erase codes). */
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/y;
/** An SGR color code: a CSI with only digit, `;` or `:` parameters and the final byte `m`. The only escape kept. */
const SGR = /^\x1b\[[0-9;:]*m$/;
/**
 * One OSC, DCS, SOS, PM or APC string sequence (for example an OSC 8 hyperlink). It ends at BEL, at ST (`ESC \`),
 * before the next ESC (which starts a new sequence, such as the panel's own reset), or at the end of the line.
 */
const STRING_SEQ = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?/y;
const ZWJ = 0x200d;
const VS16 = 0xfe0f;

/** Code points that take 0 columns: combining marks, zero-width joiners and spaces, variation selectors, tags. */
const ZERO_WIDTH: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f], [0x0483, 0x0489], [0x0591, 0x05bd], [0x0610, 0x061a], [0x064b, 0x065f],
  [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x200b, 0x200f], [0x2060, 0x2064], [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f], [0xfe20, 0xfe2f], [0xfeff, 0xfeff], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];

/**
 * Code points that take 2 columns: East Asian Wide and Fullwidth (CJK, Hangul, fullwidth forms) and emoji with
 * default emoji presentation. The panel's own symbols (█ ░ ─ ♦ ● ○ ✓ ▶ ◎ ⏸ ◌ ✗ … ·) are NOT here, so they count 1.
 * East Asian Ambiguous symbols the panel draws (… · ─ █ ░ ○ ●) count 1, which is wrong only on terminals set to draw
 * ambiguous characters as 2 columns.
 * When unsure, a range is counted wide: counting too wide only clips a line early.
 */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4], [0x17000, 0x18cff], [0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f202], [0x1f210, 0x1f23b], [0x1f240, 0x1f248],
  [0x1f250, 0x1f251], [0x1f260, 0x1f265], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7ff],
  [0x1f900, 0x1faff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];

function inRanges(cp: number, ranges: readonly (readonly [number, number])[]): boolean {
  for (const [lo, hi] of ranges) {
    if (cp < lo) return false;
    if (cp <= hi) return true;
  }
  return false;
}

/** Columns one code point takes on its own: 0, 1 or 2. Control characters take 0. */
export function codePointWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x0300) return 1;
  if (inRanges(cp, ZERO_WIDTH)) return 0;
  return inRanges(cp, WIDE) ? 2 : 1;
}

/** One piece of a cleaned line: a whole SGR code (0 columns) or one code point with its width. */
type Piece = { text: string; width: number; escape: boolean };

/** True for a C0 control (U+0000–U+001F), DEL (U+007F) or a C1 control (U+0080–U+009F). */
const isControl = (cp: number) => cp < 0x20 || (cp >= 0x7f && cp < 0xa0);

/**
 * Cleans a line and splits it into SGR codes and code points (by code point, so a surrogate pair stays whole).
 * `\r\n`, `\n`, `\r` and `\t` become one space. Non-SGR CSI codes, string sequences (OSC and the like), a lone ESC
 * and every other control character are removed whole, so they take 0 columns and a cut can never split one.
 * A code point right after a ZWJ joins the emoji before it and takes 0 columns.
 * VS16 (U+FE0F) after a 1-column character asks for emoji presentation, which takes 2 columns: the VS16 adds the
 * second column. So a clip that keeps the base but drops the VS16 leaves a 1-column text character.
 * `changed` is true when the cleaned line differs from `s`.
 */
function pieces(s: string): { all: Piece[]; changed: boolean } {
  const all: Piece[] = [];
  let changed = false;
  let afterZwj = false;
  let prevWidth = 0;
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x1b) {
      CSI.lastIndex = i;
      STRING_SEQ.lastIndex = i;
      const m = CSI.exec(s) ?? STRING_SEQ.exec(s);
      const seq = m ? m[0] : "\x1b";
      i += seq.length;
      if (SGR.test(seq)) all.push({ text: seq, width: 0, escape: true });
      else changed = true;
      continue;
    }
    if (c === 0x0d || c === 0x0a || c === 0x09) {
      i += c === 0x0d && s.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      all.push({ text: " ", width: 1, escape: false });
      changed = true;
      afterZwj = false;
      prevWidth = 1;
      continue;
    }
    const cp = s.codePointAt(i) ?? 0;
    const text = String.fromCodePoint(cp);
    i += text.length;
    if (isControl(cp)) {
      changed = true;
      continue;
    }
    const width = afterZwj ? 0 : cp === VS16 && prevWidth === 1 ? 1 : codePointWidth(cp);
    all.push({ text, width, escape: false });
    afterZwj = cp === ZWJ;
    prevWidth = width;
  }
  return { all, changed };
}

/**
 * Visible terminal columns of `s` once cleaned (see `pieces`): SGR codes and removed sequences take 0, line breaks and
 * tabs 1, wide characters 2, zero-width characters 0. It is the width of what `clipToWidth` writes.
 */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const p of pieces(s).all) w += p.width;
  return w;
}

/**
 * Cleans `s` (see `pieces`) and clips it to at most `max` visible columns (`max` below 1 counts as 1).
 * A clean line that fits comes back byte-identical; a line that only needed cleaning comes back cleaned. Otherwise
 * every SGR code is kept, the visible characters past the limit are dropped (a wide character that would cross it is
 * dropped whole), a `…` marks the cut in the last allowed column, and the line ends with a reset, so color cannot
 * bleed into the next line.
 */
export function clipToWidth(s: string, max: number): string {
  const limit = Math.max(1, Math.floor(max));
  const { all, changed } = pieces(s);
  let total = 0;
  for (const p of all) total += p.width;
  if (total <= limit) return changed ? all.map((p) => p.text).join("") : s;
  const budget = limit - 1;
  let used = 0;
  let cut = false;
  let out = "";
  for (const p of all) {
    if (p.escape) {
      out += p.text;
      continue;
    }
    if (cut) continue;
    if (used + p.width > budget) {
      cut = true;
      out += ELLIPSIS;
      continue;
    }
    out += p.text;
    used += p.width;
  }
  return out + RESET;
}
