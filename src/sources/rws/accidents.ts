/**
 * rws_accident_count and rws_accidents over the BRON WFS. Counts are hits requests (exact); grouping runs one per value
 * of a small known domain (values seen in the 2024 data, 2026-12-18), plus the total, so rows without a value (e.g.
 * bebouwde_kom null) show up as "zonder waarde" instead of silently missing.
 */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { num } from "../../lib/numbers.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import type { MetaServices } from "../cbs/lib.ts";
import { type AccidentFilter, accidentFeatures, accidentHits, ACCIDENTS_URL, BRON, cqlFor, LAST_YEAR, officialGemeente, typeNameFor } from "./bron.ts";
import { checkRateRegion, type Counted, withRates } from "./rates.ts";

type BronError = ToolInputError | UpstreamError | SourceUnavailable;
export type Groep = "jaar" | "afloop" | "aard" | "provincie" | "bebouwdeKom" | "wegbeheerder";

export const GROUP_VALUES = {
  afloop: ["dodelijk", "letsel", "ums"],
  provincie: PROVINCIES,
  aard: ["Onbekend", "Flank", "Kop/staart", "Vast voorwerp", "Frontaal", "Eenzijdig", "Los voorwerp", "Voetganger", "Geparkeerd voertuig", "Dier"],
  wegbeheerder: ["Rijk", "Provincie", "Gemeente", "Waterschap", "Overig"],
  bebouwdeKom: ["binnen", "buiten"],
} as const;

const CONCURRENCY = 4;

type Props = Record<string, unknown>;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
function partijen(p: Props): string | null {
  const ps = [str(p.partij_1_objecttype), str(p.partij_2_objecttype)].filter((x): x is string => x !== null);
  return ps.length > 0 ? ps.join(" / ") : null;
}

export function accidentRow(feature: unknown): Record<string, unknown> {
  const f = (feature ?? {}) as { geometry?: { coordinates?: unknown[] }; properties?: Props };
  const p = f.properties ?? {};
  const [lon, lat] = f.geometry?.coordinates ?? [];
  return {
    jaar: num(p.jaar_ongeval),
    afloop: str(p.verkeersongeval_afloop),
    aard: str(p.aard_ongeval),
    partijen: partijen(p),
    maximumSnelheid: num(p.maximum_snelheid),
    wegsituatie: str(p.wegsituatie),
    bebouwdeKom: str(p.bebouwde_kom),
    licht: str(p.lichtgesteldheid),
    weer: str(p.weersgesteldheid),
    straatnaam: str(p.straatnaam),
    woonplaats: str(p.woonplaats),
    gemeente: str(p.gemeente),
    wegbeheerder: str(p.wegbeheerder),
    hectometer: num(p.hectometer),
    lat: num(lat),
    lon: num(lon),
  };
}

/** The filter as used (gemeente in the WFS's spelling), without empty fields. */
const resolved = Effect.fn("rws.resolvedFilter")(function* (f: AccidentFilter): Effect.fn.Return<AccidentFilter, BronError, Upstream> {
  const gemeente = f.gemeente === undefined ? undefined : yield* officialGemeente(f.gemeente);
  const out: AccidentFilter = { ...f, jaar: f.jaar ?? LAST_YEAR, ...(gemeente === undefined ? {} : { gemeente }) };
  for (const k of Object.keys(out) as (keyof AccidentFilter)[]) if (out[k] === undefined) delete out[k];
  return out;
});

function citation(typeName: string, cql: string | undefined): string {
  return `${BRON} (WFS typeName ${typeName}${cql ? `, cql_filter ${cql}` : ""})`;
}

const hitsFor = Effect.fn("rws.hitsFor")(function* (f: AccidentFilter): Effect.fn.Return<number, BronError, Upstream> {
  const typeName = yield* fromPure(() => typeNameFor(f));
  const cql = yield* fromPure(() => cqlFor(f));
  return yield* accidentHits(typeName, cql);
});

function withGroup(f: AccidentFilter, g: Exclude<Groep, "jaar">, v: string): AccidentFilter {
  if (g === "bebouwdeKom") return { ...f, bebouwdeKom: v === "binnen" };
  if (g === "afloop") return { ...f, afloop: v as AccidentFilter["afloop"] };
  return { ...f, [g]: v };
}

