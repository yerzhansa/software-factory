#!/usr/bin/env node
/**
 * Lightweight Claude account quota reader (ported from legacy rel/src/system.ts).
 * Zero external dependencies. Used by Coordinator, /fleet, and fleet-view-tui.
 *
 * Usage:
 *   node fleet/quota.ts          # prints JSON { accounts, bestAccount, summary }
 *   node fleet/quota.ts --short  # prints 1-line summary
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = os.homedir();
const DEFAULT_QUOTA_FILE = path.join(HOME, "Library", "Application Support", "Claude", "plan-usage-history.json");

export type QuotaAccount = {
  account: string;
  profileArg: string;
  fiveHourPct: number;
  sevenDayPct: number;
  sampledAgo: string;
  cliProfileReady: boolean;
};

type Row = Record<string, unknown>;

const ACCOUNT_MAP: Record<string, { label: string; profileArg: string }> = {
  "0be8dba9-1810-4403-ad44-eaccd57bf979": { label: "acct-A", profileArg: "a" },
  "378092e6-6972-4962-bf92-be7e06bf11fe": { label: "acct-B", profileArg: "b" },
};

function formatAgo(tsMs: number): string {
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const h = Math.round(diffMin / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

/**
 * Reads Claude's local plan-usage history. The file belongs to the Claude app,
 * so every field is read as unknown and coerced the same way the JS original did.
 */
export function readClaudeQuota(quotaPath: string = DEFAULT_QUOTA_FILE): QuotaAccount[] {
  if (!fs.existsSync(quotaPath)) return [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(quotaPath, "utf8"));
    const samples = raw && typeof raw === "object" ? (raw as { samples?: unknown }).samples : undefined;
    const entries: unknown[] = Array.isArray(raw) ? raw : Array.isArray(samples) ? samples : [];
    const latestByOrg = new Map<string, Row>();
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const row = item as Row;
      const org = String(row.org || row.organizationUuid || row.orgId || row.accountId || "");
      if (!org) continue;
      const prev = latestByOrg.get(org);
      const ts = Number(row.t || row.timestamp || row.ts || 0);
      const prevTs = Number(prev?.t || prev?.timestamp || prev?.ts || 0);
      if (!prev || ts >= prevTs) latestByOrg.set(org, row);
    }
    const out: QuotaAccount[] = [];
    for (const [org, rec] of latestByOrg.entries()) {
      const mapped = ACCOUNT_MAP[org];
      const u: Row = rec.u && typeof rec.u === "object" ? (rec.u as Row) : {};
      const five = Number(u.fh ?? u.five_hour ?? rec.fiveHourUtilization ?? rec.five_hour_utilization ?? 0);
      const seven = Number(u.sd ?? u.seven_day ?? rec.sevenDayUtilization ?? rec.seven_day_utilization ?? 0);
      const fivePct = five > 0 && five <= 1 ? Math.round(five * 100) : Math.round(five);
      const sevenPct = seven > 0 && seven <= 1 ? Math.round(seven * 100) : Math.round(seven);
      const ts = Number(rec.t || rec.timestamp || rec.ts || Date.now());
      const profileArg = mapped?.profileArg ?? "default";
      const profileDir = profileArg !== "default" ? path.join(HOME, `.claude-acct-${profileArg}`) : path.join(HOME, ".claude");
      const cliProfileReady =
        profileArg === "default" ||
        fs.existsSync(path.join(profileDir, ".credentials.json")) ||
        fs.existsSync(path.join(profileDir, "credentials.json"));
      out.push({
        account: mapped?.label || org.slice(0, 8),
        profileArg,
        fiveHourPct: fivePct,
        sevenDayPct: sevenPct,
        sampledAgo: formatAgo(ts > 1e12 ? ts : ts * 1000),
        cliProfileReady,
      });
    }
    return out.sort((a, b) => a.account.localeCompare(b.account));
  } catch {
    return [];
  }
}

export function pickBestAccount(accounts: QuotaAccount[]): string {
  const ready = accounts.filter((q) => q.cliProfileReady && q.profileArg !== "default");
  const [best] = [...ready].sort((a, b) => a.sevenDayPct - b.sevenDayPct || a.fiveHourPct - b.fiveHourPct);
  return best ? best.profileArg : "default";
}

export function formatQuotaSummary(accounts: QuotaAccount[]): string {
  if (!accounts.length) return "";
  return accounts.map((q) => `${q.account} 7d:${q.sevenDayPct}% 5h:${q.fiveHourPct}%`).join(" | ");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const accounts = readClaudeQuota();
  const bestAccount = pickBestAccount(accounts);
  const summary = formatQuotaSummary(accounts);
  if (process.argv.includes("--short")) {
    console.log(summary || "no quota history");
  } else {
    console.log(JSON.stringify({ accounts, bestAccount, summary }, null, 2));
  }
}
