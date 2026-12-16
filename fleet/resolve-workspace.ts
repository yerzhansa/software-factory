#!/usr/bin/env node
/**
 * Zero-registration workspace resolver for Fleet v4.
 * Works from any folder (git repo OR local personal directory) without requiring manual registration.
 *
 * Resolution order:
 *   1. Explicit `--workspace <alias>` matched against `~/.fleet/repos/<alias>.json` or `fleet/workspaces.json`.
 *   2. Explicit `--cwd <dir>` or current folder (`process.cwd()`):
 *      - Detects git root (`git rev-parse --show-toplevel`), GitHub remote (`origin`), and whether `docs/` or `specs/` is gitignored.
 *      - Merges any private local config from `~/.fleet/repos/<id>.json` (never committed to public repos).
 *      - Falls back to `kind: "local"` (`gitAllowed: false`) for non-git personal folders.
 *
 * Usage:
 *   node fleet/resolve-workspace.ts [--workspace <alias>] [--cwd <dir>]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * One entry of a workspace registry: `~/.fleet/repos/<id>.json`, or a value of
 * `workspaces` in `~/.fleet/workspaces.json` / `fleet/workspaces.json`.
 * These are the operator's own local config files, so they are trusted as
 * written (like the JS original did) once they parse to an object.
 */
export type WorkspaceEntry = {
  id?: string;
  path?: string;
  kind?: string;
  type?: string;
  gitAllowed?: boolean;
  githubRepo?: string;
  worktreeDir?: string;
  docsGitignored?: boolean;
  specsGitignored?: boolean;
  readOnStart?: string[];
  stateFile?: string;
  designSystem?: unknown;
  defaultSpecDir?: string;
  mobile?: boolean;
};

export type WorkspaceKind = "code" | "local";

export type WorkspaceInfo = {
  id: string;
  kind: WorkspaceKind;
  path: string;
  githubRepo: string;
  worktreeDir: string;
  gitAllowed: boolean;
  docsGitignored: boolean;
  specsGitignored: boolean;
  readOnStart: string[];
  stateFile: string;
  designSystem: unknown;
  defaultSpecDir: string;
  mobile: boolean;
  source: "private-config" | "registry" | "auto+config" | "auto-git" | "local+config" | "auto-local";
};

type Registry = Record<string, WorkspaceEntry>;
type MatchedEntry = WorkspaceEntry & { id: string };

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEGACY_WORKSPACES_PATH = path.join(FACTORY, "fleet", "workspaces.json");
export const FLEET_HOME = process.env.FLEET_HOME || path.join(os.homedir(), ".fleet");
export const USER_WORKSPACES_PATH = path.join(FLEET_HOME, "workspaces.json");
export const REPOS_CONFIG_DIR = path.join(FLEET_HOME, "repos");

export function slugifyId(raw: unknown): string {
  return (
    String(raw || "default")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "default"
  );
}

function readJsonSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function gitSafe(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    return "";
  }
}

export function parseGithubRepo(remoteUrl: string): string {
  if (!remoteUrl) return "";
  const m = remoteUrl.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
  return m?.[1] ?? "";
}

function isPathIgnoredByGit(repoRoot: string, relPath: string): boolean {
  const clean = String(relPath || "").replace(/\/+$/, "");
  const candidates = clean ? [clean, `${clean}/`, `${clean}/.ignore-probe`] : [relPath];
  for (const probe of candidates) {
    try {
      execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", probe], {
        stdio: "ignore",
        timeout: 3_000,
      });
      return true;
    } catch {
      // try next form (e.g. `specs/` trailing-slash rule when dir does not exist yet)
    }
  }
  return false;
}

/** The `workspaces` map of a registry file, or {} (the JS original's `?.workspaces || {}`). */
export function registryWorkspaces(data: unknown): Registry {
  const ws = typeof data === "object" && data !== null ? (data as { workspaces?: unknown }).workspaces : undefined;
  return ws && typeof ws === "object" ? (ws as Registry) : {};
}

function loadPrivateRepoConfigs(): Record<string, MatchedEntry> {
  const configs: Record<string, MatchedEntry> = {};
  if (fs.existsSync(REPOS_CONFIG_DIR)) {
    for (const file of fs.readdirSync(REPOS_CONFIG_DIR)) {
      if (!file.endsWith(".json")) continue;
      // Any truthy JSON value is an entry, as in the JS original. Every WorkspaceEntry field is optional, so a
      // non-object (5, true, "x") reads as an entry with no fields: only its id below.
      const data = readJsonSafe(path.join(REPOS_CONFIG_DIR, file)) as WorkspaceEntry | null;
      if (!data) continue;
      const id = data.id || path.basename(file, ".json");
      configs[id] = { id, ...data };
    }
  }
  return configs;
}

function loadLegacyRegistry(): Registry {
  const localData = registryWorkspaces(readJsonSafe(LEGACY_WORKSPACES_PATH));
  const userData = registryWorkspaces(readJsonSafe(USER_WORKSPACES_PATH));
  return { ...localData, ...userData };
}

function isInsideDir(parentDir: string, childDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childDir));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function findBestMatchByPath(targetDir: string, entries: Registry): MatchedEntry | null {
  let best: MatchedEntry | null = null;
  let bestLen = -1;
  for (const [id, entry] of Object.entries(entries)) {
    if (!entry?.path) continue;
    const p = path.resolve(entry.path);
    if (isInsideDir(p, targetDir) && p.length > bestLen) {
      best = { id, ...entry };
      bestLen = p.length;
    }
  }
  return best;
}

function detectReadOnStart(rootDir: string): string[] {
  const candidates = ["CLAUDE.md", "AGENTS.md", "STATE.md"];
  return candidates.filter((rel) => fs.existsSync(path.join(rootDir, rel)));
}

