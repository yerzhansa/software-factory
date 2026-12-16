#!/usr/bin/env node
// mjs-shim: forwards to ./slot-lock.ts (TypeScript migration, cutover step 1). No logic here.
import "../shims/forward-entry.ts";
export * from "./slot-lock.ts";
