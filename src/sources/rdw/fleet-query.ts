/**
 * rdw_fleet_count, the pure half: input → one grouped-count SoQL query. Counts only: the allow-lists of dimensions
 * and filters below are the privacy guard (no per-vehicle field such as kenteken can be grouped on or listed), and a
 * count with no groupBy is a count grouped on one coarse dimension, summed, because an ungrouped `count(*)` on the
 * 17 M row sets takes 35–50 s while a grouped one takes 1–2 s.
 */
import { inputError } from "../../core/errors.ts";
import { sqlString } from "../../lib/sql.ts";
import type { SoqlParams } from "./client.ts";
import type { DatasetKey } from "./datasets.ts";
import { toRdwDate } from "./dates.ts";

export type FleetDataset = Extract<DatasetKey, "voertuigen" | "brandstof">;

export interface FleetInput {
  dataset: FleetDataset;
  groupBy?: readonly string[] | undefined;
  voertuigsoort?: string | undefined;
  merk?: string | undefined;
  handelsbenaming?: string | undefined;
  kleur?: string | undefined;
  inrichting?: string | undefined;
  eersteToelatingVan?: string | undefined;
  eersteToelatingTot?: string | undefined;
  apkVervaltVoor?: string | undefined;
  zonderVerbrandingsmotor?: boolean | undefined;
  brandstof?: string | undefined;
  hybride?: string | undefined;
  top: number;
}

/** Most groups a caller can ask for (`top`). */
export const MAX_TOP = 200;

/** One groupable dimension: the key the model uses, the SoQL select expression and the field it comes back as. */
export interface Dim {
  key: string;
  select: string;
  /** The key in the answer rows: the column, or the alias of an expression. */
  field: string;
  numeric?: true;
  /** Shown for rows where RDW has no value (a null group has no key at all in the answer). */
  nullAs?: string;
}

function plain(key: string, col: string, more: Partial<Dim> = {}): Dim {
  return { key, select: col, field: col, ...more };
}

const YEAR_EXPR = "date_extract_y(datum_eerste_toelating_dt) as jaar";

/** Per dataset, in the order the first one is the coarse dimension an ungrouped count runs on. */
const DIMS: Readonly<Record<FleetDataset, readonly Dim[]>> = {
  voertuigen: [
    plain("voertuigsoort", "voertuigsoort"),
    plain("merk", "merk"),
    plain("handelsbenaming", "handelsbenaming"),
    plain("kleur", "eerste_kleur"),
    plain("inrichting", "inrichting"),
    { key: "jaarEersteToelating", select: YEAR_EXPR, field: "jaar", numeric: true },
    plain("zuinigheidsklasse", "zuinigheidsclassificatie"),
    plain("europeseCategorie", "europese_voertuigcategorie"),
    plain("aantalZitplaatsen", "aantal_zitplaatsen", { numeric: true }),
    plain("aantalCilinders", "aantal_cilinders", { numeric: true }),
    plain("wamVerzekerd", "wam_verzekerd"),
    plain("taxi", "taxi_indicator"),
  ],
  brandstof: [
    plain("brandstof", "brandstof_omschrijving"),
    plain("emissieklasse", "emissiecode_omschrijving"),
    plain("hybride", "klasse_hybride_elektrisch_voertuig", { nullAs: "geen" }),
  ],
};

const DIM_BY_KEY: ReadonlyMap<string, ReadonlyMap<FleetDataset, Dim>> = buildDimIndex();

function buildDimIndex(): Map<string, Map<FleetDataset, Dim>> {
  const m = new Map<string, Map<FleetDataset, Dim>>();
  for (const [ds, dims] of Object.entries(DIMS) as [FleetDataset, readonly Dim[]][]) {
    for (const d of dims) m.set(d.key, (m.get(d.key) ?? new Map()).set(ds, d));
  }
  return m;
}

/** The dimensions a dataset can group on, as the keys the model passes. */
export function groupKeys(ds: FleetDataset): string[] {
  return DIMS[ds].map((d) => d.key);
}

/** RDW's vehicle kinds with their stored capitalisation, so "personenauto" works as well as "Personenauto". */
const SOORTEN: ReadonlyMap<string, string> = new Map(
  [
    "Personenauto", "Bedrijfsauto", "Bromfiets", "Motorfiets", "Aanhangwagen", "Middenasaanhangwagen", "Land- of bosbouwtrekker",
    "Land- of bosb aanhw of getr uitr stuk", "Oplegger", "Motorrijtuig met beperkte snelheid", "Driewielig motorrijtuig",
    "Mobiele machine", "Bus", "Autonome aanhangwagen", "Motorfiets met zijspan",
  ].map((s) => [s.toLowerCase(), s] as const),
);

