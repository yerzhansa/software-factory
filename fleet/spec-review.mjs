#!/usr/bin/env node
// mjs-shim: forwards to ./spec-review.ts (TypeScript migration, cutover step 1). No logic here.
import "../shims/forward-entry.ts";
export * from "./spec-review.ts";
