#!/usr/bin/env python3
"""Write a compact capture to disk: one figma-extract.js returned through use_figma, or one
extract.js returned with run({post: false}) on a page whose CSP blocks the local receiver.

The capture is read back from this session's transcript, so it never has to be pasted.
Usage: python3 -I save-capture.py --id <capture id> --out <run-dir>/<label>.json [--png figma.png]
--png crops a Figma screenshot (get_screenshot of the same node) to the capture's scope rect, in place.
"""
import argparse
import glob
import json
import os


def objects(obj):
    """Every JSON object in a transcript row, including ones printed inside tool-result text."""
    if isinstance(obj, dict):
        yield obj
        for v in obj.values():
            yield from objects(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from objects(v)
    elif isinstance(obj, str) and ('"captureId"' in obj or '"DDPART"' in obj):
        dec = json.JSONDecoder()
        for start in (i for i, ch in enumerate(obj) if ch == "{"):
            try:
                val, _ = dec.raw_decode(obj, start)
            except ValueError:
                continue
            yield from objects(val)
            break


def find(cid):
    files = sorted(glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")), key=os.path.getmtime, reverse=True)
    for path in files[:20]:
        with open(path, encoding="utf-8", errors="replace") as fh:
            rows = [json.loads(ln) for ln in fh if cid in ln]
        parts, whole = {}, None
        for row in rows:
            for o in objects(row):
                if o.get("DDPART") == cid:
                    parts[o["i"]] = o
                elif o.get("captureId") == cid and "nodes" in o and "styleTable" in o:
                    whole = o
        if parts:
            total = next(iter(parts.values()))["n"]
            missing = [i for i in range(total) if i not in parts]
            if missing:
                raise SystemExit(f"capture {cid}: parts {missing} of {total} not returned yet; return part(i) for them")
            cap = {k: v for k, v in parts[0].items() if k not in ("DDPART", "i", "n", "nodes")}
            cap["nodes"] = [n for i in range(total) for n in parts[i]["nodes"]]
            return cap
        if whole:
            return whole
    raise SystemExit(f"capture {cid} not found in recent transcripts; rerun the extractor")


def expand(cap):
    table = cap.pop("styleTable")
    cap.pop("compact", None)
    depth = {}
    for n in cap["nodes"]:
        n["styles"] = dict(table[n["styles"]])
        n["depth"] = depth[n["id"]] = depth.get(n["parent"], -1) + 1
        for k in ("name", "text", "fullText", "testid", "role"):
            n.setdefault(k, "")
        n.setdefault("cls", n["text"] if cap["meta"].get("source") == "figma" else "")
        n.setdefault("ink", None)
        n.setdefault("lineBox", None)
        n.setdefault("states", {})
    return cap


def crop(png, meta):
    from PIL import Image
    im = Image.open(png)
    scope, pr = meta["scope"]["rect"], meta.get("pngRect") or meta["scope"]["rect"]
    if abs(im.width / im.height - scope["w"] / scope["h"]) < 0.01:
        return f"{png}: already the scope rect ({im.width}x{im.height})"
    scale = im.width / pr["w"]
    box = (round(-pr["x"] * scale), round(-pr["y"] * scale),
           round((scope["w"] - pr["x"]) * scale), round((scope["h"] - pr["y"]) * scale))
    im.crop(box).save(png)
    return f"{png}: cropped render bounds to scope {box}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--png")
    args = ap.parse_args()
    cap = expand(find(args.id))
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w") as fh:
        json.dump(cap, fh)
    print(f"saved {args.out}: {len(cap['nodes'])} elements from {cap['meta']['url']}")
    if args.png:
        print(crop(args.png, cap["meta"]))


if __name__ == "__main__":
    main()