type FilterValue = string | boolean;

interface FilterSpec {
  name: keyof FleetInput;
  /** The dataset the column lives in. */
  dataset: FleetDataset;
  /** The normalised value, or undefined when the filter is not set. May throw ToolInputError (bad date). */
  value(i: FleetInput): FilterValue | undefined;
  clause(v: FilterValue): string;
}

function upper(v: string | undefined): string | undefined {
  const t = v?.trim().toUpperCase();
  return t ? t : undefined;
}

function dateOf(v: string | undefined): string | undefined {
  return v === undefined ? undefined : toRdwDate(v.trim());
}

function eq(col: string): (v: FilterValue) => string {
  return (v) => `${col} = ${sqlString(String(v))}`;
}

function cmp(col: string, op: ">=" | "<"): (v: FilterValue) => string {
  return (v) => `${col} ${op} ${sqlString(String(v))}`;
}

/** Pre-2011 combustion cars often lack the capacity alone; the cylinder count is empty only for engine-less vehicles. */
const NO_ENGINE = "cilinderinhoud IS NULL AND aantal_cilinders IS NULL";

/** Clause order is the order in `$where` (stable cache keys). `starts_with`, never `like`: `%` and `_` stay text. */
const FILTERS: readonly FilterSpec[] = [
  {
    name: "voertuigsoort",
    dataset: "voertuigen",
    value: (i) => {
      const t = i.voertuigsoort?.trim();
      return t ? (SOORTEN.get(t.toLowerCase()) ?? t) : undefined;
    },
    clause: eq("voertuigsoort"),
  },
  { name: "merk", dataset: "voertuigen", value: (i) => upper(i.merk), clause: eq("merk") },
  { name: "handelsbenaming", dataset: "voertuigen", value: (i) => upper(i.handelsbenaming), clause: (v) => `starts_with(handelsbenaming, ${sqlString(String(v))})` },
  { name: "kleur", dataset: "voertuigen", value: (i) => upper(i.kleur), clause: eq("eerste_kleur") },
  // RDW mixes cases ("hatchback", "MPV", a few "Hatchback"): compare upper-cased on both sides
  { name: "inrichting", dataset: "voertuigen", value: (i) => upper(i.inrichting), clause: (v) => `upper(inrichting) = ${sqlString(String(v))}` },
  { name: "eersteToelatingVan", dataset: "voertuigen", value: (i) => dateOf(i.eersteToelatingVan), clause: cmp("datum_eerste_toelating", ">=") },
  { name: "eersteToelatingTot", dataset: "voertuigen", value: (i) => dateOf(i.eersteToelatingTot), clause: cmp("datum_eerste_toelating", "<") },
  { name: "apkVervaltVoor", dataset: "voertuigen", value: (i) => dateOf(i.apkVervaltVoor), clause: cmp("vervaldatum_apk", "<") },
  { name: "zonderVerbrandingsmotor", dataset: "voertuigen", value: (i) => (i.zonderVerbrandingsmotor ? true : undefined), clause: () => NO_ENGINE },
  { name: "brandstof", dataset: "brandstof", value: (i) => i.brandstof?.trim() || undefined, clause: eq("brandstof_omschrijving") },
  {
    name: "hybride",
    dataset: "brandstof",
    value: (i) => i.hybride?.trim() || undefined,
    clause: (v) => (v === "geen" ? "klasse_hybride_elektrisch_voertuig IS NULL" : `klasse_hybride_elektrisch_voertuig = ${sqlString(String(v))}`),
  },
];

const MIX_HINT =
  "RDW keeps fuel in a separate dataset without make or vehicle kind, and no join is possible. Count fuels with dataset " +
  "'brandstof' and vehicles with dataset 'voertuigen' in two calls. For battery-electric cars per make or year use dataset " +
  "'voertuigen' with voertuigsoort 'Personenauto' and zonderVerbrandingsmotor true (a proxy: no engine capacity or cylinders; needs voertuigsoort).";

const ENGINE_HINT = "Add voertuigsoort, e.g. Personenauto: trailers and tractors have no engine data either, so the proxy only means something per vehicle kind.";

const MIX_MESSAGE = "fuel fields and make/model/year fields cannot be combined in one count";

