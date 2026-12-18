/**
 * perInwoners on rws_accident_count: `inwoners` and `per100k` (accidents per 100 000 inhabitants) from the cbs
 * population lookup (src/sources/cbs/population.ts: 03759ned, 1 January of the accident year, the nearest year when
 * that one is missing). The region is the gemeente filter (CBS code from PDOK), else the provincie filter, else each
 * group of groepeerOp provincie. A failed population lookup keeps the counts: inwoners null and a `fout`.
 */
import { Effect } from "effect";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import { type Provincie, PROVINCIES } from "../../lib/provinces.ts";
import { type Herindeling, herindelingenOf, type MetaServices, type Population, populationOf } from "../cbs/lib.ts";
import { type AccidentFilter, gemeenteOf, LAST_YEAR } from "./bron.ts";

type BronError = ToolInputError | UpstreamError | SourceUnavailable;

/** BRON's provincie names (Friesland, not Fryslân) onto the CBS codes of 03759ned. */
export const PROVINCIE_CODES = Object.fromEntries(PROVINCIES.map((p, i) => [p, `PV${20 + i}`])) as Record<Provincie, string>;

const NO_REGION_HINT = "Add a gemeente or provincie filter, or use groepeerOp provincie.";

/** perInwoners needs a region with a population; refused before any request. */
export function checkRateRegion(f: AccidentFilter, groepeerOp: string | undefined): void {
  if (f.gemeente === undefined && f.provincie === undefined && groepeerOp !== "provincie")
    throw inputError("perInwoners needs a region to divide by", NO_REGION_HINT);
  // every provincie row would be divided by the gemeente's population
  if (f.gemeente !== undefined && groepeerOp === "provincie")
    throw inputError("perInwoners with a gemeente filter and groepeerOp provincie", "Drop groepeerOp for the gemeente's rate, or drop the gemeente filter to rate each provincie.");
}

export interface Counted {
  aantal?: number;
  totaal?: number;
  groepen?: { groep: string; aantal: number }[];
  let?: string[];
  [k: string]: unknown;
}

interface RateRow {
  groep: string;
  aantal: number;
  inwoners: number | null;
  per100k: number | null;
}

/** How each row finds its region and years. */
interface RatePlan {
  years: number[];
  perYear: boolean;
  /** groepeerOp provincie: each row its own provincie. */
  perGroup: boolean;
  /** The total's region: the gemeente or provincie filter, NL01 per group; null for a gemeente without a code. */
  top: string | null;
  /** The gemeente filter's code: its herindelingen are looked up. */
  gemeente?: string;
  unknown?: string;
}

/** What the population lookup gave: the population or why not, and the gemeente filter's herindelingen (only a gemeente has them). */
interface Lookup {
  pop?: Population;
  her: Herindeling[];
  fout?: string;
}

/** Notes collected while dividing. */
interface Used {
  nearest: Set<string>;
  merged: Set<string>;
}

/** CBS gets this long for the population: the counts must come back within the tool's 60 s. */
const POP_TIMEOUT_S = 20;

function codeOf(plan: RatePlan, groep: string): string | null {
  return plan.perGroup ? (PROVINCIE_CODES[groep as Provincie] ?? null) : plan.top;
}

function yearsOf(plan: RatePlan, groep: string): number[] {
  return plan.perYear ? [Number(groep)] : plan.years;
}

/** The herindeling a population of 1 January `year` predates (the earliest after it), if any. */
function herindelingAfter(her: readonly Herindeling[], year: number): Herindeling | undefined {
  let best: Herindeling | undefined;
  // a gemeente has a handful of herindelingen
  for (const h of her) if (h.datum > `${year}-01-01` && (!best || h.datum < best.datum)) best = h;
  return best;
}

/** One year's population of `code` in today's borders: the gemeente, or the gemeenten it came from. */
function inwonersIn(l: Lookup, pop: Population, code: string, year: number, used: Used): number | null {
  const h = herindelingAfter(l.her, year);
  const codes = h?.codes.length ? h.codes : [code];
  if (h?.codes.length) used.merged.add(`${code} ${year} = ${codes.join(" + ")} (herindeling ${h.datum})`);
  let sum = 0;
  // a handful of predecessor gemeenten
  for (const c of codes) {
    const v = pop.get(c, year);
    if (v == null) return null;
    const at = pop.year(c, year);
    if (at !== null && at !== year) used.nearest.add(`${c} ${year}→${at}`);
    sum += v;
  }
  return sum;
}

/** Mean 1 January population over `years` (one year: that year's); null when one is missing. */
function inwonersOf(l: Lookup, code: string | null, years: readonly number[], used: Used): number | null {
  if (!l.pop || !code) return null;
  let sum = 0;
  // a handful of years (2022-2024)
  for (const y of years) {
    const v = inwonersIn(l, l.pop, code, y, used);
    if (v == null) return null;
    sum += v;
  }
  return Math.round(sum / years.length);
}

function per100k(aantal: number, inwoners: number | null): number | null {
  return inwoners ? round((aantal * 100_000) / inwoners, 1) : null;
}

