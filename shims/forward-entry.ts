/**
 * Entry forwarding for the thin `.mjs` shims.
 *
 * Cutover step 1 of the TypeScript migration keeps every old `<name>.mjs` path
 * as a tracked shim so live sessions that still call the old paths keep
 * working. Step 2 deletes this folder together with the shims.
 *
 * Every shim is exactly (see `shimSource` below; prove-shims.ts enforces it):
 *
 *   [#!/usr/bin/env node]                      (only when the file is executable)
 *   // mjs-shim: forwards to ./<name>.ts (TypeScript migration, cutover step 1). No logic here.
 *   import "<relative path to>/shims/forward-entry.ts";
 *   export * from "./<name>.ts";
 *
 * ESM evaluates a module's static imports in source order, depth first, before
 * the module body. So this side-effect import runs BEFORE `<name>.ts` is
 * evaluated. When the process entry (`process.argv[1]`) is a shim, it points
 * `process.argv[1]` at the `.ts` sibling. The `.ts` file's own main-module check
 *
 *   fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
 *
 * then fires exactly as it does for `node <name>.ts`, also when the shim is
 * called through a symlinked folder such as `~/.software-factory`. When the
 * entry is any other file (a script that only imports a shim), argv is left
 * alone and the `.ts` CLI does not run.
 *
 * A file counts as a shim only when its realpath ends in `.mjs` and it carries
 * the marker line for its own basename. This keeps a non-shim `.mjs` entry that
 * imports a shim from having its argv rewritten.
 */
import fs from "node:fs";
import path from "node:path";

export const SHIM_MARKER_PREFIX = "// mjs-shim: forwards to ./";

/** The exact marker line a shim for `<name>.mjs` carries. */
export function shimMarkerLine(name: string): string {
  return `${SHIM_MARKER_PREFIX}${name}.ts (TypeScript migration, cutover step 1). No logic here.`;
}

/** The canonical source text of the shim `<name>.mjs` that forwards to `./<name>.ts`. */
export function shimSource(name: string, helperSpecifier: string, executable: boolean): string {
  return [
    ...(executable ? ["#!/usr/bin/env node"] : []),
    shimMarkerLine(name),
    `import ${JSON.stringify(helperSpecifier)};`,
    `export * from ${JSON.stringify(`./${name}.ts`)};`,
    "",
  ].join("\n");
}

/**
 * Returns the `.ts` path that `process.argv[1]` must point at when `entry` is a
 * shim, or null when `entry` is not a shim (or cannot be read).
 */
export function shimEntryTarget(entry: string | undefined): string | null {
  if (!entry) return null;
  let real: string;
  try {
    real = fs.realpathSync(entry);
  } catch {
    return null;
  }
  if (!real.endsWith(".mjs")) return null;
  let text: string;
  try {
    text = fs.readFileSync(real, "utf8");
  } catch {
    return null;
  }
  const name = path.basename(real, ".mjs");
  if (!text.split("\n").slice(0, 2).includes(shimMarkerLine(name))) return null;
  const realTs = `${real.slice(0, -".mjs".length)}.ts`;
  // Keep the caller's spelling (for example the ~/.software-factory symlink) so
  // argv[1] matches what `node <dir>/<name>.ts` would have set. Fall back to the
  // real path when that spelling does not reach the same `.ts` file (for
  // example a symlink to the shim file itself, or a renamed link).
  if (entry.endsWith(".mjs")) {
    const entryTs = `${entry.slice(0, -".mjs".length)}.ts`;
    try {
      if (fs.realpathSync(entryTs) === fs.realpathSync(realTs)) return entryTs;
    } catch {
      // fall through to the real path
    }
  }
  return realTs;
}

const target = shimEntryTarget(process.argv[1]);
if (target !== null) process.argv[1] = target;