export interface FleetQuery {
  dataset: FleetDataset;
  params: SoqlParams;
  /** The dimensions of the answer rows, in groupBy order. */
  dims: readonly Dim[];
  /** True when the caller gave no groupBy and the query only groups to stay fast. */
  implicit: boolean;
  /** The filters as applied (normalised), for the answer. */
  filters: Record<string, FilterValue>;
  /** True when `brandstof` Elektriciteit was added because hybride is filtered or grouped on (see `hybrideScope`). */
  impliedElektriciteit: boolean;
  /** Rows asked of RDW; `fleetResult` cuts them to `top`. */
  limit: number;
}

function dimFor(dataset: FleetDataset, key: string): Dim {
  const byDataset = DIM_BY_KEY.get(key);
  const dim = byDataset?.get(dataset);
  if (dim) return dim;
  if (byDataset) throw inputError(MIX_MESSAGE, MIX_HINT);
  throw inputError(`cannot group by "${key}" in dataset ${dataset}`, `groupBy takes at most 2 of: ${groupKeys(dataset).join(", ")}. Counts only: individual vehicles are never listed.`);
}

function dimsOf(input: FleetInput): { dims: Dim[]; implicit: boolean } {
  const keys = [...new Set(input.groupBy ?? [])];
  if (keys.length > 2) throw inputError("groupBy takes at most 2 fields", `Choose from: ${groupKeys(input.dataset).join(", ")}.`);
  if (keys.length === 0) return { dims: [DIMS[input.dataset][0] as Dim], implicit: true };
  return { dims: keys.map((k) => dimFor(input.dataset, k)), implicit: false };
}

function filtersOf(input: FleetInput, dims: readonly Dim[], implicit: boolean): { clauses: string[]; filters: Record<string, FilterValue>; impliedElektriciteit: boolean } {
  const clauses: string[] = [];
  const filters: Record<string, FilterValue> = {};
  for (const f of FILTERS) {
    const v = f.value(input);
    if (v === undefined) continue;
    if (f.dataset !== input.dataset) throw inputError(MIX_MESSAGE, MIX_HINT);
    clauses.push(f.clause(v));
    filters[f.name] = v;
  }
  if ("zonderVerbrandingsmotor" in filters && !("voertuigsoort" in filters)) throw inputError("zonderVerbrandingsmotor needs a voertuigsoort", ENGINE_HINT);
  const impliedElektriciteit = hybrideScope(filters, implicit ? [] : dims);
  if (impliedElektriciteit) {
    clauses.push("brandstof_omschrijving = 'Elektriciteit'");
    filters.brandstof = "Elektriciteit";
  }
  return { clauses, filters, impliedElektriciteit };
}

/**
 * The hybrid class sits on every fuel row of a hybrid (its Elektriciteit row and its Benzine row alike), so a hybride
 * filter or grouping without a fuel counts each hybrid twice, and `hybride: geen` would match every petrol car. The
 * Elektriciteit row exists exactly once per hybrid: count there. Only the caller's own fuel counts: a brandstof filter or
 * an explicit groupBy brandstof keeps per-fuel groups (`explicitDims` is empty when the caller gave no groupBy).
 */
function hybrideScope(filters: Record<string, FilterValue>, explicitDims: readonly Dim[]): boolean {
  const dims = explicitDims;
  return !("brandstof" in filters) && !dims.some((d) => d.key === "brandstof") && ("hybride" in filters || dims.some((d) => d.key === "hybride"));
}

/** Input → query. Throws ToolInputError for a fuel × make mix, a field outside the allow-list, a bad date, or zonderVerbrandingsmotor without voertuigsoort. */
export function buildFleetQuery(input: FleetInput): FleetQuery {
  const { dims, implicit } = dimsOf(input);
  const { clauses, filters, impliedElektriciteit } = filtersOf(input, dims, implicit);
  // always the most a caller can ask, plus one to see whether more exist: the URL is the cache key, so another `top`
  // is cut from the same answer instead of repeating a grouped count over millions of rows
  const limit = implicit ? 100 : MAX_TOP + 1;
  return {
    dataset: input.dataset,
    params: {
      select: [...dims.map((d) => d.select), "count(*) as aantal"].join(","),
      ...(clauses.length > 0 ? { where: clauses.join(" AND ") } : {}),
      group: dims.map((d) => d.field).join(","),
      order: "aantal DESC",
      limit,
    },
    dims,
    implicit,
    filters,
    impliedElektriciteit,
    limit,
  };
}
