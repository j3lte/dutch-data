/** rdw_vehicle: vehicle details by exact kenteken. One `kenteken in (…)` query per dataset, joined in memory. */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { pushTo } from "../../lib/multimap.ts";
import { soql, type Row, type SoqlParams } from "./client.ts";
import { datasetPage, type DatasetKey } from "./datasets.ts";
import { rdwDate } from "./dates.ts";
import { inList, kentekenOf, selectOf, shape, type Field } from "./fields.ts";
import { normaliseKentekens } from "./kenteken.ts";

const DAY_SECONDS = 86_400;
/** Vehicle data can be tied to a person: a stale answer may be at most 1 h old. */
const STALE_SECONDS = 3_600;

/** Output key, RDW column, how to read it. */
export const VEHICLE_FIELDS: readonly Field[] = [
  { key: "kenteken", col: "kenteken", kind: "s" },
  { key: "voertuigsoort", col: "voertuigsoort", kind: "s" },
  { key: "merk", col: "merk", kind: "s" },
  { key: "handelsbenaming", col: "handelsbenaming", kind: "s" },
  { key: "kleur", col: "eerste_kleur", kind: "s" },
  { key: "tweedeKleur", col: "tweede_kleur", kind: "s" },
  { key: "inrichting", col: "inrichting", kind: "s" },
  { key: "datumEersteToelating", col: "datum_eerste_toelating", kind: "d" },
  { key: "datumEersteTenaamstellingNL", col: "datum_eerste_tenaamstelling_in_nederland", kind: "d" },
  { key: "datumTenaamstelling", col: "datum_tenaamstelling", kind: "d" },
  { key: "vervaldatumApk", col: "vervaldatum_apk", kind: "d" },
  { key: "wamVerzekerd", col: "wam_verzekerd", kind: "s" },
  { key: "catalogusprijsEur", col: "catalogusprijs", kind: "n" },
  { key: "massaLedigKg", col: "massa_ledig_voertuig", kind: "n" },
  { key: "massaRijklaarKg", col: "massa_rijklaar", kind: "n" },
  { key: "cilinderinhoudCc", col: "cilinderinhoud", kind: "n" },
  { key: "aantalCilinders", col: "aantal_cilinders", kind: "n" },
  { key: "aantalZitplaatsen", col: "aantal_zitplaatsen", kind: "n" },
  { key: "zuinigheidsklasse", col: "zuinigheidsclassificatie", kind: "s" },
  { key: "exportIndicator", col: "export_indicator", kind: "s" },
  { key: "taxiIndicator", col: "taxi_indicator", kind: "s" },
  { key: "openstaandeTerugroepactie", col: "openstaande_terugroepactie_indicator", kind: "s" },
  { key: "tellerstandoordeel", col: "tellerstandoordeel", kind: "s" },
  { key: "europeseCategorie", col: "europese_voertuigcategorie", kind: "s" },
];

/** One row per fuel; a plug-in hybrid has an Elektriciteit row and a Benzine row. */
export const FUEL_FIELDS: readonly Field[] = [
  { key: "brandstof", col: "brandstof_omschrijving", kind: "s" },
  { key: "hybride", col: "klasse_hybride_elektrisch_voertuig", kind: "s" },
  { key: "emissieklasse", col: "emissiecode_omschrijving", kind: "s" },
  { key: "uitlaatemissieniveau", col: "uitlaatemissieniveau", kind: "s" },
  { key: "co2WltpGPerKm", col: "emissie_co2_gecombineerd_wltp", kind: "n" },
  { key: "co2NedcGPerKm", col: "co2_uitstoot_gecombineerd", kind: "n" },
  { key: "vermogenKw", col: "nettomaximumvermogen", kind: "n" },
  { key: "elektrischVermogenKw", col: "netto_max_vermogen_elektrisch", kind: "n" },
  { key: "actieradiusWltpKm", col: "actie_radius_enkel_elektrisch_wltp", kind: "n" },
  { key: "verbruikWltpWhPerKm", col: "elektrisch_verbruik_enkel_elektrisch_wltp", kind: "n" },
];

const BODY_FIELDS: readonly Field[] = [
  { key: "type", col: "carrosserietype", kind: "s" },
  { key: "europeseOmschrijving", col: "type_carrosserie_europese_omschrijving", kind: "s" },
];

const AXLE_FIELDS: readonly Field[] = [
  { key: "nr", col: "as_nummer", kind: "n" },
  { key: "aangedreven", col: "aangedreven_as", kind: "s" },
  { key: "plaats", col: "plaatscode_as", kind: "s" },
  { key: "spoorbreedteCm", col: "spoorbreedte", kind: "n" },
  { key: "aslastWettelijkKg", col: "wettelijk_toegestane_maximum_aslast", kind: "n" },
  { key: "aslastTechnischKg", col: "technisch_toegestane_maximum_aslast", kind: "n" },
  { key: "afstandTotVolgendeAsCm", col: "afstand_tot_volgende_as_voertuig", kind: "n" },
];

