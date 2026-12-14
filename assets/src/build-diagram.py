#!/usr/bin/env python3
"""Draws the README diagram: assets/factory-light.svg and assets/factory-dark.svg.

The SVGs hold embedded fonts, so edit this file and run it instead of editing them:

    python3 -m venv ~/.fleet/venv && ~/.fleet/venv/bin/pip install fonttools brotli
    ~/.fleet/venv/bin/python assets/src/build-diagram.py

Colour and shape say who acts: you, an agent, a fresh agent, or a script. Keep the
labels true to the SKILL.md files, and keep the README alt text in step with DESC.
"""
import base64
import html
import io
import pathlib

from fontTools import subset
from fontTools.ttLib import TTFont

SRC = pathlib.Path(__file__).resolve().parent
OUT = SRC.parent
REGULAR = SRC / "fonts/Overpass-Regular.woff2"
BOLD = SRC / "fonts/Overpass-Bold.woff2"
MONO_BOLD = SRC / "fonts/OverpassMono-Bold.woff2"

THEMES = {
    "light": dict(
        ground="#F7F9FB",
        ink="#18202B",
        soft="#536072",
        rule="#D5DCE5",
        you="#DB6A00",
        you_ring="#F59E0B",
        agent="#2160D4",
        pulse="#FFFFFF",
        fresh="#0A8A60",
        fresh_pulse="#A7F3D0",
        script="#5A6678",
        tint="#E3F3EC",
        glyph="#FFFFFF",
    ),
    "dark": dict(
        ground="#10151D",
        ink="#EDF1F7",
        soft="#9DA9BB",
        rule="#2A3342",
        you="#FFA94A",
        you_ring="#FBBF24",
        agent="#6BA4FF",
        pulse="#FFFFFF",
        fresh="#3FCF9B",
        fresh_pulse="#D1FAE5",
        script="#A4B0C3",
        tint="#15302A",
        glyph="#10151D",
    ),
}
W, H = 960, 974
_F = TTFont(REGULAR)


def measure(s, size=14):
    """Width of a line of body text, so the gap in the frame always fits its caption."""
    cmap, hmtx = _F.getBestCmap(), _F["hmtx"]
    return round(sum(hmtx[cmap[ord(c)]][0] for c in s) * size / _F["head"].unitsPerEm)


SANS = "Overpass,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif"
MONO = "'Overpass Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace"


