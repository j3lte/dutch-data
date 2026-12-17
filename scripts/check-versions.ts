/**
 * package.json holds the version; .claude-plugin/plugin.json and the dutch-data entry in
 * .claude-plugin/marketplace.json must carry the same one (Claude Code reads the plugin version from there).
 *   bun run check:versions            fail when they differ
 *   bun run check:versions --write    copy package.json's version into both (part of `bun run version`, which runs
 *                                     after `changeset version` has bumped package.json)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const PLUGIN_NAME = "dutch-data";

interface PluginJson {
  version?: string;
}

interface MarketplaceJson {
  plugins?: { name: string; version?: string }[];
}

export interface VersionTarget {
  file: string;
  label: string;
  read: (json: unknown) => string | undefined;
}

export const TARGETS: readonly VersionTarget[] = [
  { file: ".claude-plugin/plugin.json", label: ".claude-plugin/plugin.json", read: (json) => (json as PluginJson).version },
  {
    file: ".claude-plugin/marketplace.json",
    label: `.claude-plugin/marketplace.json (${PLUGIN_NAME})`,
    read: (json) => (json as MarketplaceJson).plugins?.find((p) => p.name === PLUGIN_NAME)?.version,
  },
];

// the first "version" field: plugin.json has one, marketplace.json only in its plugin entry. setVersion() re-reads
// the result, so a file where the first match is some other field fails instead of being half-updated.
const VERSION_FIELD = /("version"\s*:\s*")[^"]*(")/;

/** The file text with the target's version set to `version`, edited in place to keep key order and formatting. */
export function setVersion(text: string, read: VersionTarget["read"], version: string): string {
  if (read(JSON.parse(text)) === version) return text;
  const next = text.replace(VERSION_FIELD, (_match, head: string, tail: string) => `${head}${version}${tail}`);
  if (read(JSON.parse(next)) !== version) throw new Error(`no "version" field to update to ${version}`);
  return next;
}

/** True when every file has a version and they are all the same. */
export function versionsAgree(found: Record<string, string | undefined>): boolean {
  const values = Object.values(found);
  return values.length > 0 && values.every((v) => v !== undefined && v === values[0]);
}

function readText(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function packageVersion(): string | undefined {
  return (JSON.parse(readText("package.json")) as PluginJson).version;
}

export function versions(): Record<string, string | undefined> {
  const found: Record<string, string | undefined> = { "package.json": packageVersion() };
  for (const t of TARGETS) found[t.label] = t.read(JSON.parse(readText(t.file)));
  return found;
}

function writeVersions(): void {
  const version = packageVersion();
  if (!version) throw new Error("package.json has no version");
  for (const t of TARGETS) {
    const text = readText(t.file);
    const next = setVersion(text, t.read, version);
    if (next === text) continue;
    writeFileSync(join(root, t.file), next);
    console.error(`${t.label}: ${t.read(JSON.parse(text)) ?? "(missing)"} → ${version}`);
  }
}

function main(): void {
  if (process.argv.includes("--write")) writeVersions();
  const found = versions();
  for (const [file, v] of Object.entries(found)) console.error(`${(v ?? "(missing)").padEnd(10)} ${file}`);
  if (!versionsAgree(found)) {
    console.error("versions differ: bump with changesets (bun run changeset), or run bun run check:versions --write");
    process.exit(1);
  }
  console.error("versions match");
}

if (import.meta.main) main();
