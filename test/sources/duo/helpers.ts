/** Shared by the duo tests: a fake datastore over small tables (rows shaped like real ones, 2026-12-22), the exam file and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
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
  "Adressen van vestigingen in het speciaal onderwijs": [],
  "Adressen van besturen in het speciaal onderwijs": [],
  "Adressen instellingen": [],
  "Adressen bevoegde gezagen mbo": [],
  "Adressen van instellingen in het hoger onderwijs": [],
  "Adressen van besturen in het hoger onderwijs": [],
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
  if (bad && rows.length > 0) return json({ success: false, error: { fields: [`invalid value "${bad}"`], __type: "Validation Error" } }, 409);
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

/** The tests' "today": the test clock is set to it, so no test depends on the real year. */
export const TODAY = Date.UTC(2100, 11, 22);
const NEWEST_WINDOW = 2099;

/** What DUO does for a file it does not have: a redirect to its error page. */
export function missingFile(u: URL): Response {
  return new Response(null, { status: 301, headers: { location: `/open_onderwijsdata/system/error/404.jsp?originalurl=${u.pathname}` } });
}

/** duo.nl has the window that ended last year, not this year's. */
function examFile(u: URL): Response {
  const end = Number(/-(\d{4})\.csv$/.exec(u.pathname)?.[1]);
  return end === NEWEST_WINDOW ? text(EXAMS, 200, "text/csv") : missingFile(u);
}

/** An exam file of one school year (2024-2025): per row the school, profile and [candidates, passes, percentage]. */
export function examCsv(rows: readonly { brin: string; naam?: string; gemeente?: string; type?: string; profiel?: string; cells: readonly [string, string, string] }[]): string {
  const sexes = ["MAN", "VROUW", "TOTAAL"];
  const header = ["VESTIGINGSCODE", "INSTELLINGSNAAM VESTIGING", "GEMEENTENAAM", "ONDERWIJSTYPE VO", "OPLEIDINGSNAAM"].concat(
    sexes.flatMap((x) => ["EXAMENKANDIDATEN", "GESLAAGDEN", "SLAAGPERC"].map((c) => `${c} SCHOOLJAAR 2024-2025 - ${x}`)),
  );
  const body = rows.map((r) => [r.brin, r.naam ?? r.brin, r.gemeente ?? "ENSCHEDE", r.type ?? "HAVO", r.profiel ?? "HAVO - N&T", ...sexes.flatMap(() => r.cells)]);
  return [header, ...body].map((l) => l.map((c) => `"${c}"`).join(";")).join("\n");
}

/** A fake duo.nl that holds `csv` as its newest file. */
export const exams = (csv: string): Fake => ({ other: (u) => (u.hostname === "duo.nl" && u.pathname.includes(`-${NEWEST_WINDOW}.csv`) ? text(csv, 200, "text/csv") : undefined) });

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
export function callE(name: string, input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function call(name: string, input: Obj, fake: Fake = {}): Promise<Obj> {
  return runTest(Effect.andThen(TestClock.setTime(TODAY), drive(callE(name, input))), { route: duoRoute(fake), clock: "test" });
}

export function fails(name: string, input: Obj, fake: Fake = {}): Promise<{ message: string; hint?: string; _tag: string }> {
  return runTest(Effect.flip(Effect.andThen(TestClock.setTime(TODAY), drive(callE(name, input)))), { route: duoRoute(fake), clock: "test" }) as Promise<{ message: string; hint?: string; _tag: string }>;
}
