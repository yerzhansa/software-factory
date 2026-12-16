#!/usr/bin/env node
/**
 * Headless Playwright capture & compare runner for `design-diff`.
 * Enables 100% autonomous UI parity checks inside `/fleet` workers (zero manual browser clicks):
 *   1. Opens a FRESH Playwright page per target (eliminates Chromium screenshot tiling bugs).
 *   2. Injects `extract.js` to capture every visible element's computed styles, CSS tokens, and bounding boxes.
 *   3. Captures a scope-cropped PNG (`meta.scope.rect`) + runs leaf-text WCAG AA contrast & horizontal overflow checks.
 *   4. In `compare` mode, runs `compare.py --pixel --pairs` via `~/.fleet/venv/bin/python` to emit
 *      boxed & numbered `board.png`, `report.md`, `findings.json`, `pairs.tsv`, and `wcag.json`.
 *
 * Usage:
 *   # Capture one HTML file or URL:
 *   node capture-playwright.ts capture --target /path/to/board.dc.html --label design-main --out /tmp/dd-run [--width 1280] [--height 860] [--scope auto]
 *
 *   # Capture & compare two targets in one command (design vs impl, or baseline vs current):
 *   node capture-playwright.ts compare --design /path/to/board.dc.html --impl http://127.0.0.1:3000 --out /tmp/dd-run \
 *     [--width 1280] [--height 860] [--design-scope auto] [--impl-scope auto] [--mode design|regression] [--pixel]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/*
 * Playwright is resolved at run time from the target repo (no dependency here),
 * so only the few API calls this script makes are typed, by hand.
 */
type Rect = { x: number; y: number; w: number; h: number };
type Clip = { x: number; y: number; width: number; height: number };
type CaptureSummary = { scope?: { rect?: Rect | null } | null; nodes?: number; truncated?: boolean };
interface PwPage {
  goto(url: string, opts: { waitUntil: "networkidle"; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  mouse: { move(x: number, y: number): Promise<void> };
  addScriptTag(opts: { content: string }): Promise<unknown>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  viewportSize(): { width: number; height: number } | null;
  screenshot(opts: { path: string; clip?: Clip }): Promise<unknown>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(opts: { viewport: { width: number; height: number }; deviceScaleFactor: number }): Promise<PwContext>;
  close(): Promise<void>;
}
interface PwModule {
  chromium: { launch(opts: { headless: boolean }): Promise<PwBrowser> };
}

/*
 * Browser globals used ONLY inside page.evaluate() callbacks, which Playwright
 * serializes and runs in Chromium. Declared here (module scope, erased at run
 * time) instead of adding the DOM lib to the whole Node project.
 */
type DomElement = {
  parentElement: DomElement | null;
  closest(selector: string): DomElement | null;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
  tagName: string;
};
type DomNode = { textContent: string | null; parentElement: DomElement | null };
type CssStyle = {
  backgroundColor: string;
  display: string;
  visibility: string;
  opacity: string;
  color: string;
  fontSize: string;
  fontWeight: string;
};
declare const window: {
  innerWidth: number;
  __designDiff: { run(opts: { label: string; scope: string; post: string; settleMs: number }): Promise<CaptureSummary> };
};
declare const document: {
  documentElement: { scrollWidth: number };
  body: DomNode;
  createTreeWalker(root: DomNode, whatToShow: number): { nextNode(): DomNode | null };
};
declare const NodeFilter: { SHOW_TEXT: number };
declare function getComputedStyle(el: DomElement): CssStyle;

type Rgba = { r: number; g: number; b: number; a: number };
type ContrastFailure = {
  text: string;
  tag: string;
  ratio: number;
  required: number;
  fontSize: number;
  fg: string;
  bg: string;
  rect: Rect;
};
type WcagAudit = { docOverflowX: number; contrastFailures: ContrastFailure[]; totalContrastFailures: number };
type CaptureResult = {
  label: string;
  jsonPath: string;
  pngPath: string;
  wcagPath: string;
  nodes: number | undefined;
  truncated: boolean | undefined;
  wcag: WcagAudit;
};

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_JS = path.join(SCRIPTS_DIR, "extract.js");
const COMPARE_PY = path.join(SCRIPTS_DIR, "compare.py");

function findPython(): string {
  const venvPy = path.join(os.homedir(), ".fleet", "venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

/** Same test as the JS original (`loaded?.chromium`). `@playwright/test` exports a function, so functions count. */
function isPlaywright(mod: unknown): mod is PwModule {
  return (typeof mod === "object" || typeof mod === "function") && mod !== null && Boolean((mod as { chromium?: unknown }).chromium);
}

function loadPlaywright(extraDirs: string[] = []): PwModule {
  const roots = [
    ...extraDirs,
    process.env.PLAYWRIGHT_DIR,
    process.cwd(),
    path.join(process.cwd(), "apps", "desktop"),
  ].filter((dir): dir is string => Boolean(dir));

  for (const dir of roots) {
    const pkgJson = path.join(dir, "package.json");
    if (!fs.existsSync(pkgJson)) continue;
    const req = createRequire(pkgJson);
    for (const mod of ["playwright", "@playwright/test"]) {
      try {
        const loaded: unknown = req(mod);
        if (isPlaywright(loaded)) return loaded;
      } catch {
        // try next
      }
    }
  }
  throw new Error(
    "Could not resolve `playwright` or `@playwright/test`. Run from a repo with Playwright installed or pass --playwright-dir <dir>.",
  );
}

function startStaticAndSaveServer(
  staticRoot: string | null,
  onSave: (name: string, body: string) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const MIME: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".mjs": "application/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".woff2": "font/woff2",
      ".json": "application/json",
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/save") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const name = url.searchParams.get("name") || "capture.json";
          onSave(name, body);
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(name);
        });
        return;
      }
      if (req.method === "GET" && staticRoot) {
        const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
        const abs = path.resolve(staticRoot, rel);
        if (abs.startsWith(path.resolve(staticRoot)) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const ext = path.extname(abs).toLowerCase();
          res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
          fs.createReadStream(abs).pipe(res);
          return;
        }
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr !== null ? addr.port : 0 });
    });
  });
}

