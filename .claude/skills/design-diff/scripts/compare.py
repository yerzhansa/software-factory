#!/usr/bin/env python3
"""Compare two design-diff captures: design vs implementation, or baseline vs current.

Usage:
  python3 -I compare.py --design D.json --impl I.json --out <dir>
      [--design-png D.png --impl-png I.png] [--mode design|regression]
      [--px-tol 1] [--color-tol 3] [--ignore-text REGEX ...] [--pixel]

Writes <out>/report.md, <out>/findings.json and, with PNGs, <out>/board.png.
Each PNG must show exactly its capture's scope rect (meta.scope.rect), at any scale; with
--impl-frame/--design-frame X,Y,W,H that side's PNG shows only the frame.
"""
import argparse
import difflib
import json
import os
import re
from collections import defaultdict

SEV_ORDER = {"high": 0, "medium": 1, "low": 2}
# CSS initial values, used for properties a capture leaves out (Figma captures carry only what a layer sets).
DEFAULTS = {
    "font-family": "", "font-size": "16px", "font-weight": "400", "font-style": "normal", "line-height": "normal",
    "letter-spacing": "normal", "text-transform": "none", "text-decoration-line": "none", "text-align": "left",
    "color": "rgba(0, 0, 0, 1)", "white-space": "normal", "text-overflow": "clip", "-webkit-line-clamp": "none",
    "vertical-align": "baseline", "background-color": "rgba(0, 0, 0, 0)", "background-image": "none", "opacity": "1",
    "box-shadow": "none", "outline-style": "none", "outline-width": "0px", "outline-color": "rgba(0, 0, 0, 1)",
    "outline-offset": "0px", "display": "block", "flex-direction": "row", "flex-wrap": "nowrap", "align-items": "normal",
    "justify-content": "normal", "row-gap": "normal", "column-gap": "normal", "grid-template-columns": "none",
    "position": "static", "overflow-x": "visible", "overflow-y": "visible", "z-index": "auto", "min-width": "auto",
    "max-width": "none", "min-height": "auto", "max-height": "none", "fill": "none", "stroke": "none",
    "stroke-width": "1px", "cursor": "auto", "pointer-events": "auto", "transition-duration": "0s",
    **{f"border-{s}-{k}": v for s in ("top", "right", "bottom", "left")
       for k, v in (("width", "0px"), ("style", "none"), ("color", "rgba(0, 0, 0, 1)"))},
    **{f"border-{c}-radius": "0px" for c in ("top-left", "top-right", "bottom-right", "bottom-left")},
    **{f"{k}-{s}": "0px" for k in ("padding", "margin") for s in ("top", "right", "bottom", "left")},
}
SIDES = ("top", "right", "bottom", "left")
CORNERS = ("top-left", "top-right", "bottom-right", "bottom-left")
CONTAINER_KINDS = {"box", "layout", "control"}
SOLID_KINDS = {"box", "control"}
# Which CSS variable names may describe a value of each kind: (include, exclude).
TOKEN_HINTS = {
    "spacing": (r"space|spacing|gap|pad|margin|inset|gutter", r"line-height|leading|font|radius"),
    "radius": (r"radius|rounded", r"^$"),
    "font-size": (r"fs-|font-size|text-.*size|type", r"line-height|leading"),
    "line-height": (r"leading|line-height|lh", r"^$"),
    "size": (r"(^|-)(w|h)-|width|height|size|control|input|row|tab|badge", r"line-height|leading|font|text|icon"),
    "icon-size": (r"icon", r"^$"),
    "text": (r"text|fg|ink|foreground|content|color-black|primary|secondary|tertiary", r"^$"),
    "surface": (r"surface|bg|background|fill|white|panel|card", r"^$"),
    "border": (r"stroke|border|line|divider|outline", r"^$"),
    "icon": (r"icon|text|fg|ink|color", r"^$"),
}


# ---------- value parsing ----------

def px(v):
    if v is None:
        return None
    m = re.match(r"^(-?[\d.]+)px$", str(v).strip())
    return float(m.group(1)) if m else None


def color(v):
    m = re.match(r"rgba?\(([^)]+)\)", str(v or ""))
    if not m:
        return None
    parts = [p.strip() for p in re.split(r"[,\s/]+", m.group(1)) if p.strip()]
    try:
        r, g, b = (float(x) for x in parts[:3])
        a = float(parts[3]) if len(parts) > 3 else 1.0
    except ValueError:
        return None
    return (round(r), round(g), round(b), round(a, 3))


def color_str(c):
    if c is None:
        return "none"
    r, g, b, a = c
    if a == 0:
        return "transparent"
    hexv = f"#{r:02X}{g:02X}{b:02X}"
    return hexv if a >= 0.999 else f"{hexv} @{a:g}"


WEIGHT_WORDS = {"thin": 100, "hairline": 100, "extralight": 200, "ultralight": 200, "light": 300, "regular": 400,
                "normal": 400, "book": 400, "medium": 500, "semibold": 600, "demibold": 600, "bold": 700,
                "extrabold": 800, "ultrabold": 800, "black": 900, "heavy": 900}


def family_parts(v):
    """First family, squashed, and the weight its name carries: "BasierCircle-Medium" -> ("basiercircle", 500)."""
    f = re.sub(r"[\s_-]+", "", str(v or "").split(",")[0].strip().strip("\"'").lower())
    for w in sorted(WEIGHT_WORDS, key=len, reverse=True):
        if f.endswith(w) and len(f) > len(w):
            return f[: -len(w)], WEIGHT_WORDS[w]
    return f, None


def family(v):
    return family_parts(v)[0]


def norm_text(s):
    return re.sub(r"\s+", " ", s or "").strip().lower().rstrip(":*").strip()


def line_height(n):
    lh = px(n["styles"].get("line-height"))
    if lh is not None:
        return lh
    if n.get("lineBox"):
        return float(n["lineBox"])
    return round((px(n["styles"].get("font-size")) or 16) * 1.2, 1)


# ---------- capture model ----------

