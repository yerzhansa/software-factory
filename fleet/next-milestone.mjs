#!/usr/bin/env node
// mjs-shim: forwards to ./next-milestone.ts (TypeScript migration, cutover step 1). No logic here.
import "../shims/forward-entry.ts";
export * from "./next-milestone.ts";