const byYear = Effect.fn("rws.countByYear")(function* (f: AccidentFilter): Effect.fn.Return<Counted, BronError, Upstream> {
  const from = f.jaar ?? LAST_YEAR;
  const years = Array.from({ length: (f.jaarTot ?? from) - from + 1 }, (_, i) => from + i);
  const counts = yield* Effect.forEach(years, (y) => hitsFor({ ...f, jaar: y, jaarTot: undefined }), { concurrency: CONCURRENCY });
  const groepen = years.map((y, i) => ({ groep: String(y), aantal: counts[i] ?? 0 }));
  return { totaal: groepen.reduce((s, g) => s + g.aantal, 0), groepen };
});

const byValue = Effect.fn("rws.countByValue")(function* (f: AccidentFilter, g: Exclude<Groep, "jaar">): Effect.fn.Return<Counted, BronError, Upstream> {
  const values = GROUP_VALUES[g];
  const [totaal, ...counts] = yield* Effect.forEach([f, ...values.map((v) => withGroup(f, g, v))], hitsFor, { concurrency: CONCURRENCY });
  const groepen = values.map((v, i) => ({ groep: v, aantal: counts[i] ?? 0 }));
  const rest = (totaal ?? 0) - groepen.reduce((s, x) => s + x.aantal, 0);
  return { totaal: totaal ?? 0, groepen: rest > 0 ? [...groepen, { groep: "zonder waarde", aantal: rest }] : groepen };
});

function zeroNote(f: AccidentFilter, n: number): { let?: string[] } {
  if (n > 0) return {};
  const out: string[] = [];
  if (f.gemeente !== undefined) out.push(`No accidents found for gemeente '${f.gemeente}': check the official gemeente name ('s-Gravenhage, not Den Haag) and the other filters.`);
  if (f.straatnaam !== undefined) out.push(`No accidents found for straatnaam '${f.straatnaam}': it matches part of BRON's street name (any case); try a shorter or other spelling.`);
  return out.length > 0 ? { let: out } : {};
}

/** The counts for the resolved filter: one total, per year or per value. */
const counted = Effect.fn("rws.counted")(function* (f: AccidentFilter, groepeerOp: Groep | undefined): Effect.fn.Return<Counted, BronError, Upstream> {
  const typeName = yield* fromPure(() => typeNameFor(f));
  const bron = citation(typeName, yield* fromPure(() => cqlFor(f)));
  if (groepeerOp) {
    const grouped = groepeerOp === "jaar" ? yield* byYear(f) : yield* byValue(f, groepeerOp);
    return { filter: f, ...grouped, bron, url: ACCIDENTS_URL, ...zeroNote(f, grouped.totaal ?? 0) };
  }
  const aantal = yield* hitsFor(f);
  return { aantal, filter: f, bron, url: ACCIDENTS_URL, ...zeroNote(f, aantal) };
});

export const countAccidents = Effect.fn("rws.countAccidents")(function* (i: AccidentFilter & { groepeerOp?: Groep; perInwoners?: boolean }): Effect.fn.Return<object, BronError, Upstream | MetaServices> {
  const { groepeerOp, perInwoners, ...raw } = i;
  if (groepeerOp && groepeerOp !== "jaar" && raw[groepeerOp] !== undefined)
    return yield* inputError(`groepeerOp ${groepeerOp} with a ${groepeerOp} filter`, `Drop the ${groepeerOp} filter to count per ${groepeerOp}, or drop groepeerOp.`);
  if (perInwoners) yield* fromPure(() => checkRateRegion(raw, groepeerOp));
  const f = yield* resolved(raw);
  const out = yield* counted(f, groepeerOp);
  return perInwoners ? yield* withRates(out, raw, f, groepeerOp) : out;
});

export const listAccidents = Effect.fn("rws.listAccidents")(function* (i: AccidentFilter & { limit: number }): Effect.fn.Return<object, BronError, Upstream> {
  const { limit, ...raw } = i;
  const typeName = yield* fromPure(() => typeNameFor(raw));
  if (cqlFor({ ...raw, jaar: undefined, jaarTot: undefined }) === undefined)
    return yield* inputError("rws_accidents needs at least one filter besides the year", "Add gemeente, provincie, wegbeheerder, straatnaam, afloop, aard or bebouwdeKom; for counts use rws_accident_count.");
  const f = yield* resolved(raw);
  const cql = yield* fromPure(() => cqlFor(f) ?? "");
  const ongevallen = (yield* accidentFeatures(typeName, cql, limit)).map(accidentRow);
  const totaal = ongevallen.length < limit ? ongevallen.length : yield* accidentHits(typeName, cql);
  return { filter: f, totaal, ongevallen, bron: citation(typeName, cql), url: ACCIDENTS_URL, ...zeroNote(f, totaal) };
});