class Capture:
    def __init__(self, path, frame=None):
        with open(path) as f:
            data = json.load(f)
        self.path = path
        self.meta = data["meta"]
        self.source = self.meta.get("source", "dom")
        self.nodes = data["nodes"]
        for n in self.nodes:
            n["styles"] = {**DEFAULTS, **n["styles"]}
            n.setdefault("states", {})
        if frame:
            self.crop(frame)
        self.by_id = {n["id"]: n for n in self.nodes}
        self.children = defaultdict(list)
        for n in self.nodes:
            self.children[n["parent"]].append(n["id"])
        r = self.meta["scope"]["rect"]
        self.scope = {"x": 0, "y": 0, "w": r["w"], "h": r["h"]}
        self.colors, self.lengths = defaultdict(list), defaultdict(list)
        for name, value in (data.get("cssVars") or {}).items():
            c = color(value)
            if c is not None:
                self.colors[c].append(name)
            elif px(value) is not None:
                self.lengths[px(value)].append(name)

    def crop(self, frame):
        """Keep only the region the other side's frame shows: frame = (x, y, w, h) in scope coordinates.
        The root becomes a bare box of that size, so the wider page around it is not compared."""
        fx, fy, fw, fh = frame
        inside = lambda r: r["x"] < fx + fw and fx < r["x"] + r["w"] and r["y"] < fy + fh and fy < r["y"] + r["h"]
        parent = {n["id"]: n["parent"] for n in self.nodes}
        keep = {}
        for n in self.nodes:
            if n["parent"] == -1:
                n.update(kinds=["layout"], styles=dict(DEFAULTS), rect={"x": fx, "y": fy, "w": fw, "h": fh})
            elif not inside(n["rect"]):
                continue
            p = n["parent"]
            while p != -1 and p not in keep:
                p = parent[p]
            n["parent"] = p
            keep[n["id"]] = n
        for n in keep.values():
            for key in ("rect", "ink"):
                if n.get(key):
                    n[key] = {**n[key], "x": n[key]["x"] - fx, "y": n[key]["y"] - fy}
        self.nodes = list(keep.values())
        self.meta = {**self.meta, "scope": {**self.meta["scope"], "rect": {"x": fx, "y": fy, "w": fw, "h": fh},
                                            "frame": f"{fx:g},{fy:g} {fw:g}x{fh:g}"}}

    def ancestors(self, nid):
        p = self.by_id[nid]["parent"]
        while p != -1:
            yield p
            p = self.by_id[p]["parent"]

    def token(self, kind, value, hint):
        if not hint:
            return []
        inc, exc = TOKEN_HINTS[hint]
        names = (self.colors if kind == "color" else self.lengths).get(value) or []
        return sorted((n for n in names if re.search(inc, n) and not re.search(exc, n)), key=len)[:2]


def show(cap, kind, value, raw, hint):
    names = cap.token(kind, value, hint)
    return f"{raw} ({', '.join(names)})" if names else raw


# ---------- labels ----------

def context(cap, n):
    for a in cap.ancestors(n["id"]):
        an = cap.by_id[a]
        t = an["text"] or an["name"] or an.get("fullText")
        if t:
            return f"\"{t[:32]}\""
    return "scope"


def label(cap, n):
    if n["text"]:
        return f"\"{n['text'][:48]}\""
    if n["name"]:
        return f"{n['role'] or n['tag']} \"{n['name'][:40]}\""
    if "icon" in n["kinds"]:
        return f"icon in {context(cap, n)}"
    if n.get("fullText"):
        return f"{n['role'] or n['tag']} with \"{n['fullText'][:40]}\""
    return f"{'/'.join(n['kinds'])} <{n['tag']}> in {context(cap, n)}"


def where(r):
    return f"{r['x']:g},{r['y']:g} {r['w']:g}x{r['h']:g}" if r else ""


def center(n):
    return n["rect"]["x"] + n["rect"]["w"] / 2, n["rect"]["y"] + n["rect"]["h"] / 2


REFS = (
    lambda n: (n["rect"]["x"], n["rect"]["y"]),
    lambda n: (n["rect"]["x"] + n["rect"]["w"], n["rect"]["y"]),
    lambda n: (n["rect"]["x"], n["rect"]["y"] + n["rect"]["h"]),
    center,
)


def reading(n):
    return n["rect"]["y"], n["rect"]["x"]


def row_ranks(rects):
    """Reading position of each rect: rows are runs of rects that overlap vertically by half the shorter one,
    so an icon beside two lines of text, or taller than its text, stays in the text's row."""
    rows, row_of = [], {}
    for k in sorted(range(len(rects)), key=lambda k: rects[k]["y"] + rects[k]["h"] / 2):
        r = rects[k]
        for q, (top, bot) in enumerate(rows):
            if min(bot, r["y"] + r["h"]) - max(top, r["y"]) >= 0.5 * min(r["h"], bot - top):
                rows[q] = (min(top, r["y"]), max(bot, r["y"] + r["h"]))
                row_of[k] = q
                break
        else:
            rows.append((r["y"], r["y"] + r["h"]))
            row_of[k] = len(rows) - 1
    rank = {q: n for n, q in enumerate(sorted(range(len(rows)), key=lambda q: rows[q][0]))}
    keyed = sorted(range(len(rects)), key=lambda k: (rank[row_of[k]], rects[k]["x"]))
    return [keyed.index(k) for k in range(len(rects))]


# ---------- matching ----------