export function resolveWorkspace({ workspace = "", cwd = process.cwd() }: { workspace?: string; cwd?: string } = {}): WorkspaceInfo {
  const privateConfigs = loadPrivateRepoConfigs();
  const legacyConfigs = loadLegacyRegistry();
  const mergedRegistry: Registry = { ...legacyConfigs, ...privateConfigs };

  // 1. Named alias lookup
  if (workspace) {
    const found = mergedRegistry[workspace];
    if (found) {
      const targetPath = path.resolve(found.path || cwd);
      const isLocal = found.kind === "local" || found.type === "personal" || found.gitAllowed === false;
      const gitRoot = isLocal ? "" : gitSafe(targetPath, ["rev-parse", "--show-toplevel"]);
      const root = gitRoot || targetPath;
      const githubRepo = found.githubRepo || (gitRoot ? parseGithubRepo(gitSafe(root, ["remote", "get-url", "origin"])) : "");
      return {
        id: slugifyId(workspace),
        kind: isLocal ? "local" : "code",
        path: root,
        githubRepo,
        worktreeDir: isLocal ? "" : found.worktreeDir || path.join(root, ".worktrees"),
        gitAllowed: !isLocal,
        docsGitignored: isLocal ? false : (found.docsGitignored ?? isPathIgnoredByGit(root, "docs")),
        specsGitignored: isLocal ? false : (found.specsGitignored ?? isPathIgnoredByGit(root, "specs")),
        readOnStart: found.readOnStart || detectReadOnStart(root),
        stateFile: found.stateFile || "",
        designSystem: found.designSystem || null,
        defaultSpecDir: isLocal ? "" : found.defaultSpecDir || path.join(root, "specs"),
        mobile: Boolean(found.mobile),
        source: privateConfigs[workspace] ? "private-config" : "registry",
      };
    }
    throw new Error(`Unknown workspace alias "${workspace}". Omit --workspace to auto-detect from your current folder.`);
  }

  // 2. Auto-detect from directory
  const resolvedCwd = path.resolve(cwd);
  const matchedPrivate = findBestMatchByPath(resolvedCwd, privateConfigs);
  const matchedLegacy = findBestMatchByPath(resolvedCwd, legacyConfigs);
  const matched = matchedPrivate || matchedLegacy;

  // Check if inside a git repo (unless matched config explicitly marks local/personal)
  const matchedIsLocal = matched && (matched.kind === "local" || matched.type === "personal" || matched.gitAllowed === false);
  const gitRoot = matchedIsLocal ? "" : gitSafe(resolvedCwd, ["rev-parse", "--show-toplevel"]);

  if (gitRoot) {
    // Handle worktrees: prefer main repo root when inside <repo>/.worktrees/<branch>
    let repoRoot = gitRoot;
    const commonDir = gitSafe(gitRoot, ["rev-parse", "--git-common-dir"]);
    if (commonDir && commonDir !== ".git") {
      const absCommon = path.resolve(gitRoot, commonDir);
      if (path.basename(absCommon) === ".git") {
        repoRoot = path.dirname(absCommon);
      }
    }
    const repoMatch = findBestMatchByPath(repoRoot, privateConfigs) || findBestMatchByPath(repoRoot, legacyConfigs);
    const baseName = path.basename(repoRoot);
    const autoId = repoMatch?.id || slugifyId(baseName);
    const githubRepo = repoMatch?.githubRepo || parseGithubRepo(gitSafe(repoRoot, ["remote", "get-url", "origin"]));
    return {
      id: slugifyId(autoId),
      kind: "code",
      path: repoRoot,
      githubRepo,
      worktreeDir: repoMatch?.worktreeDir || path.join(repoRoot, ".worktrees"),
      gitAllowed: true,
      docsGitignored: repoMatch?.docsGitignored ?? isPathIgnoredByGit(repoRoot, "docs"),
      specsGitignored: repoMatch?.specsGitignored ?? isPathIgnoredByGit(repoRoot, "specs"),
      readOnStart: repoMatch?.readOnStart || detectReadOnStart(repoRoot),
      stateFile: "",
      designSystem: repoMatch?.designSystem || null,
      defaultSpecDir: repoMatch?.defaultSpecDir || path.join(repoRoot, "specs"),
      mobile: Boolean(repoMatch?.mobile),
      source: repoMatch ? "auto+config" : "auto-git",
    };
  }

  // Non-git local/personal folder
  const localId = matched?.id || slugifyId(path.basename(resolvedCwd));
  return {
    id: slugifyId(localId),
    kind: "local",
    path: matched?.path ? path.resolve(matched.path) : resolvedCwd,
    githubRepo: "",
    worktreeDir: "",
    gitAllowed: false,
    docsGitignored: false,
    specsGitignored: false,
    readOnStart: matched?.readOnStart || detectReadOnStart(resolvedCwd),
    stateFile: matched?.stateFile || "",
    designSystem: null,
    defaultSpecDir: "",
    mobile: false,
    source: matched ? "local+config" : "auto-local",
  };
}

export function listConfiguredAliases(): Registry {
  return { ...loadLegacyRegistry(), ...loadPrivateRepoConfigs() };
}

function runCli(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      workspace: { type: "string" },
      cwd: { type: "string" },
      list: { type: "boolean" },
    },
  });
  if (values.list) {
    console.log(JSON.stringify(listConfiguredAliases(), null, 2));
    return;
  }
  const info = resolveWorkspace({ workspace: values.workspace || "", cwd: values.cwd || process.cwd() });
  console.log(JSON.stringify(info, null, 2));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
