/**
 * Checks that the property and navigation names in Tweede Kamer OData URLs exist in the v5 `$metadata`.
 *   bun run scripts/tk-v5-fields.ts urls.txt            one URL per line (files, or stdin without arguments)
 *   bun run scripts/tk-v5-fields.ts --base <url> …      check URLs under another base
 * Exits 1 when any URL uses an unknown name. Also used by the tk test harness.
 */
import { readFileSync } from "node:fs";
import { odataNameRefs } from "../src/lib/odata-names.ts";

export interface EntityInfo {
  props: Set<string>;
  navs: Map<string, string>;
}

export interface ODataSchema {
  types: Map<string, EntityInfo>;
  /** Entity set (lower-cased: the server matches set names case-insensitively) → entity type name. */
  sets: Map<string, string>;
}

const V5_BASE = "https://gegevensmagazijn.tweedekamer.nl/OData/v5";
const METADATA = new URL("../test/sources/tk/fixtures/v5-metadata.xml", import.meta.url);
const GUID_OR_KEY = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/;
/** Segments that are not navigations: media resource, count, raw value, reference. */
const MEDIA_SEGMENTS = new Set(["resource", "$count", "$value", "$ref"]);

/** `TK.DA.GGM.OData.X` or `Collection(TK.DA.GGM.OData.X)` → `X`. */
function typeName(type: string): string {
  const inner = type.replace(/^Collection\((.*)\)$/, "$1");
  return inner.slice(inner.lastIndexOf(".") + 1);
}

/** Regex pass over the generated CSDL: it is regular, so a real XML parser would only add a dependency. */
export function parseMetadata(xml: string): ODataSchema {
  const types = new Map<string, EntityInfo>();
  for (const m of xml.matchAll(/<EntityType\s+Name="([^"]+)"[^>]*>([\s\S]*?)<\/EntityType>/g)) {
    const body = m[2] as string;
    const props = new Set<string>();
    for (const p of body.matchAll(/<Property\s+Name="([^"]+)"/g)) props.add(p[1] as string);
    const navs = new Map<string, string>();
    for (const n of body.matchAll(/<NavigationProperty\s+Name="([^"]+)"[^>]*?\sType="([^"]+)"/g)) navs.set(n[1] as string, typeName(n[2] as string));
    types.set(m[1] as string, { props, navs });
  }
  const sets = new Map<string, string>();
  for (const s of xml.matchAll(/<EntitySet\s+Name="([^"]+)"\s+EntityType="([^"]+)"/g)) sets.set((s[1] as string).toLowerCase(), typeName(s[2] as string));
  return { types, sets };
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s); // not URLSearchParams: `+` is a plus in these URLs, not a space
  } catch {
    return s;
  }
}

function queryOptions(query: string): Record<string, string> {
  const options: Record<string, string> = {};
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    if (eq > 0) options[decode(pair.slice(0, eq))] = decode(pair.slice(eq + 1));
  }
  return options;
}

/** Resolve `Set`, `Set(key)`, `Set/key` and `/Nav` segments; the entity the URL ends on, or undefined after a problem. */
function resolvePath(path: string, schema: ODataSchema, problems: string[]): string | undefined {
  const [first = "", ...rest] = path.split("/").map((s) => decode(s).replace(/\(.*\)$/, ""));
  const set = schema.sets.get(first.toLowerCase());
  if (set === undefined) {
    problems.push(`unknown entity set ${first}`);
    return undefined;
  }
  let entity = set;
  for (const [i, seg] of rest.entries()) {
    if (seg === "" || GUID_OR_KEY.test(seg) || MEDIA_SEGMENTS.has(seg.toLowerCase())) continue;
    const next = schema.types.get(entity)?.navs.get(seg);
    // `Set/key/resource`: a key that is not a guid (test data) is told apart from a typo by what follows it
    if (next === undefined && i === 0 && rest.length > 1) continue;
    if (next === undefined) {
      problems.push(`${entity}.${seg} (path)`);
      return undefined;
    }
    entity = next;
  }
  return entity;
}

/** One problem string per unknown name in a URL under `base`; other URLs have none. */
export function checkUrl(url: string, schema: ODataSchema, base: string): string[] {
  if (!url.startsWith(`${base}/`)) return [];
  const rest = url.slice(base.length + 1);
  const q = rest.indexOf("?");
  const problems: string[] = [];
  const entity = resolvePath(q < 0 ? rest : rest.slice(0, q), schema, problems);
  if (entity !== undefined && q >= 0) {
    const nav = (e: string, name: string): string | undefined => schema.types.get(e)?.navs.get(name);
    for (const ref of odataNameRefs(entity, queryOptions(rest.slice(q + 1)), nav)) {
      const info = schema.types.get(ref.entity);
      if (!info?.props.has(ref.name) && !info?.navs.has(ref.name)) problems.push(`${ref.entity}.${ref.name} (${ref.option})`);
    }
  }
  return [...new Set(problems)];
}

function main(args: string[]): number {
  const baseAt = args.indexOf("--base");
  const base = baseAt >= 0 ? (args[baseAt + 1] ?? V5_BASE) : V5_BASE;
  const files = baseAt < 0 ? args : [...args.slice(0, baseAt), ...args.slice(baseAt + 2)];
  const schema = parseMetadata(readFileSync(METADATA, "utf8"));
  const text = files.length ? files.map((f) => readFileSync(f, "utf8")).join("\n") : readFileSync(0, "utf8");
  let bad = 0;
  for (const url of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    for (const problem of checkUrl(url, schema, base)) {
      console.log(`${problem}\t${url}`);
      bad++;
    }
  }
  return bad ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
