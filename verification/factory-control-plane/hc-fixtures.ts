/**
 * Synthetic `hc` JSON fixtures in fixtures/hc/, named <decoder>.<valid|invalid>.<case>.json
 * (for example hc-ls.invalid.one-bad-entry.json). "invalid" means the strict decoder
 * (decodeHcLs, decodeHcGet, ...) rejects it; a call site may still read part of it.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HC_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "hc");

export type HcFixture = { file: string; decoder: string; kind: string; text: string; value: unknown };

export function hcFixtures(): HcFixture[] {
  return fs
    .readdirSync(HC_FIXTURES)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => {
      const [decoder = "", kind = ""] = file.split(".");
      const text = fs.readFileSync(path.join(HC_FIXTURES, file), "utf8");
      return { file, decoder, kind, text, value: JSON.parse(text) as unknown };
    });
}

export function fixture(file: string): HcFixture {
  const found = hcFixtures().find((f) => f.file === file);
  if (!found) throw new Error(`missing fixture ${file}`);
  return found;
}
