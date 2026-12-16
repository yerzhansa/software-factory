#!/usr/bin/env node
/**
 * Writes the canonical thin `.mjs` shim for each given path, forwarding to its
 * `.ts` sibling. The shim gets a shebang and the executable bit only when the
 * `.ts` file is executable. prove-shims.ts checks the result byte for byte.
 *
 * Usage (from the repo root):
 *   node shims/make-shim.ts fleet/state.mjs [more/paths.mjs ...]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shimSource } from "./forward-entry.ts";

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = path.join(FACTORY, "shims", "forward-entry.ts");

export function writeShim(shimRel: string): string {
  if (!shimRel.endsWith(".mjs")) throw new Error(`${shimRel}: a shim path must end in .mjs`);
  const shim = path.resolve(FACTORY, shimRel);
  const ts = `${shim.slice(0, -".mjs".length)}.ts`;
  if (!fs.existsSync(ts)) throw new Error(`${shimRel}: ${path.basename(ts)} does not exist`);
  const executable = (fs.statSync(ts).mode & 0o111) !== 0;
  let helper = path.relative(path.dirname(shim), HELPER).split(path.sep).join("/");
  if (!helper.startsWith(".")) helper = `./${helper}`;
  fs.writeFileSync(shim, shimSource(path.basename(shim, ".mjs"), helper, executable));
  fs.chmodSync(shim, executable ? 0o755 : 0o644);
  return shim;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    console.error("usage: node shims/make-shim.ts <path.mjs> [...]");
    process.exit(2);
  }
  for (const t of targets) console.log(`wrote ${path.relative(FACTORY, writeShim(t))}`);
}
