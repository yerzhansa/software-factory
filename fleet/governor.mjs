#!/usr/bin/env node
// mjs-shim: forwards to ./governor.ts (TypeScript migration, cutover step 1). No logic here.
import "../shims/forward-entry.ts";
export * from "./governor.ts";