class Map:
    def __init__(self, t):
        self.t, self.o, self.chars = t, [], {"regular": set(), "bold": set(), "mono": set()}

    def add(self, s):
        self.o.append(s)

    # --- lines -------------------------------------------------------------
    def line(self, d, color, w=9, extra="", cap="round", cls=""):
        c_attr = f' class="{cls}"' if cls else ""
        self.add(
            f'<path{c_attr} d="{d}" fill="none" stroke="{self.t[color]}" stroke-width="{w}" '
            f'stroke-linecap="{cap}" stroke-linejoin="round"{extra}/>'
        )

    def arrow(self, x, y, color, rot=0, s=7):
        self.add(
            f'<path d="M{-s} {-s}L{s*.7:g} 0L{-s} {s}Z" fill="{self.t[color]}" stroke="{self.t[color]}" '
            f'stroke-width="2" stroke-linejoin="round" transform="translate({x} {y}) rotate({rot})"/>'
        )

    # --- text --------------------------------------------------------------
    def text(self, x, y, s, cls="d", anchor="middle", width=None):
        key = {"n": "mono", "k": "mono", "b": "bold"}.get(cls, "regular")
        self.chars[key] |= set(s)
        tl = f' textLength="{width}"' if width else ""
        a = "" if anchor == "start" else f' text-anchor="{anchor}"'
        self.add(f'<text class="{cls}" x="{x}" y="{y}"{a}{tl}>{html.escape(s)}</text>')

    def lead(self, x, y, bold, rest):
        """A bold name followed by its sentence, as one text run."""
        self.chars["bold"] |= set(bold)
        self.chars["regular"] |= set(rest)
        self.add(f'<text x="{x}" y="{y}"><tspan class="b">{html.escape(bold)}</tspan> {html.escape(rest)}</text>')

    def label(self, x, y, name, lines=(), mono=True, anchor="middle"):
        self.text(x, y, name, "n" if mono else "b", anchor)
        for i, l in enumerate(lines):
            self.text(x, y + 19 + i * 17, l, "d", anchor)

    # --- stations ----------------------------------------------------------
    def agent(self, x, y, r=10):
        self.add(
            f'<circle cx="{x}" cy="{y}" r="{r}" fill="{self.t["ground"]}" '
            f'stroke="{self.t["agent"]}" stroke-width="4"/>'
        )

    def fresh(self, x, y, r=6, halo=True):
        ring = f' stroke="{self.t["ground"]}" stroke-width="2"' if halo else ""
        self.add(f'<circle cx="{x}" cy="{y}" r="{r}" fill="{self.t["fresh"]}"{ring}/>')

    def script(self, x, y, r=10):
        self.add(
            f'<rect x="{x-r}" y="{y-r}" width="{2*r}" height="{2*r}" rx="3" fill="{self.t["ground"]}" '
            f'stroke="{self.t["script"]}" stroke-width="4"/>'
        )

    def you(self, x, y, r=17, pulse_cls=""):
        g, c = self.t["glyph"], self.t["you"]
        k = r / 17
        if pulse_cls:
            self.add(
                f'<circle class="you-halo {pulse_cls}" cx="{x}" cy="{y}" r="{r}" '
                f'fill="none" stroke="{self.t["you_ring"]}" stroke-width="2.5"/>'
            )
        self.add(
            f'<g transform="translate({x} {y}) scale({k:.3g})">'
            f'<circle r="17" fill="{c}" stroke="{self.t["ground"]}" stroke-width="3"/>'
            f'<circle cy="-4.6" r="4.4" fill="{g}"/>'
            f'<path d="M-8 9.2C-8 3.8 -4.6 1.6 0 1.6S8 3.8 8 9.2Z" fill="{g}"/></g>'
        )