class Matcher:
    """Pairs design nodes with implementation nodes. d2i may map several design nodes to one
    implementation node (a design wrapper and its child that the implementation renders as one element)."""

    def __init__(self, d, i, ignore):
        self.d, self.i = d, i
        self.d2i, self.i2d, self.how = {}, {}, {}
        self.ignore = ignore

    def pair(self, a, b, how, alias=False):
        if a in self.d2i or (b in self.i2d and not alias):
            return False
        self.d2i[a] = b
        self.how[a] = how
        self.i2d.setdefault(b, a)
        return True

    def free(self, cap, kinds, mapping):
        return [n for n in cap.nodes if set(n["kinds"]) & kinds and n["id"] not in mapping]

    def run(self):
        d, i = self.d, self.i
        text_key = lambda n: norm_text(n["text"])
        ctrl_key = lambda n: (n["role"], norm_text(n["name"] or n.get("fullText") or n["text"]))
        for kinds, key, how in (({"text"}, text_key, "text"), ({"control"}, ctrl_key, "role")):
            gd, gi = defaultdict(list), defaultdict(list)
            for n in self.free(d, kinds, self.d2i):
                if key(n) and key(n) != ("", ""):
                    gd[key(n)].append(n)
            for n in self.free(i, kinds, self.i2d):
                if key(n) and key(n) != ("", ""):
                    gi[key(n)].append(n)
            for k, ds in gd.items():
                for a, b in zip(sorted(ds, key=reading), sorted(gi.get(k, []), key=reading)):
                    self.pair(a["id"], b["id"], how)
        self.fuzzy()
        self.placeholders()
        if d.nodes and i.nodes and d.nodes[0]["parent"] == -1 and i.nodes[0]["parent"] == -1:
            self.pair(d.nodes[0]["id"], i.nodes[0]["id"], "scope")
        for _ in range(3):
            self.containers()
        self.prefer_painted()
        for kinds in ({"box", "control"}, {"icon"}, {"image"}):
            self.by_neighbour(kinds)
        self.by_position()
        self.containers()

    def fuzzy(self):
        left = self.free(self.i, {"text"}, self.i2d)
        for a in sorted(self.free(self.d, {"text"}, self.d2i), key=reading):
            best, score = None, 0.0
            for b in left:
                if b["id"] in self.i2d:
                    continue
                r = difflib.SequenceMatcher(None, norm_text(a["text"]), norm_text(b["text"])).ratio()
                if r > score:
                    best, score = b, r
            if best is not None and score >= 0.75:
                self.pair(a["id"], best["id"], "fuzzy")

    def placeholders(self):
        """A design text drawn inside an input pairs with the input whose placeholder says the same."""
        inputs = [n for n in self.i.nodes if n["states"].get("placeholder")]
        for a in sorted(self.free(self.d, {"text"}, self.d2i), key=reading):
            for b in inputs:
                if norm_text(b["states"]["placeholder"]) == norm_text(a["text"]):
                    self.pair(a["id"], b["id"], "placeholder", alias=True)
                    break

    def content_sets(self):
        ds, is_ = defaultdict(set), defaultdict(set)
        for a, b in self.d2i.items():
            if not ({"text", "control", "icon"} & set(self.d.by_id[a]["kinds"])):
                continue
            for x in [a, *self.d.ancestors(a)]:
                ds[x].add(a)
            for x in [b, *self.i.ancestors(b)]:
                is_[x].add(a)
        return ds, is_

    def containers(self):
        ds, is_ = self.content_sets()
        cands = []
        for dn in self.d.nodes:
            if dn["id"] in self.d2i or not (set(dn["kinds"]) & CONTAINER_KINDS) or not ds.get(dn["id"]):
                continue
            sd = ds[dn["id"]]
            for inn in self.i.nodes:
                if not (set(inn["kinds"]) & CONTAINER_KINDS):
                    continue
                si = is_.get(inn["id"])
                if not si:
                    continue
                j = len(sd & si) / len(sd | si)
                ad = dn["rect"]["w"] * dn["rect"]["h"] or 1
                ai = inn["rect"]["w"] * inn["rect"]["h"] or 1
                if j < 0.6 or max(ad, ai) / min(ad, ai) > 4:
                    continue
                taken = inn["id"] in self.i2d
                if taken:
                    # Alias only along one ancestor chain: design wrapper + child -> one implementation element.
                    other = self.i2d[inn["id"]]
                    chain = other in set(self.d.ancestors(dn["id"])) or dn["id"] in set(self.d.ancestors(other))
                    if j < 1 or not chain:
                        continue
                same = 1 if set(dn["kinds"]) & set(inn["kinds"]) else 0
                sim = min(ad, ai) / max(ad, ai)
                cands.append((j, 0 if taken else 1, round(sim * 4), same, sim, dn["id"], inn["id"], taken))
        for *_, a, b, taken in sorted(cands, reverse=True):
            self.pair(a, b, "alias" if taken else "contains", alias=taken)

    def prefer_painted(self):
        """A painted design box paired with an unpainted wrapper moves to the painted element that
        occupies the same rect (a wrapper and its styled child, or a label laid over a styled button)."""
        i = self.i
        same = lambda r, q: all(abs(r[k] - q[k]) <= 2 for k in ("x", "y", "w", "h"))
        for a, b in list(self.d2i.items()):
            if "box" not in self.d.by_id[a]["kinds"] or "box" in i.by_id[b]["kinds"]:
                continue
            rb = i.by_id[b]["rect"]
            near = {b, *i.ancestors(b), *i.children[b]}
            for c in list(i.children[b]):
                near.update(i.children[c])
            dr = self.d.by_id[a]["rect"]
            target, best = None, None
            for n in i.nodes:
                if n["id"] not in near or n["id"] in self.i2d or "box" not in n["kinds"]:
                    continue
                r = n["rect"]
                if same(r, rb):
                    score = 0
                elif all(0.75 <= (r[k] or 1) / (dr[k] or 1) <= 1.33 for k in ("w", "h")):
                    score = 1 + abs(r["w"] - dr["w"]) + abs(r["h"] - dr["h"])
                else:
                    continue
                if best is None or score < best:
                    target, best = n, score
            if target is None:
                continue
            del self.d2i[a]
            if self.i2d.get(b) == a:
                others = [x for x, y in self.d2i.items() if y == b]
                if others:
                    self.i2d[b] = others[0]
                else:
                    del self.i2d[b]
            self.pair(a, target["id"], "painted")

    def by_neighbour(self, kinds):
        """Same offset from a matched neighbour, measured from the corner or centre that fits best,
        so a wider text block next to an icon does not break the match. Candidates sit inside the
        element the design node's container matched, have a similar size, and the closest pairs win."""
        d, i = self.d, self.i
        anchors = [d.by_id[a] for a in self.d2i
                   if not ({"icon", "image"} & set(d.by_id[a]["kinds"])) and d.by_id[a]["parent"] != -1]
        fits = lambda n, m: all(abs(n["rect"][k] - m["rect"][k]) <= 8 or 0.5 <= (m["rect"][k] or 1) / (n["rect"][k] or 1) <= 2
                                for k in ("w", "h"))
        same = lambda r, q: all(abs(r[k] - q[k]) <= 2 for k in ("x", "y", "w", "h"))
        shadow = lambda m: any(k in self.i2d and same(i.by_id[k]["rect"], m["rect"]) for k in [*i.children[m["id"]], m["parent"]])
        free_i = [m for m in self.free(i, kinds, self.i2d) if not shadow(m)]
        cands = []
        for n in self.free(d, kinds, self.d2i):
            cx, cy = center(n)
            cont = next((p for p in d.ancestors(n["id"]) if p in self.d2i), None)
            pool = free_i
            if cont is not None and d.by_id[cont]["parent"] != -1:
                ic = self.d2i[cont]
                pool = [m for m in free_i if ic in set(i.ancestors(m["id"]))]
            pool = [m for m in pool if fits(n, m)]
            near = sorted(anchors, key=lambda a: abs(center(a)[0] - cx) + abs(center(a)[1] - cy))[:6]
            for a in near:
                if abs(center(a)[0] - cx) + abs(center(a)[1] - cy) > 240:
                    continue
                b = i.by_id[self.d2i[a["id"]]]
                for m in pool:
                    dd = min(abs((ref(m)[0] - ref(b)[0]) - (ref(n)[0] - ref(a)[0]))
                             + abs((ref(m)[1] - ref(b)[1]) - (ref(n)[1] - ref(a)[1])) for ref in REFS)
                    if dd <= 24:
                        size = abs(n["rect"]["w"] - m["rect"]["w"]) + abs(n["rect"]["h"] - m["rect"]["h"])
                        cands.append((dd + size / 4, n["id"], m["id"]))
        for _, a, b in sorted(cands):
            self.pair(a, b, "neighbour")

    def by_position(self):
        d, i = self.d, self.i
        for n in self.free(d, {"text"}, self.d2i):
            cont = next((a for a in d.ancestors(n["id"]) if a in self.d2i), None)
            if cont is None:
                continue
            ci = self.d2i[cont]
            dc, ic = d.by_id[cont]["rect"], i.by_id[ci]["rect"]
            ox, oy = n["rect"]["x"] - dc["x"], n["rect"]["y"] - dc["y"]
            best, dist = None, 1e9
            for m in self.free(i, {"text"}, self.i2d):
                if ci not in set(i.ancestors(m["id"])):
                    continue
                dd = abs(m["rect"]["x"] - ic["x"] - ox) + abs(m["rect"]["y"] - ic["y"] - oy)
                if dd < dist:
                    best, dist = m, dd
            if best is not None and dist <= 24:
                self.pair(n["id"], best["id"], "position")


# ---------- diffing ----------

