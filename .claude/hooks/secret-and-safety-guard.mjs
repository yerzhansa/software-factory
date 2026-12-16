#!/usr/bin/env node
// mjs-shim: forwards to ./secret-and-safety-guard.ts (TypeScript migration, cutover step 1). No logic here.
import "../../shims/forward-entry.ts";
export * from "./secret-and-safety-guard.ts";