/** Most rows one vehicle has per child dataset (fuels, bodies, axles); a bound for `$limit`. */
const MAX_CHILD_ROWS = 20;

const DATE_COLUMN = /^(?:registratie_)?(?:datum|vervaldatum)_/;

export interface VehicleInput {
  kentekens: readonly string[];
  assen: boolean;
  alles: boolean;
}

export interface VehicleResult {
  voertuigen: Record<string, unknown>[];
  nietGevonden: string[];
  bron: string[];
}

type ByPlate = ReadonlyMap<string, Row[]>;

function byPlate(rows: readonly Row[]): ByPlate {
  const m = new Map<string, Row[]>();
  for (const r of rows) pushTo(m, kentekenOf(r), r);
  return m;
}

/** The datasets one lookup reads: the vehicle row and its children. */
type VehicleSet = Extract<DatasetKey, "voertuigen" | "brandstof" | "carrosserie" | "assen">;

/** The query of each dataset; the children are ordered by their sequence number so no local sort is needed. */
function paramsFor(ds: VehicleSet, plates: readonly string[], alles: boolean): SoqlParams {
  const where = inList("kenteken", plates);
  const limit = plates.length * MAX_CHILD_ROWS;
  switch (ds) {
    case "voertuigen":
      return { ...(alles ? {} : { select: selectOf(VEHICLE_FIELDS) }), where, limit: plates.length };
    case "brandstof":
      return { select: selectOf(FUEL_FIELDS, "kenteken"), where, order: "kenteken,brandstof_volgnummer", limit };
    case "carrosserie":
      return { select: selectOf(BODY_FIELDS, "kenteken"), where, order: "kenteken,carrosserie_volgnummer", limit };
    case "assen":
      return { select: selectOf(AXLE_FIELDS, "kenteken"), where, order: "kenteken,as_nummer", limit };
  }
}

/** Every non-null field of the vehicle row, dates as YYYY-MM-DD; the `_dt` twins and `api_*` URL fields are dropped. */
function allFields(row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "kenteken" || k.startsWith("api_") || k.endsWith("_dt") || typeof v !== "string") continue;
    out[k] = DATE_COLUMN.test(k) ? (rdwDate(v) ?? v) : v;
  }
  return out;
}

interface Parts {
  fuel: ByPlate;
  body: ByPlate;
  axles: ByPlate | undefined;
  alles: boolean;
}

function vehicle(row: Row, parts: Parts): Record<string, unknown> {
  const k = kentekenOf(row);
  const out: Record<string, unknown> = {
    ...shape(row, VEHICLE_FIELDS),
    brandstoffen: (parts.fuel.get(k) ?? []).map((r) => shape(r, FUEL_FIELDS)),
    carrosserie: (parts.body.get(k) ?? []).map((r) => shape(r, BODY_FIELDS)),
  };
  if (parts.axles) out.assen = (parts.axles.get(k) ?? []).map((r) => shape(r, AXLE_FIELDS));
  if (parts.alles) out.velden = allFields(row);
  return out;
}

function datasetsOf(input: VehicleInput): VehicleSet[] {
  const sets: VehicleSet[] = ["voertuigen", "brandstof", "carrosserie"];
  if (input.assen) sets.push("assen");
  return sets;
}

export const vehicleLookup = Effect.fn("rdw.vehicle")(function* (input: VehicleInput): Effect.fn.Return<VehicleResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const plates = yield* fromPure(() => normaliseKentekens(input.kentekens));
  const sets = datasetsOf(input);
  const plateKey = [...plates].sort().join(",");
  // only the vehicle row changes shape with `alles`; the children are the same either way
  const cacheName = (ds: VehicleSet): string => (ds === "voertuigen" ? `${plateKey}:${input.alles ? "alles" : "kort"}` : plateKey);
  const answers = yield* Effect.forEach(
    sets,
    (ds) => soql(ds, paramsFor(ds, plates, input.alles), { cache: { key: `vehicle:${ds}:${cacheName(ds)}`, ttlSeconds: DAY_SECONDS, staleSeconds: STALE_SECONDS } }),
    { concurrency: 4 },
  );
  const rows = new Map(sets.map((ds, i) => [ds, byPlate(answers[i] ?? [])] as const));
  const main = rows.get("voertuigen") ?? new Map<string, Row[]>();
  const parts: Parts = { fuel: rows.get("brandstof") ?? new Map(), body: rows.get("carrosserie") ?? new Map(), axles: rows.get("assen"), alles: input.alles };
  const voertuigen = plates.flatMap((k) => (main.get(k) ?? []).map((r) => vehicle(r, parts)));
  return {
    voertuigen,
    nietGevonden: plates.filter((k) => !main.has(k)),
    bron: sets.map(datasetPage),
  };
});