class Differ:
    def __init__(self, d, i, m, px_tol, color_tol):
        self.d, self.i, self.m = d, i, m
        self.px_tol, self.color_tol = px_tol, color_tol
        self.findings, self.ok, self.moved, self.reordered = [], defaultdict(int), set(), set()
        if "figma" in (d.source, i.source):
            self.same_viewport = abs(d.scope["w"] - i.scope["w"]) <= px_tol
        else:
            self.same_viewport = d.meta["viewport"]["w"] == i.meta["viewport"]["w"]

    def add(self, sev, group, dn, inn, prop, dv, iv, note=""):
        self.findings.append({
            "severity": sev, "group": group, "property": prop,
            "element": label(self.d, dn) if dn else label(self.i, inn),
            "design": dv, "impl": iv, "note": note,
            "design_rect": dn["rect"] if dn else None, "impl_rect": inn["rect"] if inn else None,
        })

    def length(self, group, dn, inn, prop, dv, iv, hint, sev_of=None, tol=None):
        a, b = (dv if isinstance(dv, float) else px(dv)), (iv if isinstance(iv, float) else px(iv))
        tol = self.px_tol if tol is None else tol
        if a is None or b is None:
            if str(dv) != str(iv):
                self.add("low", group, dn, inn, prop, str(dv), str(iv))
            else:
                self.ok[group] += 1
            return
        delta = b - a
        if abs(delta) <= tol:
            self.ok[group] += 1
            return
        sev = sev_of(abs(delta)) if sev_of else ("medium" if abs(delta) >= 4 else "low")
        self.add(sev, group, dn, inn, prop, show(self.d, "length", a, f"{a:g}px", hint),
                 show(self.i, "length", b, f"{b:g}px", hint), f"Δ {delta:+g}px")

    def colour(self, dn, inn, prop, dv, iv, hint, sev="medium"):
        a, b = color(dv), color(iv)
        if a is None or b is None:
            if (dv or "") != (iv or ""):
                self.add(sev, "color", dn, inn, prop, dv, iv)
            return
        if a[3] == 0 and b[3] == 0:
            return
        if max(abs(a[k] - b[k]) for k in range(3)) <= self.color_tol and abs(a[3] - b[3]) <= 0.02:
            self.ok["color"] += 1
            return
        self.add(sev, "color", dn, inn, prop, show(self.d, "color", a, color_str(a), hint),
                 show(self.i, "color", b, color_str(b), hint))

    def exact(self, group, dn, inn, prop, dv, iv, sev="medium", fmt=str):
        if fmt(dv) == fmt(iv):
            self.ok[group] += 1
        else:
            self.add(sev, group, dn, inn, prop, fmt(dv), fmt(iv))

    def typography(self, dn, inn):
        sd, si = dn["styles"], inn["styles"]
        self.exact("typography", dn, inn, "font-family", sd["font-family"], si["font-family"], fmt=family)
        self.length("typography", dn, inn, "font-size", sd["font-size"], si["font-size"], "font-size",
                    sev_of=lambda dl: "high" if dl >= 2 else "medium", tol=0.25)
        weight = lambda st: str(family_parts(st["font-family"])[1] or st["font-weight"])
        self.exact("typography", dn, inn, "font-weight", weight(sd), weight(si))
        self.exact("typography", dn, inn, "font-style", sd["font-style"], si["font-style"], sev="low")
        self.length("typography", dn, inn, "line-height", line_height(dn), line_height(inn), "line-height",
                    sev_of=lambda dl: "medium" if dl >= 2 else "low", tol=0.5)
        ls = lambda v: "0px" if v == "normal" else v
        self.length("typography", dn, inn, "letter-spacing", ls(sd["letter-spacing"]), ls(si["letter-spacing"]), None,
                    sev_of=lambda dl: "low", tol=0.1)
        self.exact("typography", dn, inn, "text-transform", sd["text-transform"], si["text-transform"])
        self.exact("typography", dn, inn, "text-decoration", sd["text-decoration-line"], si["text-decoration-line"], sev="low")
        self.colour(dn, inn, "text color", sd["color"], si["color"], "text")
        clamp = lambda s: "ellipsis" if s.get("text-overflow") == "ellipsis" else (
            f"clamp {s.get('-webkit-line-clamp')}" if s.get("-webkit-line-clamp") not in (None, "none", "") else "none")
        self.exact("typography", dn, inn, "truncation", clamp(sd), clamp(si), sev="low")

    def box(self, dn, inn):
        sd, si = dn["styles"], inn["styles"]
        self.colour(dn, inn, "background", sd["background-color"], si["background-color"], "surface")
        grad = lambda v: "gradient" if "gradient" in (v or "") else ("image" if "url(" in (v or "") else "none")
        self.exact("box", dn, inn, "background-image", sd["background-image"], si["background-image"], fmt=grad)
        width = lambda s, side: (px(s[f"border-{side}-width"]) or 0) if s[f"border-{side}-style"] not in ("none", "hidden") else 0
        wd, wi = [width(sd, s) for s in SIDES], [width(si, s) for s in SIDES]
        fmt = lambda w: " ".join(f"{x:g}" for x in w) + "px"
        if wd == wi:
            self.ok["box"] += 1
            for side in SIDES:
                if width(sd, side):
                    self.colour(dn, inn, f"border-{side} color", sd[f"border-{side}-color"], si[f"border-{side}-color"], "border")
        else:
            self.add("medium" if any(wd) != any(wi) else "low", "box", dn, inn, "border width (t r b l)", fmt(wd), fmt(wi))
        cap = min(dn["rect"]["h"], inn["rect"]["h"], dn["rect"]["w"], inn["rect"]["w"]) / 2
        rd = [min(px(sd[f"border-{c}-radius"]) or 0, cap) for c in CORNERS]
        ri = [min(px(si[f"border-{c}-radius"]) or 0, cap) for c in CORNERS]
        if all(abs(a - b) <= self.px_tol for a, b in zip(rd, ri)):
            self.ok["box"] += 1
        else:
            big = max(abs(a - b) for a, b in zip(rd, ri)) >= 4
            names = self.d.token("length", rd[0], "radius"), self.i.token("length", ri[0], "radius")
            self.add("medium" if big else "low", "box", dn, inn, "border-radius (tl tr br bl)",
                     fmt(rd) + (f" ({names[0][0]})" if names[0] else ""), fmt(ri) + (f" ({names[1][0]})" if names[1] else ""))
        shadow = lambda v: re.sub(r"\s+", " ", v or "none").strip()
        self.exact("box", dn, inn, "box-shadow", sd["box-shadow"], si["box-shadow"], sev="low", fmt=shadow)
        self.exact("box", dn, inn, "opacity", sd["opacity"], si["opacity"], sev="low", fmt=lambda v: f"{float(v):.2f}")

    def follows(self, dn, inn):
        """True when the element fills the same share of a container whose width differs."""
        m = self.m
        cont = next((p for p in self.d.ancestors(dn["id"]) if p in m.d2i and m.d2i[p] != inn["id"]), None)
        if cont is None:
            dc, ic = self.d.scope, self.i.scope
        else:
            dc, ic = self.d.by_id[cont]["rect"], self.i.by_id[m.d2i[cont]]["rect"]
        if abs(dc["w"] - ic["w"]) <= self.px_tol or not dc["w"] or not ic["w"]:
            return False
        return abs(dn["rect"]["w"] / dc["w"] - inn["rect"]["w"] / ic["w"]) <= 0.02

    def size(self, dn, inn, scope=False):
        sev = lambda dl: "high" if dl >= 8 else "medium" if dl >= 4 else "low"
        fluid = dn["rect"]["w"] >= 0.6 * self.d.scope["w"]
        if not scope and self.follows(dn, inn):
            self.ok["size"] += 1
        elif self.same_viewport or not fluid:
            self.length("size", dn, inn, "width", float(dn["rect"]["w"]), float(inn["rect"]["w"]), "size", sev_of=sev)
        if not scope:
            self.length("size", dn, inn, "height", float(dn["rect"]["h"]), float(inn["rect"]["h"]), "size", sev_of=sev)

    def insets(self, node, kids, texts):
        """Where the content starts inside the element on each side; top and bottom follow the text
        when there is any, since an icon taller than the text should not count as padding."""
        if not kids:
            return {}
        r, v = node["rect"], texts or kids
        return {"top": min(k["rect"]["y"] for k in v) - r["y"], "left": min(k["rect"]["x"] for k in kids) - r["x"],
                "bottom": r["y"] + r["h"] - max(k["rect"]["y"] + k["rect"]["h"] for k in v),
                "right": r["x"] + r["w"] - max(k["rect"]["x"] + k["rect"]["w"] for k in kids)}

    def kids(self, b, members):
        """Matched design nodes laid out directly inside the design nodes that share implementation element b."""
        d, m = self.d, self.m
        ids = {x["id"] for x in members}
        return [a for a in m.d2i if m.d2i[a] != b and m.how[a] != "placeholder"
                and next((p for p in d.ancestors(a) if p in m.d2i), None) in ids]

    def padding(self, dn, inn, members):
        """Padding as declared, compared only where the content does not already sit at the same inset
        (a fixed-height button with centred text and a padded one look the same)."""
        d, i, m = self.d, self.i, self.m
        if i.source == "figma" and inn["styles"]["display"] != "flex":
            return
        if d.source == "figma":
            members = [x for x in members if x["styles"]["display"] == "flex"]
            if not members:
                return
        kids = self.kids(inn["id"], members)
        texts = [a for a in kids if "text" in d.by_id[a]["kinds"]]
        ins_d = self.insets(dn, [d.by_id[a] for a in kids], [d.by_id[a] for a in texts])
        ins_i = self.insets(inn, [i.by_id[m.d2i[a]] for a in kids], [i.by_id[m.d2i[a]] for a in texts])
        for side in SIDES:
            if side in ins_d and abs(ins_d[side] - ins_i[side]) <= self.px_tol:
                self.ok["spacing"] += 1
                continue
            dv = max((px(x["styles"][f"padding-{side}"]) or 0 for x in members), default=0)
            self.length("spacing", dn, inn, f"padding-{side}", f"{dv:g}px", inn["styles"][f"padding-{side}"], "spacing")

    def gap(self, dn, inn, kids=()):
        sd, si = dn["styles"], inn["styles"]
        if not (re.search(r"flex|grid", sd["display"]) and re.search(r"flex|grid", si["display"])):
            return
        if len(self.d.children[dn["id"]]) < 2 or len(self.i.children[inn["id"]]) < 2:
            return
        if any(re.search(r"space-(between|around|evenly)", st["justify-content"]) for st in (sd, si)):
            return
        g = lambda v: "0px" if v == "normal" else v
        axes = lambda st: {"row-gap", "column-gap"} if "grid" in st["display"] or st["flex-wrap"].startswith("wrap") else (
            {"row-gap"} if "column" in st["flex-direction"] else {"column-gap"})
        props = tuple(sorted(axes(sd) & axes(si)))
        if not props:
            return
        if len(props) == 2 and g(sd["row-gap"]) == g(sd["column-gap"]) and g(si["row-gap"]) == g(si["column-gap"]):
            props = ("column-gap",)
        if len(kids) >= 2 and len(props) == 1:
            pos, size = ("x", "w") if props[0] == "column-gap" else ("y", "h")
            order = sorted(kids, key=lambda a: self.d.by_id[a]["rect"][pos])
            gaps = lambda cap, ids: [cap.by_id[q]["rect"][pos] - cap.by_id[p]["rect"][pos] - cap.by_id[p]["rect"][size]
                                     for p, q in zip(ids, ids[1:])]
            gd, gi = gaps(self.d, order), gaps(self.i, [self.m.d2i[a] for a in order])
            if all(abs(x - y) <= self.px_tol for x, y in zip(gd, gi)):
                self.ok["spacing"] += 1
                return
        for p in props:
            self.length("spacing", dn, inn, "gap" if len(props) == 1 and "grid" in sd["display"] else p,
                        g(sd[p]), g(si[p]), "spacing")

    def states(self, dn, inn):
        always = ("disabled", "checked")
        for k in ("disabled", "checked", "aria-expanded", "aria-selected", "aria-checked", "aria-current",
                  "aria-invalid", "required", "readonly"):
            a, b = dn["states"].get(k), inn["states"].get(k)
            if k not in always and (a is None or b is None):
                continue
            if str(a) not in ("None", "False", "false") or str(b) not in ("None", "False", "false"):
                if str(a) != str(b):
                    self.add("high", "state", dn, inn, k, str(a), str(b))
        pa, pb = dn["states"].get("placeholder"), inn["states"].get("placeholder")
        if pa and pa != pb:
            self.add("high", "content", dn, inn, "placeholder", pa, pb or "none")
        if self.m.how.get(dn["id"]) == "neighbour" and "figma" not in (self.d.source, self.i.source):
            if dn["role"] != inn["role"]:
                self.add("medium", "content", dn, inn, "control type", dn["role"] or dn["tag"], inn["role"] or inn["tag"])
            if norm_text(dn["name"]) != norm_text(inn["name"]) and (dn["name"] or inn["name"]):
                self.add("medium", "content", dn, inn, "accessible name", dn["name"] or "none", inn["name"] or "none")
        if "figma" not in (self.d.source, self.i.source):
            self.exact("interaction", dn, inn, "cursor", dn["styles"]["cursor"], inn["styles"]["cursor"], sev="low")

    def pseudos(self, dn, inn):
        for which in ("before", "after"):
            a, b = dn.get(which), inn.get(which)
            if not a and not b:
                continue
            ca, cb = (a or {}).get("content", "none"), (b or {}).get("content", "none")
            if ca != cb:
                self.add("medium", "content", dn, inn, f"::{which} content", ca, cb)
            elif a and b:
                self.colour(dn, inn, f"::{which} color", a.get("color"), b.get("color"), "text")

    def icon(self, dn, inn):
        sev = lambda dl: "medium" if dl >= 2 else "low"
        self.length("icon", dn, inn, "icon width", float(dn["rect"]["w"]), float(inn["rect"]["w"]), "icon-size", sev_of=sev)
        self.length("icon", dn, inn, "icon height", float(dn["rect"]["h"]), float(inn["rect"]["h"]), "icon-size", sev_of=sev)
        paint = lambda s: s["stroke"] if s.get("stroke") not in (None, "none", "") else (
            s["fill"] if s.get("fill") not in (None, "none", "") else s["color"])
        self.colour(dn, inn, "icon color", paint(dn["styles"]), paint(inn["styles"]), "icon")

    def geometry(self):
        """Spacing as rendered: where each element sits in its matched container, and the gap to the
        previous matched sibling. Catches padding, margin, gap and alignment however they were built."""
        d, i, m = self.d, self.i, self.m
        kids = defaultdict(list)
        for a in m.d2i:
            cont = next((p for p in d.ancestors(a) if p in m.d2i), None)
            if (cont is not None and m.d2i[cont] == m.d2i[a]) or m.how[a] == "placeholder":
                continue
            kids[cont].append(a)
        inside = lambda r, q: (r["x"] >= q["x"] - 1 and r["y"] >= q["y"] - 1 and r["x"] + r["w"] <= q["x"] + q["w"] + 1
                               and r["y"] + r["h"] <= q["y"] + q["h"] + 1)
        for cont, members in kids.items():
            if cont in self.reordered:
                continue
            members = sorted(members, key=lambda k: reading(d.by_id[k]))
            dc = d.by_id[cont]["rect"] if cont is not None else d.scope
            ic = i.by_id[m.d2i[cont]]["rect"] if cont is not None else i.scope
            cname = label(d, d.by_id[cont]) if cont is not None else "scope"
            spread = cont is not None and any(
                re.search(r"space-(between|around|evenly)", st.get("justify-content", ""))
                for st in (d.by_id[cont]["styles"], i.by_id[m.d2i[cont]]["styles"]))
            prev = None
            for a in members:
                dn, inn = d.by_id[a], i.by_id[m.d2i[a]]
                rd, ri = dn["rect"], inn["rect"]
                note = "" if inside(ri, ic) or not inside(rd, dc) else "outside its container in the implementation"
                stacked = None
                if prev is not None:
                    pd, pi = d.by_id[prev]["rect"], i.by_id[m.d2i[prev]]["rect"]
                    if inside(ri, pi) or inside(pi, ri):
                        prev = a
                        continue
                    if rd["y"] >= pd["y"] + pd["h"] - 1:
                        stacked = "vertical"
                        if not self.between(cont, pd, rd, pi, ri, "y"):
                            self.offset(dn, inn, f"gap below {label(d, d.by_id[prev])}",
                                        rd["y"] - (pd["y"] + pd["h"]), ri["y"] - (pi["y"] + pi["h"]), cont, "row-gap")
                    elif rd["x"] >= pd["x"] + pd["w"] - 1:
                        stacked = "horizontal"
                        if not spread and not self.between(cont, pd, rd, pi, ri, "x"):
                            self.offset(dn, inn, f"gap after {label(d, d.by_id[prev])}",
                                        rd["x"] - (pd["x"] + pd["w"]), ri["x"] - (pi["x"] + pi["w"]), cont, "column-gap")
                if stacked != "horizontal" and not (spread and prev is not None) and not self.aligned(rd, ri, dc, ic, "x", "w"):
                    self.offset(dn, inn, f"left offset in {cname}", rd["x"] - dc["x"], ri["x"] - ic["x"], cont, "padding-left", note)
                if stacked != "vertical" and not self.aligned(rd, ri, dc, ic, "y", "h"):
                    self.offset(dn, inn, f"top offset in {cname}", rd["y"] - dc["y"], ri["y"] - ic["y"], cont, "padding-top", note)
                prev = a

    def between(self, cont, pd, rd, pi, ri, axis):
        """True when an unmatched element sits between two matched neighbours on either side:
        the missing or extra element, reported on its own, explains the gap."""
        size = "h" if axis == "y" else "w"
        for cap, mapped, root, a, b in ((self.d, self.m.d2i, cont, pd, rd),
                                        (self.i, self.m.i2d, self.m.d2i.get(cont), pi, ri)):
            for n in cap.nodes:
                if n["id"] in mapped or not (set(n["kinds"]) & {"text", "control", "icon", "image", "box"}):
                    continue
                if root is not None and root not in set(cap.ancestors(n["id"])):
                    continue
                r = n["rect"]
                if r[axis] >= a[axis] + a[size] - 1 and r[axis] + r[size] <= b[axis] + 1:
                    return True
        return False

    def aligned(self, rd, ri, dc, ic, pos, size):
        """True when the element keeps the same end or centre alignment in containers of different size."""
        if abs((rd[pos] - dc[pos]) - (ri[pos] - ic[pos])) <= self.px_tol:
            return False
        end_d = dc[pos] + dc[size] - (rd[pos] + rd[size])
        end_i = ic[pos] + ic[size] - (ri[pos] + ri[size])
        mid_d = rd[pos] + rd[size] / 2 - (dc[pos] + dc[size] / 2)
        mid_i = ri[pos] + ri[size] / 2 - (ic[pos] + ic[size] / 2)
        if abs(dc[size] - ic[size]) > self.px_tol and (abs(end_d - end_i) <= self.px_tol or abs(mid_d - mid_i) <= self.px_tol):
            self.ok["spacing"] += 1
            return True
        return False

    def offset(self, dn, inn, prop, od, oi, cont, explains, note=""):
        delta = oi - od
        if abs(delta) <= self.px_tol:
            self.ok["spacing"] += 1
            return
        if cont is not None:
            cs_d, cs_i = self.d.by_id[cont]["styles"], self.i.by_id[self.m.d2i[cont]]["styles"]
            g = lambda v: px("0px" if v == "normal" else v) or 0
            if g(cs_i[explains]) != g(cs_d[explains]) and abs((g(cs_i[explains]) - g(cs_d[explains])) - delta) <= self.px_tol:
                return
        self.add("medium" if abs(delta) >= 4 else "low", "spacing", dn, inn, prop,
                 show(self.d, "length", float(od), f"{od:g}px", "spacing"),
                 show(self.i, "length", float(oi), f"{oi:g}px", "spacing"), f"Δ {delta:+g}px" + (f"; {note}" if note else ""))

    def order(self):
        d, i, m = self.d, self.i, self.m
        kids = defaultdict(list)
        for a in m.d2i:
            if m.how[a] not in ("text", "fuzzy", "role") and not (m.how[a] == "neighbour" and "icon" in d.by_id[a]["kinds"]):
                continue
            cont = next((p for p in d.ancestors(a) if p in m.d2i), None)
            if cont is not None and m.d2i[cont] == m.d2i[a]:
                continue
            kids[cont].append(a)
        ink = lambda n: {"rect": n["ink"]} if n.get("ink") else n
        for cont, members in kids.items():
            dr = row_ranks([d.by_id[a]["rect"] for a in members])
            members = [members[k] for k in sorted(range(len(members)), key=lambda k: dr[k])]
            seq = row_ranks([ink(i.by_id[m.d2i[a]])["rect"] for a in members])
            n = len(seq)
            best, prev = [1] * n, [-1] * n
            for k in range(n):
                for j in range(k):
                    if seq[j] <= seq[k] and best[j] + 1 > best[k]:
                        best[k], prev[k] = best[j] + 1, j
            keep, k = set(), (max(range(n), key=lambda x: best[x]) if n else -1)
            while k != -1:
                keep.add(k)
                k = prev[k]
            for idx, a in enumerate(members):
                if idx not in keep:
                    self.moved.add(a)
                    self.reordered.add(cont)
                    self.add("high", "order", d.by_id[a], i.by_id[m.d2i[a]], "order in container",
                             f"#{idx + 1}", "moved", "sits in a different order than the design")

    def unmatched(self):
        d, i, m = self.d, self.i, self.m
        significant = lambda n: n["text"] or n["name"] or (set(n["kinds"]) & {"icon", "control", "image"}) or (
            "box" in n["kinds"] and n["rect"]["w"] * n["rect"]["h"] >= 64)
        ignored = lambda n: any(re.search(rx, n["text"] or n["name"] or "") for rx in m.ignore)
        same = lambda r, q: all(abs(r[k] - q[k]) <= 2 for k in ("x", "y", "w", "h"))
        for cap, mapped, side in ((d, m.d2i, "missing"), (i, m.i2d, "extra")):
            reported = set()
            for n in cap.nodes:
                if n["id"] in mapped or not significant(n) or ignored(n):
                    continue
                if any(a in reported for a in cap.ancestors(n["id"])):
                    continue
                if "box" in n["kinds"] and not n["text"] and any(c in mapped for c in cap.children[n["id"]]):
                    continue
                kin = [c for c in cap.children[n["id"]] if c in mapped] + (
                    [n["parent"]] if n["parent"] in mapped and cap.by_id[n["parent"]]["parent"] != -1 else [])
                if not n["text"] and any(same(cap.by_id[k]["rect"], n["rect"]) for k in kin):
                    continue
                area = n["rect"]["w"] * n["rect"]["h"] or 1
                if not n["text"] and any(c in mapped and cap.by_id[c]["rect"]["w"] * cap.by_id[c]["rect"]["h"] >= 0.5 * area
                                         for c in cap.children[n["id"]]):
                    continue
                reported.add(n["id"])
                if side == "missing":
                    sev = "high" if (n["text"] or n["name"] or set(n["kinds"]) & {"control", "icon"}) else "medium"
                    self.add(sev, "missing", n, None, "element", label(d, n), "not found", "in design, not in implementation")
                else:
                    sev = "high" if "control" in n["kinds"] else "medium"
                    self.add(sev, "extra", None, n, "element", "not in design", label(i, n), "in implementation, not in design")

    def members(self):
        """Design nodes that share one implementation element, and which of them carries the box and the gap
        checks: the deepest painted one for the box, the one with the most children for the gap."""
        d, m = self.d, self.m
        groups = defaultdict(list)
        for a, b in m.d2i.items():
            if m.how[a] != "placeholder":
                groups[b].append(a)
        depth = lambda a: sum(1 for _ in d.ancestors(a))
        box_rep, gap_rep = {}, {}
        for b, ms in groups.items():
            painted = [a for a in ms if "box" in d.by_id[a]["kinds"]] or [a for a in ms if d.by_id[a]["kinds"] != ["text"]] or ms
            box_rep[b] = max(painted, key=depth)
            gap_rep[b] = max(ms, key=lambda a: (len(d.children[a]), depth(a)))
        return groups, box_rep, gap_rep

    def run(self):
        d, i, m = self.d, self.i, self.m
        groups, box_rep, gap_rep = self.members()
        for a, b in m.d2i.items():
            dn, inn = d.by_id[a], i.by_id[b]
            kd, ki = set(dn["kinds"]), set(inn["kinds"])
            if m.how[a] == "fuzzy":
                self.add("high", "content", dn, inn, "text", dn["text"], inn["text"], "copy differs")
            if m.how[a] == "placeholder":
                ph = {**inn, "styles": {**inn["styles"], **(inn.get("placeholderStyle") or {})},
                      "text": inn["states"]["placeholder"], "lineBox": None}
                self.typography(dn, ph)
                continue
            if "text" in kd and "text" in ki:
                self.typography(dn, inn)
            if kd & {"icon", "image"} and ki & {"icon", "image"}:
                self.icon(dn, inn)
                continue
            if box_rep.get(b) != a:
                continue
            if "box" in kd | ki or m.how[a] == "scope":
                self.box(dn, inn)
                self.size(dn, inn, scope=m.how[a] == "scope")
            if kd & CONTAINER_KINDS and ki & CONTAINER_KINDS:
                self.padding(dn, inn, [d.by_id[x] for x in groups[b]])
                self.gap(d.by_id[gap_rep[b]], inn, self.kids(b, [d.by_id[x] for x in groups[b]]))
            if "control" in kd and "control" in ki:
                self.states(dn, inn)
            self.pseudos(dn, inn)
        self.order()
        self.geometry()
        self.unmatched()
        self.group()

    def group(self):
        """One row per distinct difference: the same property with the same values on several elements."""
        merged = {}
        for f in self.findings:
            key = (f["severity"], f["group"], re.sub(r" (in|below|after) .*", "", f["property"]), f["design"], f["impl"])
            if f["group"] in ("missing", "extra", "content", "order"):
                key += (f["element"], f["property"], str(f["design_rect"] or f["impl_rect"]))
            if key in merged:
                g = merged[key]
                g["count"] += 1
                g["elements"].append(f["element"])
                g["design_rects"].append(f["design_rect"])
                g["impl_rects"].append(f["impl_rect"])
            else:
                merged[key] = {**f, "count": 1, "elements": [f["element"]],
                               "design_rects": [f["design_rect"]], "impl_rects": [f["impl_rect"]]}
        out = list(merged.values())
        out.sort(key=lambda f: (SEV_ORDER[f["severity"]], *(reading({"rect": f["design_rects"][0]}) if f["design_rects"][0] else (1e9, 0))))
        for k, f in enumerate(out, 1):
            f["id"] = f"D{k}"
            if f["count"] > 1:
                f["property"] = re.sub(r" (in|below|after) .*", "", f["property"])
        self.findings = out


