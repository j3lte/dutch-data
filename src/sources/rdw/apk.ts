/** rdw_apk: inspection history, defects found and recalls of one kenteken. */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { soql, type Row } from "./client.ts";
import { datasetPage, type DatasetKey } from "./datasets.ts";
import { rdwDate } from "./dates.ts";
import { inList, selectOf, shape, textOrNull, type Field } from "./fields.ts";
import { normaliseKenteken } from "./kenteken.ts";

const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
/** Inspection data is tied to a plate, so to a person: a stale answer may be at most 1 h old. */
const STALE_SECONDS = 3_600;
/** Recall status rows read per plate; bounds the `in (…)` list of the recall query and the cache key. */
const MAX_RECALLS = 40;
/** The defect reference list (about 1 000 rows) is read whole. */
const REF_LIMIT = 5_000;
const NEWEST_FIRST = "meld_datum_door_keuringsinstantie DESC,meld_tijd_door_keuringsinstantie DESC";

const INSPECTION_FIELDS: readonly Field[] = [
  { key: "datum", col: "meld_datum_door_keuringsinstantie", kind: "d" },
  { key: "soort", col: "soort_melding_ki_omschrijving", kind: "s" },
  { key: "erkenning", col: "soort_erkenning_omschrijving", kind: "s" },
  { key: "vervaldatumKeuring", col: "vervaldatum_keuring", kind: "d" },
];

const DEFECT_FIELDS: readonly Field[] = [
  { key: "datum", col: "meld_datum_door_keuringsinstantie", kind: "d" },
  { key: "gebrekId", col: "gebrek_identificatie", kind: "s" },
  { key: "aantal", col: "aantal_gebreken_geconstateerd", kind: "n" },
];

const RECALL_FIELDS: readonly Field[] = [
  { key: "omschrijvingDefect", col: "omschrijving_defect", kind: "s" },
  { key: "risico", col: "risicobeoordeling_rdw", kind: "s" },
  { key: "publicatiedatum", col: "publicatiedatum_rdw", kind: "d" },
];

export interface ApkInput {
  kenteken: string;
  max: number;
}

export interface ApkResult {
  kenteken: string;
  vervaldatumApk: string | null;
  keuringen: Record<string, unknown>[];
  gebreken: Record<string, unknown>[];
  terugroepacties: Record<string, unknown>[];
  nietGevonden: boolean;
  bron: string[];
}

/** A defect id → its description. Ids repeat over the years; the newest definition (latest start date) wins. */
function defectNames(ref: readonly Row[]): Map<string, string> {
  const newest = new Map<string, string>();
  const names = new Map<string, string>();
  for (const r of ref) {
    const id = textOrNull(r.gebrek_identificatie);
    const start = typeof r.ingangsdatum_gebrek === "string" ? r.ingangsdatum_gebrek : "";
    if (id === null || start < (newest.get(id) ?? "")) continue;
    newest.set(id, start);
    names.set(id, textOrNull(r.gebrek_omschrijving) ?? "");
  }
  return names;
}

function defect(row: Row, names: ReadonlyMap<string, string>): Record<string, unknown> {
  const d = shape(row, DEFECT_FIELDS);
  return { datum: d.datum, gebrekId: d.gebrekId, omschrijving: names.get(String(d.gebrekId)) || null, aantal: d.aantal };
}

function recall(status: Row, actie: Row | undefined): Record<string, unknown> {
  return { referentie: textOrNull(status.referentiecode_rdw), status: textOrNull(status.status), ...shape(actie ?? {}, RECALL_FIELDS) };
}

/** Newest publication first, recalls without a date last (the sort is stable). */
export function newestRecallsFirst(recalls: Record<string, unknown>[]): Record<string, unknown>[] {
  const stamp = (r: Record<string, unknown>): string => (typeof r.publicatiedatum === "string" ? r.publicatiedatum : "");
  return recalls.sort((a, b) => stamp(b).localeCompare(stamp(a)));
}

/** What the first round returns: current APK expiry, inspections, defects, recall statuses. */
interface Round1 {
  expiry: Row[];
  inspections: Row[];
  defects: Row[];
  statuses: Row[];
}