/** Highest rate first; rows without a population after them, in their own order. */
function byRate(rows: RateRow[]): RateRow[] {
  return rows.map((r, i) => ({ r, i })).sort((a, b) => (b.r.per100k ?? -1) - (a.r.per100k ?? -1) || a.i - b.i).map((x) => x.r);
}

function notes(plan: RatePlan, f: AccidentFilter, used: Used): string[] {
  const out: string[] = [];
  if (plan.unknown) out.push(`No CBS code for gemeente '${plan.unknown}' (PDOK): inwoners null.`);
  if (used.merged.size)
    out.push(`BRON files accidents under today's gemeente: inwoners in today's borders, summed over the gemeenten of before the herindeling (${[...used.merged].join("; ")}).`);
  if (used.nearest.size) out.push(`inwoners from the nearest year with data (${[...used.nearest].join(", ")}).`);
  if (!plan.perYear && plan.years.length > 1)
    out.push(`per100k counts the whole range ${f.jaar}-${f.jaarTot}, divided by the mean of its years' inwoners (not per year).`);
  return out;
}

const regionPlan = Effect.fn("rws.ratePlan")(function* (raw: AccidentFilter, f: AccidentFilter, groepeerOp: string | undefined): Effect.fn.Return<RatePlan, BronError, Upstream> {
  const from = f.jaar ?? LAST_YEAR;
  const years = Array.from({ length: (f.jaarTot ?? from) - from + 1 }, (_, i) => from + i);
  const base = { years, perYear: groepeerOp === "jaar", perGroup: false };
  if (raw.gemeente !== undefined) {
    const g = yield* gemeenteOf(raw.gemeente);
    return g.code ? { ...base, top: g.code, gemeente: g.code } : { ...base, top: null, unknown: g.naam };
  }
  if (f.provincie !== undefined) return { ...base, top: PROVINCIE_CODES[f.provincie as Provincie] ?? null };
  return { ...base, perGroup: true, top: "NL01" };
});

/** The regions to look up: the total's, every group's, and the gemeenten a herindeling merged. */
function codesOf(plan: RatePlan, groepen: readonly { groep: string }[], her: readonly Herindeling[]): string[] {
  const codes = new Set<string>();
  if (plan.top) codes.add(plan.top);
  if (plan.perGroup) for (const g of groepen) codes.add(codeOf(plan, g.groep) ?? "");
  for (const h of her) for (const c of h.codes) codes.add(c);
  codes.delete("");
  return [...codes];
}

/** The herindelingen and population every row needs; a failure or a slow CBS becomes a `fout`, not a failed call. */
function lookup(plan: RatePlan, groepen: readonly { groep: string }[]): Effect.Effect<Lookup, never, MetaServices> {
  const years = plan.perYear ? groepen.map((g) => Number(g.groep)) : plan.years;
  const load = Effect.gen(function* () {
    const her = plan.gemeente ? yield* herindelingenOf(plan.gemeente) : [];
    const codes = codesOf(plan, groepen, her);
    return codes.length ? { her, pop: yield* populationOf(codes, years) } : { her };
  });
  return load.pipe(
    Effect.timeoutOrElse({ duration: `${POP_TIMEOUT_S} seconds`, orElse: () => Effect.succeed<Lookup>({ her: [], fout: `inwoners unavailable: CBS (03759ned) did not answer within ${POP_TIMEOUT_S} s` }) }),
    Effect.catch((e) => Effect.succeed<Lookup>({ her: [], fout: `inwoners unavailable (CBS 03759ned): ${e.message}` })),
  );
}

/** `inwoners` and `per100k` on the count and on every group; groepeerOp provincie is sorted by per100k. */
export const withRates = Effect.fn("rws.withRates")(function* (out: Counted, raw: AccidentFilter, f: AccidentFilter, groepeerOp: string | undefined): Effect.fn.Return<object, BronError, Upstream | MetaServices> {
  const plan = yield* regionPlan(raw, f, groepeerOp);
  const l = yield* lookup(plan, out.groepen ?? []);
  const used: Used = { nearest: new Set(), merged: new Set() };
  const rows = (out.groepen ?? []).map((g) => {
    const inwoners = inwonersOf(l, codeOf(plan, g.groep), yearsOf(plan, g.groep), used);
    return { groep: g.groep, aantal: g.aantal, inwoners, per100k: per100k(g.aantal, inwoners) };
  });
  // per year the rows carry the rate; a multi-year total over one population would read as a yearly rate
  const top: Record<string, unknown> = {};
  if (!plan.perYear) {
    const inwoners = inwonersOf(l, plan.top, plan.years, used);
    Object.assign(top, { inwoners, per100k: per100k(out.aantal ?? out.totaal ?? 0, inwoners) });
  }
  const lets = [...(out.let ?? []), ...notes(plan, f, used)];
  return {
    ...out,
    ...top,
    ...(out.groepen ? { groepen: groepeerOp === "provincie" ? byRate(rows) : rows } : {}),
    ...(l.pop ? { bronInwoners: `${l.pop.bron.join("; ")}, 1 januari of the accident year` } : {}),
    ...(l.fout ? { fout: l.fout } : {}),
    ...(lets.length ? { let: lets } : {}),
  };
});
