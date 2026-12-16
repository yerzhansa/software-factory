#!/usr/bin/env node
// mjs-shim: forwards to ./resolve-workspace.ts (TypeScript migration, cutover step 1). No logic here.
import "../shims/forward-entry.ts";
export * from "./resolve-workspace.ts";
