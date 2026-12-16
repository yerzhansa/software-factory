#!/usr/bin/env node
// mjs-shim: forwards to ./fleet-view-tui.ts (TypeScript migration, cutover step 1). No logic here.
import "../../shims/forward-entry.ts";
export * from "./fleet-view-tui.ts";
