/** Shared by the duo tests: a fake datastore over small tables (rows shaped like real ones, 2026-12-22), the exam file and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { tools } from "../../../src/sources/duo/tools.ts";
import { drive, json, runTest, text, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;
export type Tables = Record<string, Obj[]>;

const read = (name: string): string => readFileSync(new URL(`../../fixtures/duo/${name}`, import.meta.url), "utf8");
export const PACKAGES = JSON.parse(read("packages.json")) as { result: { results: { name: string; resources: { id: string; name: string }[] }[] } };
export const EXAMS = read("exams.csv");

const NAMES = new Map(PACKAGES.result.results.flatMap((d) => d.resources.map((r) => [r.id, r.name] as const)));

const bo = (brin: string, vestiging: string, naam: string, plaats: string, code: string, gemeente: string, extra: Obj = {}): Obj => ({
  PROVINCIE: "Overijssel",
  "BEVOEGD GEZAG NUMMER": 20091,
  INSTELLINGSCODE: brin,
  VESTIGINGSCODE: `${brin}${vestiging}`,
  VESTIGINGSNAAM: naam,
  STRAATNAAM: "Dorpsstraat",
  "HUISNUMMER-TOEVOEGING": "1",
  POSTCODE: "7511AA",
  PLAATSNAAM: plaats,
  GEMEENTENUMMER: code,
  GEMEENTENAAM: gemeente,
  DENOMINATIE: "Openbaar",
  TELEFOONNUMMER: "0530000000",
  INTERNETADRES: "www.example.nl",
  ...extra,
});

export const BO_ROWS: Obj[] = [
  bo("00AP", "00", "WereldWijs", "ZOETERMEER", "0637", "ZOETERMEER", { DENOMINATIE: "Gereformeerd vrijgemaakt" }),
  bo("32JK", "00", "De Verwondering", "ENSCHEDE", "0153", "ENSCHEDE"),
  bo("32JK", "01", "De Verwondering Noord", "GLANERBRUG", "0153", "ENSCHEDE"),
  bo("11AA", "00", "De Regenboog", "WEESP", "0363", "AMSTERDAM"),
  bo("12BB", "00", "Haagse School", "'S-GRAVENHAGE", "0518", "S GRAVENHAGE"),
];

export const VO_ROWS: Obj[] = [
  { ...bo("00AH", "00", "Het Stedelijk Kottenpark", "ENSCHEDE", "0153", "ENSCHEDE"), ONDERWIJSSTRUCTUUR: "HAVO/VWO" },
  { ...bo("17VN", "05", "Bonhoeffer College", "ENSCHEDE", "0153", "ENSCHEDE"), ONDERWIJSSTRUCTUUR: "HAVO/VWO" },
];

const board: Obj = { "BEVOEGD GEZAG NUMMER": 20091, "BEVOEGD GEZAG NAAM": "Stichting Voorbeeldonderwijs" };

export const TABLES: Tables = {
  "Alle vestigingen in het basisonderwijs": BO_ROWS,
  "Adressen bevoegde gezagen basisonderwijs": [board],
  "Adressen van vestigingen in het voortgezet onderwijs": VO_ROWS,
  "Adressen van besturen in het voortgezet onderwijs": [board],
};

function matches(row: Obj, filters: Record<string, string | string[]>): boolean {
  return Object.entries(filters).every(([k, v]) => (Array.isArray(v) ? v : [v]).includes(String(row[k])));
}

function datastore(u: URL, tables: Tables): Response {
  const name = NAMES.get(u.searchParams.get("resource_id") ?? "");
  const rows = name === undefined ? undefined : tables[name];
  if (!rows) return json({ success: false, error: { __type: "Not Found Error" } }, 404);
  const columns = Object.keys(rows[0] ?? {});
  const filters = JSON.parse(u.searchParams.get("filters") ?? "{}") as Record<string, string[]>;
  const fields = u.searchParams.get("fields")?.split(",");
  const bad = [...Object.keys(filters), ...(fields ?? [])].find((c) => !columns.includes(c));
  if (bad) return json({ success: false, error: { fields: [`invalid value "${bad}"`], __type: "Validation Error" } }, 409);
  const found = rows.filter((r) => matches(r, filters));
  const offset = Number(u.searchParams.get("offset") ?? 0);
  const records = found.slice(offset, offset + Number(u.searchParams.get("limit")));
  const picked = fields ? records.map((r) => Object.fromEntries(fields.map((f) => [f, r[f]]))) : records;
  return json({ success: true, result: { total: found.length, fields: [{ id: "_id" }, ...(fields ?? columns).map((id) => ({ id }))], records: picked } });
}

export interface Fake {
  tables?: Tables;
  /** Answer any request before the defaults. */
  other?: (url: URL) => Response | undefined;
}

/** duo.nl has the window that ended last year; this year's answers as a missing file does (200, HTML). */
function examFile(u: URL): Response {
  const end = Number(/-(\d{4})\.csv$/.exec(u.pathname)?.[1]);
  return end === new Date().getFullYear() - 1 ? text(EXAMS, 200, "text/csv") : text("<!doctype html><title>404</title>", 200, "text/html");
}

export function duoRoute(fake: Fake = {}): Route {
  const tables = { ...TABLES, ...fake.tables };
  return (u) => {
    const own = fake.other?.(u);
    if (own) return own;
    if (u.hostname === "duo.nl") return examFile(u);
    if (u.pathname.endsWith("/package_search")) return json(PACKAGES);
    if (u.pathname.endsWith("/datastore_search")) return datastore(u, tables);
    return undefined;
  };
}

function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Decode like the CLI, then run the handler. */
function callE(name: string, input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function call(name: string, input: Obj, fake: Fake = {}): Promise<Obj> {
  return runTest(drive(callE(name, input)), { route: duoRoute(fake), clock: "test" });
}

export function fails(name: string, input: Obj, fake: Fake = {}): Promise<{ message: string; hint?: string; _tag: string }> {
  return runTest(Effect.flip(drive(callE(name, input))), { route: duoRoute(fake), clock: "test" }) as Promise<{ message: string; hint?: string; _tag: string }>;
}