# ---------- output ----------

def esc(v):
    return str(v).replace("|", "\\|").replace("\n", " ")


def write_report(out, d, i, m, diff, args, pixel):
    counts = defaultdict(int)
    for f in diff.findings:
        counts[f["severity"]] += 1
    hows = defaultdict(int)
    for h in m.how.values():
        hows[h] += 1
    sig = lambda cap: sum(1 for n in cap.nodes if n["kinds"] != ["layout"])
    side = lambda c, name: (f"- {name}: `{c.meta['url']}` (`{os.path.basename(c.path)}`), viewport "
                            f"{c.meta['viewport']['w']}x{c.meta['viewport']['h']}, scope {c.meta['scope']['tag']} "
                            f"\"{c.meta['scope'].get('heading', '')}\" {c.meta['scope']['rect']['w']:g}x{c.meta['scope']['rect']['h']:g}"
                            + (f" (cropped to {c.meta['scope']['frame']})" if c.meta['scope'].get('frame') else "") + ", "
                            f"captured {c.meta['capturedAt']}")
    lines = [
        f"# Design diff: {d.meta['scope'].get('heading') or d.meta['scope']['tag']}", "",
        f"- Mode: {args.mode}",
        side(d, "Design" if args.mode == "design" else "Baseline"),
        side(i, "Implementation" if args.mode == "design" else "Current"),
        f"- Tolerances: ±{args.px_tol:g}px, colour ±{args.color_tol} per channel",
        f"- Matched {sum(1 for a in m.d2i if d.by_id[a]['kinds'] != ['layout'])} of {sig(d)} "
        f"{'design' if args.mode == 'design' else 'baseline'} elements ("
        + ", ".join(f"{k} {v}" for k, v in sorted(hows.items())) + f"); {'implementation' if args.mode == 'design' else 'current'} has {sig(i)}", "",
        f"**{counts['high']} high, {counts['medium']} medium, {counts['low']} low** "
        f"({sum(f['count'] for f in diff.findings)} differences before merging). Checks that passed: "
        + ", ".join(f"{k} {v}" for k, v in sorted(diff.ok.items())), "",
    ]
    if not diff.same_viewport:
        what = (f"Scope widths differ ({d.scope['w']:g}px vs {i.scope['w']:g}px)" if "figma" in (d.source, i.source)
                else "Viewport widths differ")
        lines += [f"> {what}: widths of fluid elements (60%+ of the scope, or the same share of a wider or "
                  "narrower container) were not compared.", ""]
    if pixel:
        lines += [f"Pixel diff: {pixel['ratio'] * 100:.2f}% of pixels differ (threshold {pixel['threshold']}), heatmap `pixel-diff.png`.", ""]
    a, b = ("Design", "Implementation") if args.mode == "design" else ("Baseline", "Current")
    lines += [f"| # | Sev | Group | Element | Property | {a} | {b} | Note | At ({a.lower()}) |",
              "|---|---|---|---|---|---|---|---|---|"]
    for f in diff.findings:
        el = f["element"] if f["count"] == 1 else f"{f['count']}x: " + "; ".join(f["elements"][:3]) + ("; …" if f["count"] > 3 else "")
        at = where(f["design_rects"][0]) or ("impl " + where(f["impl_rects"][0]))
        lines.append("| " + " | ".join(esc(x) for x in (f["id"], f["severity"], f["group"], el, f["property"],
                                                          f["design"], f["impl"], f["note"], at)) + " |")
    lines += ["", "Matched by: text = same text; role = same control and name; fuzzy = similar text (copy differs); "
              "contains = holds the same matched elements; alias = design wrapper rendered as one element; "
              "painted = the styled element at the same spot as the matched wrapper; "
              "placeholder = design text shown as an input's placeholder; "
              "neighbour = same offset from a matched element; position = same spot in a matched container "
              "(text differs, usually mock data)."]
    with open(os.path.join(out, "report.md"), "w") as fh:
        fh.write("\n".join(lines) + "\n")
    with open(os.path.join(out, "findings.json"), "w") as fh:
        json.dump({"findings": diff.findings, "ok": diff.ok, "matched": len(m.d2i), "how": hows}, fh, indent=1)