def draw(theme):
    t = THEMES[theme]
    m = Map(t)
    R1, R2, R3 = 166, 380, 680
    LEFT, RIGHT, LOOP, A = 60, 846, 906, 56

    # frame: the safety hook surrounds everything, in the colour of a script
    T, B, Lx, Rx, C = 20, H - 20, 14, W - 14, 24
    top = "Optional safety hook blocks secret reads and destructive commands"
    g0, g1 = 48, 95 + measure(top)
    m.add(f'<rect x="{Lx}" y="{T}" width="{Rx-Lx}" height="{B-T}" rx="{C}" fill="{t["ground"]}"/>')
    m.line(
        f"M{g1} {T}H{Rx-C}A{C} {C} 0 0 1 {Rx} {T+C}V{B-C}A{C} {C} 0 0 1 {Rx-C} {B}H{Lx+C}"
        f"A{C} {C} 0 0 1 {Lx} {B-C}V{T+C}A{C} {C} 0 0 1 {Lx+C} {T}H{g0}",
        "script",
        2,
    )
    m.script(68, T, 6.5)
    m.text(84, T + 4.6, top, "d", "start", width=measure(top))

    # --- row 1: agree on it -------------------------------------------------
    adr = 398
    # you and the agent share the track until the ADR is agreed
    m.line(f"M84 {R1-4.5}H{adr}", "you", 7)
    m.line(f"M84 {R1+4.5}H{adr}", "agent", 7)
    # next milestone: outer loop, drawn first so the main track covers its end
    m.line(
        f"M806 {R3}H{LOOP-A}A{A} {A} 0 0 0 {LOOP} {R3-A}V{86+A}A{A} {A} 0 0 0 {LOOP-A} 86H508A40 40 0 0 0 508 {R1}",
        "script",
        5,
        cap="butt",
    )
    m.arrow(LOOP, 330, "script", -90, 8)
    m.arrow(468, 130, "script", 90, 8)
    m.text(850, 70, "Next milestone starts automatically in a fresh session", "d", "end")

    # main track; the stretch from your merge to /fleet is yours
    split, join, merge, fleet = 400, 132, 748, 788
    m.line(f"M{adr} {R1}H{merge}", "agent")
    m.line(
        f"M{merge} {R1}H{RIGHT-A}A{A} {A} 0 0 1 {RIGHT} {R1+A}V{R2-A}A{A} {A} 0 0 1 {RIGHT-A} {R2}H{fleet}",
        "you",
    )
    m.line(f"M{fleet} {R2}H{split}", "agent", cap="butt")

    # subtle travelling transit pulse along row 1 -> right turn -> row 2
    pulse_top = (
        f"M84 {R1+4.5}H{adr}L{adr} {R1}H{RIGHT-A}A{A} {A} 0 0 1 {RIGHT} {R1+A}"
        f"V{R2-A}A{A} {A} 0 0 1 {RIGHT-A} {R2}H{split}"
    )
    m.line(pulse_top, "pulse", 4, ' pathLength="1000"', cls="sig sig-top")

    # spec review loop with tangent clockwise chevron
    m.line(f"M572 {R1}A23 23 0 1 1 572.1 {R1}", "fresh", 4.5)
    m.arrow(595, R1 - 23, "fresh", 90, 4.8)
    m.fresh(572, R1 - 46, 8.5)
    m.text(608, 116, "/review-spec", "k", "start")
    m.text(608, 134, "new reviewer each round, up to 4", "d", "start")

    m.you(84, R1, pulse_cls="p1")
    m.agent(238, R1)
    m.agent(adr, R1)
    m.agent(572, R1)
    m.you(748, R1, pulse_cls="p2")
    y = R1 + 39
    m.label(84, y, "Your idea", mono=False)
    m.label(238, y, "/grill-me", ["asks you one question", "at a time"])
    m.label(adr, y, "Decision record", ["saves choices as an ADR,", "splits into milestones"], mono=False)
    m.label(572, y, "/spec-pr", ["writes the spec and", "opens a draft PR"])
    m.label(748, y, "You merge the spec", ["then run /fleet to build"], mono=False)

    # --- row 2: build it ----------------------------------------------------
    offs = [-35, -21, -7, 7, 21, 35]
    dev = [306, 330, 296, 320, 286, 310]
    rev = [212, 236, 202, 226, 192, 216]
    for idx, o in enumerate(offs):
        yy = R2 + o
        y0 = round(R2 + o * 3 / 35, 2)
        lane_d = (
            f"M{split+1} {y0}C{split-34} {y0} {split-26} {yy} {split-62} {yy}"
            f"H{join+62}C{join+26} {yy} {join+34} {y0} {join-1} {y0}"
        )
        m.line(lane_d, "agent", 3, cap="butt")
        if idx in (1, 4):
            m.line(lane_d, "pulse", 2.2, ' pathLength="300"', cls=f"sig sig-lane-{idx}")
    for o, d, r in zip(offs, dev, rev):
        m.add(
            f'<circle cx="{d}" cy="{R2+o}" r="4.2" fill="{t["ground"]}" '
            f'stroke="{t["agent"]}" stroke-width="2.8"/>'
        )
        m.fresh(r, R2 + o, 6)

    spine_left = (
        f"M{join} {R2}H{LEFT+A}A{A} {A} 0 0 0 {LEFT} {R2+A}"
        f"V{R3-A}A{A} {A} 0 0 0 {LEFT+A} {R3}H124"
    )
    m.line(spine_left, "agent", cap="butt")
    m.line(spine_left, "pulse", 4, ' pathLength="500"', cls="sig sig-left")
    m.label(
        122,
        290,
        "Developer agents",
        ["up to 6 at once, each in its own", "worktree with a fresh reviewer"],
        mono=False,
        anchor="start",
    )

    # --- before any code: two optional branches (drawn RIGHT -> LEFT) -------
    up, lo, gate, audit = R2 - 48, R2 + 50, 646, 480
    for yy in (up, lo):
        m.line(f"M746 {R2}C718 {R2} 724 {yy} 694 {yy}H{gate+25}", "agent", 4.5, ' stroke-dasharray="8 8"', cls="opt-flow")
        m.line(f"M{gate-26} {yy}H{audit+20}", "agent", 4.5, ' stroke-dasharray="8 8"', cls="opt-flow")
        m.line(f"M{audit-19} {yy}H438C410 {yy} 426 {R2} 402 {R2}", "agent", 4.5, ' stroke-dasharray="8 8"', cls="opt-flow")
        m.arrow((gate + audit) // 2, yy, "agent", 180, 5.2)
        m.agent(gate, yy, r=16)
        m.fresh(audit, yy, 10.5)

    # a pencil for the design mockup, a small state graph for the TLA+ model
    ink = t["agent"]
    m.add(
        f'<g transform="translate({gate} {up}) rotate(45)" fill="{ink}">'
        f'<path d="M-2.7 -8.6a1.2 1.2 0 0 1 1.2 -1.2h3a1.2 1.2 0 0 1 1.2 1.2v1.3h-5.4z"/>'
        f'<path d="M-2.7 -5.9h5.4v9.2l-2.7 5.4l-2.7 -5.4z"/></g>'
    )
    m.add(
        f'<g transform="translate({gate} {lo})" fill="{ink}" stroke="{ink}">'
        f'<path d="M-5.5 -4.5L5.5 -3.5L0 5.8Z" fill="none" stroke-width="1.8"/>'
        f'<circle cx="-5.5" cy="-4.5" r="2.3"/><circle cx="5.5" cy="-3.5" r="2.3"/><circle cy="5.8" r="2.3"/></g>'
    )
    m.text((gate + audit) / 2, R2 - 20, "if the UI changes", "d")
    m.text((gate + audit) / 2, R2 + 31, "if state is complex", "d")
    m.label(gate, up - 62, "/design-gate", ["mocks up each screen", "in Claude Design"])
    m.label(audit, up - 62, "Fresh design review", ["runs before coding,", "up to 2 rounds"], mono=False)
    m.label(gate, lo + 39, "Architecture + TLC", ["checks every state", "in a TLA+ model"], mono=False)
    m.label(audit, lo + 39, "Independent audit", ["must pass before", "coding starts"], mono=False)
    m.agent(788, R2)
    m.label(802, R2 + 36, "/fleet", ["plans and delegates,", "never writes code"])

    # --- row 3: prove it ----------------------------------------------------
    gates = [
        ("spec-verification", "every PR", True),
        ("regression-check", "every PR", True),
        ("fresh-code-review", "every PR", True),
        ("e2e-video-verification", "if users can see it", False),
        ("design-diff", "if the UI changes", False),
        ("local-subsystem-models", "if a model covers it", False),
        ("formal-verification", "if it's big or stateful", False),
    ]
    px, pw, ph, gap = 196, 380, 23, 28
    fan_in, fan_out = 124, 678
    for i, (name, when, always) in enumerate(gates):
        yy = R3 + (i - 3) * gap
        d_in = f"M{fan_in} {R3}H{fan_in+12}C{fan_in+42} {R3} {px-28} {yy} {px} {yy}"
        d_out = f"M{px+pw} {yy}C{px+pw+28} {yy} {fan_out-56} {R3} {fan_out-24} {R3}H{fan_out}"
        m.line(d_in, "fresh", 3)
        m.line(d_out, "fresh", 3)
        m.line(d_in, "fresh_pulse", 2.2, ' pathLength="140"', cls="sig sig-v-in")
        m.line(d_out, "fresh_pulse", 2.2, ' pathLength="140"', cls="sig sig-v-out")
    for i, (name, when, always) in enumerate(gates):
        yy = R3 + (i - 3) * gap
        fill = t["tint"] if always else t["ground"]
        dash = "" if always else ' stroke-dasharray="5 4"'
        m.add(
            f'<rect x="{px}" y="{yy-ph/2}" width="{pw}" height="{ph}" rx="{ph/2}" '
            f'fill="{fill}" stroke="{t["fresh"]}" stroke-width="1.75"{dash}/>'
        )
        m.fresh(px + 16, yy, 5, halo=False)
        m.text(px + 29, yy + 4.6, name, "k", "start")
        m.text(px + pw - 15, yy + 4.6, when, "d", "end")
    m.lead(px, R3 - 3 * gap - 23, "Up to seven checks", "by fresh agents who never talk to the builders")

    # repair path: check-ready -> builders
    ry = 541
    m.line(f"M{fan_out} {R3}V{ry+16}A16 16 0 0 0 {fan_out-16} {ry}H278A16 16 0 0 1 262 {ry-16}V{R2+46}", "agent", 3)
    m.arrow(262, R2 + 44, "agent", -90, 6)
    m.text(286, ry - 9, "If a check finds a serious bug, builders fix it and re-run", "d", "start")

    spine_end = f"M{fan_out} {R3}H806"
    m.line(spine_end, "agent")
    m.line(spine_end, "pulse", 4, ' pathLength="160"', cls="sig sig-end")
    m.line(f"M806 {R3}V{R3+78}", "you", 4.5)
    m.arrow(662, R1, "agent", 0, 9)
    m.arrow(RIGHT, 272, "you", 90, 9)
    m.arrow(563, R2, "agent", 180, 9)
    m.arrow(LEFT, 534, "agent", 90, 9)
    m.arrow(748, R3, "agent", 0, 9)
    m.agent(fan_in, R3)
    m.script(fan_out, R3)
    m.agent(806, R3)
    m.you(806, R3 + 70, pulse_cls="p3")
    m.label(fan_in, R3 + 36, "PR", ["to main"], mono=False)
    m.label(fan_out, R3 + 37, "check-ready", ["every pass must be", "on the latest commit"])
    m.label(806, R3 - 59, "main", ["/fleet merges", "when CI is green"])
    m.label(806, R3 + 112, "You release", ["deploys wait for you too"], mono=False)

    # --- many fleets --------------------------------------------------------
    m.add(f'<path d="M48 834H912" stroke="{t["rule"]}" stroke-width="1.5"/>')
    cy = 872
    m.line(f"M398 {cy}H836", "agent", 2.5, ' stroke-dasharray="1 7"', cls="coord-flow")
    m.agent(398, cy)
    m.text(58, cy - 8, "/coordinator", "n", "start")
    m.text(58, cy + 12, "watches many lines like this one and", "d", "start")
    m.text(58, cy + 29, "brings you only the decisions", "d", "start")

    def mini(x, local=False):
        g = t["ground"]
        m.add(f'<rect x="{x-34}" y="{cy-24}" width="68" height="48" rx="11" fill="{g}" stroke="{t["rule"]}" stroke-width="1.5"/>')
        if local:
            m.line(f"M{x-20} {cy}H{x+20}", "agent", 3.2)
            for dx in (-20, 0, 20):
                m.add(f'<circle cx="{x+dx}" cy="{cy}" r="4" fill="{g}" stroke="{t["agent"]}" stroke-width="2.4"/>')
        else:
            m.line(f"M{x-20} {cy-12}H{x+8}M{x+12} {cy}H{x-14}a6 6 0 0 0 0 12H{x-8}", "agent", 3.2)
            m.line(f"M{x+8} {cy-12}H{x+14}a6 6 0 0 1 0 12H{x+12}", "you", 3.2)
            m.line(f"M{x-8} {cy+12}H{x+8}", "fresh", 3.2)
            m.line(f"M{x+8} {cy+12}H{x+20}", "agent", 3.2)
            m.add(f'<circle cx="{x-20}" cy="{cy-12}" r="3.6" fill="{t["you"]}"/><circle cx="{x+8}" cy="{cy-12}" r="3.6" fill="{t["you"]}"/>')

    for x, s, loc in ((512, "one repo", False), (674, "another repo", False), (836, "local folder (non-git)", True)):
        mini(x, loc)
        m.text(x, cy + 43, s, "d")

    # --- footer and key -----------------------------------------------------
    m.script(68, H - 42, 6.5)
    m.text(84, H - 37.4, "check-factory.sh checks the factory itself with 6 TLA+ models and 1,200+ hook tests", "d", "start")

    k1, k2 = 66, 94
    m.you(68, k1, 10)
    m.text(86, k1 + 4.6, "you", "d", "start")
    m.agent(140, k1, 7)
    m.text(156, k1 + 4.6, "agent", "d", "start")
    m.fresh(228, k1, 8)
    m.text(244, k1 + 4.6, "fresh agent (clean session)", "d", "start")
    m.script(68, k2, 6.5)
    m.text(86, k2 + 4.6, "plain script", "d", "start")
    m.line(f"M212 {k2}H236", "agent", 5, ' stroke-dasharray="6 9"')
    m.text(244, k2 + 4.6, "only when needed", "d", "start")
    return m


def face(family, weight, path, chars):
    f = TTFont(path, recalcTimestamp=False)  # same input, same bytes
    opt = subset.Options(flavor="woff2", layout_features=["kern"], hinting=False)
    s = subset.Subsetter(opt)
    s.populate(text="".join(sorted(chars)))
    s.subset(f)
    f.flavor = "woff2"
    buf = io.BytesIO()
    f.save(buf)
    b = base64.b64encode(buf.getvalue()).decode()
    return f"@font-face{{font-family:'{family}';font-weight:{weight};src:url(data:font/woff2;base64,{b}) format('woff2')}}"


ANIM_CSS = (
    ".sig{opacity:0;pointer-events:none}"
    ".sig-top{stroke-dasharray:50 1060;animation:sfTop 10.5s linear infinite}"
    ".sig-lane-1{stroke-dasharray:26 320;animation:sfLane 10.5s linear infinite}"
    ".sig-lane-4{stroke-dasharray:26 320;animation:sfLane 10.5s linear infinite;animation-delay:.35s}"
    ".sig-left{stroke-dasharray:36 540;animation:sfLeft 10.5s linear infinite}"
    ".sig-v-in{stroke-dasharray:24 160;animation:sfVIn 10.5s linear infinite}"
    ".sig-v-out{stroke-dasharray:24 160;animation:sfVOut 10.5s linear infinite}"
    ".sig-end{stroke-dasharray:28 200;animation:sfEnd 10.5s linear infinite}"
    ".opt-flow{animation:sfDash 2.6s linear infinite}"
    ".coord-flow{animation:sfDot 2.2s linear infinite}"
    ".you-halo{transform-box:fill-box;transform-origin:center;animation:sfPulse 4.6s cubic-bezier(.23,1,.32,1) infinite;opacity:0}"
    ".p1{animation-delay:0s}.p2{animation-delay:1.5s}.p3{animation-delay:3.1s}"
    "@keyframes sfTop{0%{stroke-dashoffset:50;opacity:0}4%{opacity:.8}42%{stroke-dashoffset:-1016;opacity:.8}46%,100%{stroke-dashoffset:-1016;opacity:0}}"
    "@keyframes sfLane{0%,38%{stroke-dashoffset:26;opacity:0}42%{opacity:.76}57%{stroke-dashoffset:-300;opacity:.76}61%,100%{stroke-dashoffset:-300;opacity:0}}"
    "@keyframes sfLeft{0%,53%{stroke-dashoffset:36;opacity:0}57%{opacity:.8}73%{stroke-dashoffset:-506;opacity:.8}77%,100%{stroke-dashoffset:-506;opacity:0}}"
    "@keyframes sfVIn{0%,70%{stroke-dashoffset:24;opacity:0}73%{opacity:.72}82%{stroke-dashoffset:-142;opacity:.72}85%,100%{stroke-dashoffset:-142;opacity:0}}"
    "@keyframes sfVOut{0%,78%{stroke-dashoffset:24;opacity:0}81%{opacity:.72}90%{stroke-dashoffset:-142;opacity:.72}93%,100%{stroke-dashoffset:-142;opacity:0}}"
    "@keyframes sfEnd{0%,86%{stroke-dashoffset:28;opacity:0}89%{opacity:.82}98%{stroke-dashoffset:-174;opacity:.82}100%{stroke-dashoffset:-174;opacity:0}}"
    "@keyframes sfDash{from{stroke-dashoffset:0}to{stroke-dashoffset:-32}}"
    "@keyframes sfDot{from{stroke-dashoffset:0}to{stroke-dashoffset:-16}}"
    "@keyframes sfPulse{0%{transform:scale(1);opacity:.45}55%{transform:scale(1.5);opacity:0}100%{transform:scale(1.5);opacity:0}}"
    "@media (prefers-reduced-motion:reduce){.sig,.you-halo{animation:none!important;opacity:0!important}.opt-flow,.coord-flow{animation:none!important}}"
)

TITLE = "How Software Factory takes a feature from idea to main"
DESC = (
    "You work with /grill-me on a decision record split into milestones, then /spec-pr writes the spec "
    "and runs up to four fresh /review-spec rounds. Once you merge the spec and start /fleet, UI changes "
    "go through /design-gate in Claude Design with a fresh review, and complex state goes through TLA+ "
    "modeling with an independent audit before coding starts. Up to six developer agents build in separate "
    "worktrees, each with a fresh reviewer, before opening a pull request to main. Fresh agents isolated "
    "from the builders run up to seven checks; if they find a serious bug, builders fix it and re-run, "
    "and check-ready only passes when every check is green on the latest commit. /fleet merges on green "
    "CI and starts the next milestone automatically in a fresh session, while releases and deploys wait "
    "for you. /coordinator watches multiple fleets at once, and an optional safety hook blocks secret "
    "reads and destructive commands."
)


def main():
    for name, t in THEMES.items():
        m = draw(name)
        fonts = (
            face("Overpass", 400, REGULAR, m.chars["regular"])
            + face("Overpass", 700, BOLD, m.chars["bold"])
            + face("Overpass Mono", 700, MONO_BOLD, m.chars["mono"])
        )
        css = (
            f"{fonts}text{{font-family:{SANS};font-size:14px;font-variant-ligatures:none;fill:{t['soft']}}}"
            f".b{{font-size:16px;font-weight:700;fill:{t['ink']}}}"
            f".n{{font-family:{MONO};font-size:15.5px;font-weight:700;fill:{t['ink']}}}"
            f".k{{font-family:{MONO};font-size:13.5px;font-weight:700;fill:{t['ink']}}}"
            f"{ANIM_CSS}"
        )
        svg = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
            f'role="img" aria-labelledby="t d"><title id="t">{TITLE}</title><desc id="d">{DESC}</desc>'
            f"<style>{css}</style>\n" + "\n".join(m.o) + "\n</svg>\n"
        )
        path = OUT / f"factory-{name}.svg"
        path.write_text(svg)
        print(f"{path.name} {len(svg) / 1024:.1f} KB")


if __name__ == "__main__":
    main()