async function runWcagAndOverflowAudit(page: PwPage): Promise<WcagAudit> {
  return page.evaluate((): WcagAudit => {
    const parseRgb = (s: unknown): Rgba | null => {
      const m = String(s || "").match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const parts = (m[1] ?? "").split(/[\s,/]+/).filter(Boolean).map(Number);
      if (parts.length < 3 || parts.some(Number.isNaN)) return null;
      // The length check above guarantees r, g and b; alpha is 1 when absent (no channel is ever defaulted to 0).
      const [r, g, b, a = 1] = parts as [number, number, number, ...number[]];
      return { r, g, b, a };
    };
    const composite = (fg: Rgba, bg: Rgba): Rgba => {
      const a = fg.a;
      return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
        a: 1,
      };
    };
    const lum = ({ r, g, b }: Rgba): number => {
      const f = (c: number): number => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const contrastRatio = (c1: Rgba, c2: Rgba): number => {
      const l1 = lum(c1);
      const l2 = lum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const effectiveBg = (el: DomElement): Rgba => {
      const stack: Rgba[] = [];
      for (let n: DomElement | null = el; n; n = n.parentElement) {
        const bg = parseRgb(getComputedStyle(n).backgroundColor);
        if (bg && bg.a > 0) stack.push(bg);
      }
      let cur: Rgba = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = stack.length - 1; i >= 0; i--) {
        const layer = stack[i];
        if (layer) cur = composite(layer, cur);
      }
      return cur;
    };

    const docOverflowX = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
    const failures: ContrastFailure[] = [];
    const seen = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: DomNode | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent || "").trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) continue;
      if (el.closest("[disabled], [aria-disabled='true']")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      const fgRaw = parseRgb(cs.color);
      if (!fgRaw) continue;
      const bg = effectiveBg(el);
      const fg = fgRaw.a < 1 ? composite(fgRaw, bg) : fgRaw;
      const ratio = contrastRatio(fg, bg);
      const fontSize = parseFloat(cs.fontSize) || 16;
      const fontWeight = parseInt(cs.fontWeight, 10) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const minRatio = isLarge ? 3.0 : 4.5;
      if (ratio < minRatio) {
        const key = `${text.slice(0, 40)}|${cs.color}|${Math.round(ratio * 100)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        failures.push({
          text: text.slice(0, 80),
          tag: el.tagName.toLowerCase(),
          ratio: Number(ratio.toFixed(2)),
          required: minRatio,
          fontSize: Number(fontSize.toFixed(1)),
          fg: cs.color,
          bg: `rgb(${bg.r}, ${bg.g}, ${bg.b})`,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        });
      }
    }
    return { docOverflowX, contrastFailures: failures.slice(0, 60), totalContrastFailures: failures.length };
  });
}

async function captureOne(
  browser: PwBrowser,
  {
    target,
    label,
    outDir,
    width = 1280,
    height = 860,
    scope = "auto",
    dpr = 2,
  }: { target: string; label: string; outDir: string; width?: number; height?: number; scope?: string; dpr?: number },
): Promise<CaptureResult> {
  fs.mkdirSync(outDir, { recursive: true });
  const isUrl = /^https?:\/\//i.test(target);
  const absFile = isUrl ? null : path.resolve(target);
  if (absFile !== null && !fs.existsSync(absFile)) {
    throw new Error(`Target file not found: ${absFile}`);
  }
  const staticRoot = absFile ? path.dirname(absFile) : null;
  let capturedJson: string | null = null;

  const { server, port } = await startStaticAndSaveServer(staticRoot, (_name, body) => {
    capturedJson = body;
  });

  // Always open a brand-new context + page per capture (fixes Chromium tiled PNG bug!)
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  try {
    const url = isUrl ? target : `http://127.0.0.1:${port}/${encodeURIComponent(path.basename(absFile ?? ""))}`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(250);
    await page.mouse.move(0, 0);

    const extractSrc = fs.readFileSync(EXTRACT_JS, "utf8");
    await page.addScriptTag({ content: extractSrc });
    const summary = await page.evaluate(
      async ({ label: l, scope: sc, postUrl }: { label: string; scope: string; postUrl: string }) => {
        return window.__designDiff.run({ label: l, scope: sc, post: postUrl, settleMs: 250 });
      },
      { label, scope, postUrl: `http://127.0.0.1:${port}` },
    );

    if (!capturedJson) {
      throw new Error(`extract.js did not post capture for ${label}`);
    }
    const jsonPath = path.join(outDir, `${label}.json`);
    fs.writeFileSync(jsonPath, capturedJson);

    const rect = summary?.scope?.rect;
    const pngPath = path.join(outDir, `${label}.png`);
    if (rect && rect.w > 0 && rect.h > 0) {
      const vp = page.viewportSize() || { width, height };
      const clipX = Math.max(0, rect.x);
      const clipY = Math.max(0, rect.y);
      const clipW = Math.min(rect.w, vp.width - clipX);
      const clipH = Math.min(rect.h, vp.height - clipY);
      if (clipW > 0 && clipH > 0) {
        await page.screenshot({ path: pngPath, clip: { x: clipX, y: clipY, width: clipW, height: clipH } });
      } else {
        await page.screenshot({ path: pngPath });
      }
    } else {
      await page.screenshot({ path: pngPath });
    }

    const wcag = await runWcagAndOverflowAudit(page);
    const wcagPath = path.join(outDir, `${label}.wcag.json`);
    fs.writeFileSync(wcagPath, `${JSON.stringify(wcag, null, 2)}\n`);

    return { label, jsonPath, pngPath, wcagPath, nodes: summary.nodes, truncated: summary.truncated, wcag };
  } finally {
    await context.close();
    server.close();
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log("Usage: capture-playwright.ts capture|compare [options]");
    process.exit(0);
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      target: { type: "string" },
      design: { type: "string" },
      impl: { type: "string" },
      label: { type: "string", default: "capture" },
      out: { type: "string" },
      width: { type: "string", default: "1280" },
      height: { type: "string", default: "860" },
      scope: { type: "string", default: "auto" },
      "design-scope": { type: "string", default: "auto" },
      "impl-scope": { type: "string", default: "auto" },
      mode: { type: "string", default: "design" },
      pixel: { type: "boolean", default: true },
      "playwright-dir": { type: "string" },
    },
  });

  if (!values.out) {
    console.error("--out <dir> is required");
    process.exit(2);
  }
  const outDir = path.resolve(values.out);
  const width = Number(values.width || 1280);
  const height = Number(values.height || 860);
  const pw = loadPlaywright(values["playwright-dir"] ? [values["playwright-dir"]] : []);
  const browser = await pw.chromium.launch({ headless: true });

  try {
    if (cmd === "capture") {
      if (!values.target) throw new Error("capture requires --target <file|url>");
      const res = await captureOne(browser, {
        target: values.target,
        label: values.label,
        outDir,
        width,
        height,
        scope: values.scope,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === "compare") {
      if (!values.design || !values.impl) throw new Error("compare requires --design and --impl");
      const dRes = await captureOne(browser, {
        target: values.design,
        label: values.mode === "regression" ? "base" : "design",
        outDir,
        width,
        height,
        scope: values["design-scope"],
      });
      const iRes = await captureOne(browser, {
        target: values.impl,
        label: "impl",
        outDir,
        width,
        height,
        scope: values["impl-scope"],
      });

      const pairOut = path.join(outDir, "diff");
      const py = findPython();
      const pyArgs = [
        "-I",
        COMPARE_PY,
        "--design",
        dRes.jsonPath,
        "--impl",
        iRes.jsonPath,
        "--design-png",
        dRes.pngPath,
        "--impl-png",
        iRes.pngPath,
        "--out",
        pairOut,
        "--mode",
        values.mode,
        "--pairs",
      ];
      if (values.pixel) pyArgs.push("--pixel");

      const compareOut = execFileSync(py, pyArgs, { encoding: "utf8" }).trim();
      console.log(
        JSON.stringify(
          {
            compareSummary: compareOut,
            report: path.join(pairOut, "report.md"),
            board: path.join(pairOut, "board.png"),
            findings: path.join(pairOut, "findings.json"),
            pairs: path.join(pairOut, "pairs.tsv"),
            implWcag: iRes.wcag,
          },
          null,
          2,
        ),
      );
      return;
    }

    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    await browser.close();
  }
}

main().catch((err: unknown) => {
  console.error(`capture-playwright: ${(err as Error | null)?.message || err}`);
  process.exit(1);
});
