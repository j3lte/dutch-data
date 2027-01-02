/** rdw_fleet_count: grouped vehicle or fuel counts. Never plates. */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { uniformRows } from "../../lib/output.ts";
import { soql, soqlUrl, type Row } from "./client.ts";
import { datasetPage } from "./datasets.ts";
import { toNum } from "./fields.ts";
import { buildFleetQuery, type Dim, type FleetInput, type FleetQuery } from "./fleet-query.ts";

const DAY_SECONDS = 86_400;
/** A grouped count over millions of rows takes 1–2 s typically, but the server varies up to ~50 s. */
const TIMEOUT_MS = 90_000;
const RETRIES = 1;

const PROXY_NOTE = "zonderVerbrandingsmotor is a proxy: vehicles with neither engine capacity nor cylinder count (battery-electric, fuel cell), per voertuigsoort; not a fuel field.";
const FUEL_NOTE = "Rows are fuel registrations: a vehicle with two fuels (a plug-in hybrid) counts once per fuel. Elektriciteit includes plug-in and full hybrids; pure electric = Elektriciteit + hybride geen.";
const HYBRIDE_NOTE = "brandstof Elektriciteit was added: the hybrid class sits on every fuel row of a hybrid, and its Elektriciteit row is the one per vehicle.";
/** Text filters whose stored spelling the caller may have guessed wrong. */
const SPELLING_FILTERS = ["merk", "handelsbenaming", "kleur", "inrichting"] as const;

function spellingAdvice(text: readonly (typeof SPELLING_FILTERS)[number][]): string {
  const model = text.includes("handelsbenaming") && text.includes("merk") ? " (for handelsbenaming keep merk and group by handelsbenaming)" : "";
  return `drop the ${text.join(" or ")} filter and groupBy ${text.join(" or ")} to see the stored spelling${model}.`;
}

export interface FleetResult {
  dataset: string;
  bron: string[];
  request: string;
  filters: Record<string, string | boolean>;
  totaal: number | null;
  afgekapt?: true;
  groepen?: Record<string, unknown>[];
  noot?: string;
}

function dimValue(row: Row, d: Dim): unknown {
  const v = row[d.field];
  if (typeof v !== "string") return d.nullAs ?? null;
  return d.numeric ? toNum(v) : v;
}

function group(row: Row, dims: readonly Dim[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of dims) out[d.key] = dimValue(row, d);
  out.aantal = toNum(row.aantal);
  return out;
}

/** Years read chronologically, everything else stays biggest first (as the server ordered it). */
function ordered(groups: Record<string, unknown>[], dims: readonly Dim[]): Record<string, unknown>[] {
  const year = dims.find((d) => d.key === "jaarEersteToelating");
  if (!year) return groups;
  return groups.sort((a, b) => Number(a[year.key] ?? Infinity) - Number(b[year.key] ?? Infinity));
}

function notes(q: FleetQuery, totaal: number | null): string | undefined {
  const parts: string[] = [];
  if ("zonderVerbrandingsmotor" in q.filters) parts.push(PROXY_NOTE);
  if (q.dataset === "brandstof" && !q.impliedElektriciteit) parts.push(FUEL_NOTE);
  if (q.impliedElektriciteit) parts.push(HYBRIDE_NOTE);
  const model = q.filters.handelsbenaming;
  if (typeof model === "string") parts.push(prefixNote(model, q.filters.merk));
  const text = SPELLING_FILTERS.filter((f) => f in q.filters);
  if (totaal === 0 && text.length > 0) parts.push(`0: ${spellingAdvice(text)}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** Stored model names vary ("VW GOLF", "GOLF PLUS"): a prefix counts some and misses others. */
function prefixNote(model: string, merk: unknown): string {
  const prefixed = typeof merk === "string" ? `'${merk} ${model}'` : "a name with the make in front";
  return `handelsbenaming matches names that start with '${model}': '${model} PLUS' counts, ${prefixed} does not (groupBy handelsbenaming shows the spellings).`;
}

/** Answer rows → result. Pure. `top` is the number of groups the caller asked for. */
export function fleetResult(q: FleetQuery, rows: readonly Row[], top: number): FleetResult {
  const cut = !q.implicit && rows.length > top;
  const kept = cut ? rows.slice(0, top) : rows;
  const groups = kept.map((r) => group(r, q.dims));
  const sum = groups.reduce((n, g) => n + (g.aantal as number), 0);
  const totaal = cut ? null : sum;
  const noot = notes(q, totaal);
  return {
    dataset: q.dataset,
    bron: [datasetPage(q.dataset)],
    request: soqlUrl(q.dataset, q.params),
    filters: q.filters,
    totaal,
    ...(cut ? { afgekapt: true as const } : {}),
    ...(q.implicit ? {} : { groepen: uniformRows(ordered(groups, q.dims)) }),
    ...(noot ? { noot } : {}),
  };
}

export const fleetCount = Effect.fn("rdw.fleet")(function* (input: FleetInput): Effect.fn.Return<FleetResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const q = yield* fromPure(() => buildFleetQuery(input));
  const url = soqlUrl(q.dataset, q.params);
  const rows = yield* soql(q.dataset, q.params, { counted: "aantal", timeoutMs: TIMEOUT_MS, retries: RETRIES, cache: { key: cacheKey("fleet", url), ttlSeconds: DAY_SECONDS } });
  return fleetResult(q, rows, input.top);
});