function cacheFor(ds: DatasetKey, kenteken: string, max: number): { key: string; ttlSeconds: number; staleSeconds: number } {
  return { key: `apk:${ds}:${kenteken}:${max}`, ttlSeconds: DAY_SECONDS, staleSeconds: STALE_SECONDS };
}

const firstRound = Effect.fn("rdw.apk.first")(function* (kenteken: string, max: number): Effect.fn.Return<Round1, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const where = inList("kenteken", [kenteken]);
  const [expiry, inspections, defects, statuses] = yield* Effect.all(
    [
      soql("keuringen", { select: "vervaldatum_keuring", where, limit: 1 }, { cache: cacheFor("keuringen", kenteken, 1) }),
      soql("meldingen", { select: selectOf(INSPECTION_FIELDS), where, order: NEWEST_FIRST, limit: max }, { cache: cacheFor("meldingen", kenteken, max) }),
      soql("gebrekenGeconstateerd", { select: selectOf(DEFECT_FIELDS), where, order: NEWEST_FIRST, limit: max }, { cache: cacheFor("gebrekenGeconstateerd", kenteken, max) }),
      soql("terugroepStatus", { select: "referentiecode_rdw,status", where, order: "referentiecode_rdw DESC", limit: MAX_RECALLS }, { cache: cacheFor("terugroepStatus", kenteken, MAX_RECALLS) }),
    ],
    { concurrency: 4 },
  );
  return { expiry, inspections, defects, statuses };
});

function recallRefs(r: Round1): string[] {
  return r.statuses.map((s) => textOrNull(s.referentiecode_rdw)).filter((x): x is string => x !== null);
}

/** The reference tables the first round points at; each only when something refers to it. */
const secondRound = Effect.fn("rdw.apk.second")(function* (r: Round1): Effect.fn.Return<{ names: Map<string, string>; actions: Map<string, Row> }, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const refs = recallRefs(r);
  const [ref, actions] = yield* Effect.all(
    [
      r.defects.length === 0
        ? Effect.succeed<Row[]>([])
        : soql("gebrekenRef", { select: "gebrek_identificatie,gebrek_omschrijving,ingangsdatum_gebrek", limit: REF_LIMIT }, { cache: { key: "apk:gebrekenRef", ttlSeconds: WEEK_SECONDS } }),
      refs.length === 0
        ? Effect.succeed<Row[]>([])
        : soql(
            "terugroepActie",
            { select: `referentiecode_rdw,${selectOf(RECALL_FIELDS)}`, where: inList("referentiecode_rdw", refs), limit: refs.length },
            { cache: { key: `apk:terugroepActie:${[...refs].sort().join(",")}`, ttlSeconds: DAY_SECONDS } },
          ),
    ],
    { concurrency: 2 },
  );
  return { names: defectNames(ref), actions: new Map(actions.map((a) => [String(a.referentiecode_rdw), a] as const)) };
});

const ALWAYS_USED: readonly DatasetKey[] = ["keuringen", "meldingen", "gebrekenGeconstateerd", "terugroepStatus"];

/** The datasets the lookup actually read: the reference tables only when something pointed at them. */
function usedSets(r: Round1): DatasetKey[] {
  return [...ALWAYS_USED, ...(r.defects.length > 0 ? (["gebrekenRef"] as const) : []), ...(recallRefs(r).length > 0 ? (["terugroepActie"] as const) : [])];
}

export const apkLookup = Effect.fn("rdw.apk")(function* (input: ApkInput): Effect.fn.Return<ApkResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const kenteken = yield* fromPure(() => normaliseKenteken(input.kenteken));
  const first = yield* firstRound(kenteken, input.max);
  const { names, actions } = yield* secondRound(first);
  const found = first.expiry.length + first.inspections.length + first.defects.length + first.statuses.length > 0;
  return {
    kenteken,
    vervaldatumApk: rdwDate(first.expiry[0]?.vervaldatum_keuring),
    keuringen: first.inspections.map((r) => shape(r, INSPECTION_FIELDS)),
    gebreken: first.defects.map((r) => defect(r, names)),
    terugroepacties: newestRecallsFirst(first.statuses.map((s) => recall(s, actions.get(String(s.referentiecode_rdw))))),
    nietGevonden: !found,
    bron: usedSets(first).map(datasetPage),
  };
});

