#!/usr/bin/env node
// mjs-shim: forwards to ./capture-playwright.ts (TypeScript migration, cutover step 1). No logic here.
import "../../../../shims/forward-entry.ts";
export * from "./capture-playwright.ts";