def load_png(path):
    """The image on white: a Figma export keeps transparent areas, which would turn black."""
    from PIL import Image
    im = Image.open(path).convert("RGBA")
    flat = Image.new("RGB", im.size, (255, 255, 255))
    flat.paste(im, mask=im.getchannel("A"))
    return flat


def boards(out, d, i, diff, dpng, ipng, titles=("DESIGN", "IMPLEMENTATION")):
    from PIL import Image, ImageDraw, ImageFont
    dim, iim = load_png(dpng), load_png(ipng)
    ds, is_ = dim.width / d.scope["w"], iim.width / i.scope["w"]
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", max(12, int(12 * ds)))
    except OSError:
        font = ImageFont.load_default()
    colours = {"high": (225, 29, 42), "medium": (230, 120, 0)}
    for im, scale, key in ((dim, ds, "design_rects"), (iim, is_, "impl_rects")):
        boxes = {}
        for f in diff.findings:
            if f["severity"] not in colours:
                continue
            for r in f[key]:
                if r:
                    k = (r["x"], r["y"], r["w"], r["h"])
                    sev, ids = boxes.get(k, ("medium", []))
                    boxes[k] = ("high" if "high" in (sev, f["severity"]) else "medium", ids + [f["id"]])
        dr = ImageDraw.Draw(im)
        for (x, y, w, h), (sev, ids) in boxes.items():
            box = [x * scale, y * scale, (x + w) * scale, (y + h) * scale]
            c, text = colours[sev], " ".join(dict.fromkeys(ids))
            dr.rectangle(box, outline=c, width=max(1, int(1.5 * scale)))
            tw = dr.textlength(text, font=font)
            ty = max(0, box[1] - font.size - 4)
            dr.rectangle([box[0], ty, box[0] + tw + 6, ty + font.size + 4], fill=c)
            dr.text((box[0] + 3, ty + 1), text, fill=(255, 255, 255), font=font)
    board = Image.new("RGB", (dim.width + iim.width + 40, max(dim.height, iim.height) + 40), (255, 255, 255))
    board.paste(dim, (0, 40))
    board.paste(iim, (dim.width + 40, 40))
    dr = ImageDraw.Draw(board)
    dr.text((8, 10), titles[0], fill=(0, 0, 0), font=font)
    dr.text((dim.width + 48, 10), titles[1], fill=(0, 0, 0), font=font)
    board.save(os.path.join(out, "board.png"))


def pixel_diff(out, dpng, ipng, threshold=32):
    from PIL import Image, ImageChops
    a, b = load_png(dpng), load_png(ipng)
    if a.size != b.size:
        b = b.resize(a.size)
    mask = ImageChops.difference(a, b).convert("L").point(lambda v: 255 if v > threshold else 0)
    changed = mask.histogram()[255]
    Image.composite(Image.new("RGB", a.size, (225, 29, 42)), a.point(lambda v: v // 2 + 128), mask).save(
        os.path.join(out, "pixel-diff.png"))
    return {"ratio": changed / (a.width * a.height), "threshold": threshold}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--design", required=True)
    ap.add_argument("--impl", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--design-png")
    ap.add_argument("--impl-png")
    ap.add_argument("--mode", choices=("design", "regression"), default="design")
    ap.add_argument("--px-tol", type=float, default=1.0)
    ap.add_argument("--color-tol", type=int, default=3)
    ap.add_argument("--ignore-text", action="append", default=[])
    ap.add_argument("--pixel", action="store_true")
    ap.add_argument("--pairs", action="store_true", help="also write pairs.tsv: every match and how it was made")
    frame = lambda v: tuple(float(x) for x in v.split(","))
    ap.add_argument("--design-frame", type=frame, help="X,Y,W,H in scope coordinates: compare only this region")
    ap.add_argument("--impl-frame", type=frame, help="X,Y,W,H in scope coordinates: compare only this region")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    d, i = Capture(args.design, args.design_frame), Capture(args.impl, args.impl_frame)
    m = Matcher(d, i, args.ignore_text)
    m.run()
    diff = Differ(d, i, m, args.px_tol, args.color_tol)
    diff.run()
    pixel = None
    if args.design_png and args.impl_png:
        boards(args.out, d, i, diff, args.design_png, args.impl_png,
               ("DESIGN", "IMPLEMENTATION") if args.mode == "design" else ("BASELINE", "CURRENT"))
        if args.pixel:
            pixel = pixel_diff(args.out, args.design_png, args.impl_png)
    write_report(args.out, d, i, m, diff, args, pixel)
    if args.pairs:
        with open(os.path.join(args.out, "pairs.tsv"), "w") as fh:
            fh.write("design_id\timpl_id\thow\tdesign\tdesign_rect\timpl\timpl_rect\n")
            for a, b in sorted(m.d2i.items()):
                dn, inn = d.by_id[a], i.by_id[b]
                fh.write(f"{a}\t{b}\t{m.how[a]}\t{label(d, dn)}\t{where(dn['rect'])}\t{label(i, inn)}\t{where(inn['rect'])}\n")
    counts = defaultdict(int)
    for f in diff.findings:
        counts[f["severity"]] += 1
    print(f"matched {len(m.d2i)}; {counts['high']} high, {counts['medium']} medium, {counts['low']} low -> {os.path.join(args.out, 'report.md')}")


if __name__ == "__main__":
    main()
