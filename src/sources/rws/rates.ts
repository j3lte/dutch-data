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
import { type MetaServices, type Population, populationOf } from "../cbs/lib.ts";
import { type AccidentFilter, gemeenteOf, LAST_YEAR } from "./bron.ts";

type BronError = ToolInputError | UpstreamError | SourceUnavailable;

/** BRON's provincie names (Friesland, not Fryslân) onto the CBS codes of 03759ned. */
export const PROVINCIE_CODES = Object.fromEntries(PROVINCIES.map((p, i) => [p, `PV${20 + i}`])) as Record<Provincie, string>;

const NO_REGION_HINT = "Add a gemeente or provincie filter, or use groepeerOp provincie.";

/** perInwoners needs a region with a population; refused before any request. */
export function checkRateRegion(f: AccidentFilter, groepeerOp: string | undefined): void {
  if (f.gemeente === undefined && f.provincie === undefined && groepeerOp !== "provincie")
    throw inputError("perInwoners needs a region to divide by", NO_REGION_HINT);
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
  /** The filter's region code (null: unknown gemeente); undefined: per group (groepeerOp provincie). */
  region: string | null | undefined;
  years: number[];
  perYear: boolean;
}

function codeOf(plan: RatePlan, groep: string): string | null {
  if (plan.region !== undefined) return plan.region;
  return PROVINCIE_CODES[groep as Provincie] ?? null;
}

function yearsOf(plan: RatePlan, groep: string): number[] {
  return plan.perYear ? [Number(groep)] : plan.years;
}

/** Mean 1 January population over `years` (one year: that year's); null when one is missing. */
function inwonersOf(pop: Population | undefined, code: string | null, years: readonly number[], used: Set<string>): number | null {
  if (!pop || !code) return null;
  let sum = 0;
  // a handful of years (2022-2024)
  for (const y of years) {
    const v = pop.get(code, y);
    if (v == null) return null;
    const at = pop.year(code, y);
    if (at !== null && at !== y) used.add(`${code} ${y}→${at}`);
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

function notes(plan: RatePlan, f: AccidentFilter, used: Set<string>, unknown: string | undefined): string[] {
  const out: string[] = [];
  if (unknown) out.push(`No CBS code for gemeente '${unknown}' (PDOK): inwoners null.`);
  if (used.size)
    out.push(`inwoners from the nearest year with data (${[...used].join(", ")}): BRON files accidents under today's gemeente, which may not have existed yet in the accident year.`);
  if (!plan.perYear && plan.years.length > 1)
    out.push(`per100k counts the whole range ${f.jaar}-${f.jaarTot}, divided by the mean of its years' inwoners (not per year).`);
  return out;
}

const regionPlan = Effect.fn("rws.ratePlan")(function* (raw: AccidentFilter, f: AccidentFilter, groepeerOp: string | undefined): Effect.fn.Return<RatePlan & { unknown?: string }, BronError, Upstream> {
  const from = f.jaar ?? LAST_YEAR;
  const years = Array.from({ length: (f.jaarTot ?? from) - from + 1 }, (_, i) => from + i);
  const base = { years, perYear: groepeerOp === "jaar" };
  if (raw.gemeente !== undefined) {
    const g = yield* gemeenteOf(raw.gemeente);
    return g.code ? { ...base, region: g.code } : { ...base, region: null, unknown: g.naam };
  }
  if (f.provincie !== undefined) return { ...base, region: PROVINCIE_CODES[f.provincie as Provincie] ?? null };
  return { ...base, region: undefined };
});

/** The population of every region and year the rows need; a failure becomes a `fout`, not a failed call. */
function lookup(plan: RatePlan, groepen: readonly { groep: string }[]): Effect.Effect<Population | string, never, MetaServices> {
  const codes = new Set<string>();
  const c = codeOf(plan, "");
  if (c) codes.add(c);
  if (plan.region === undefined) for (const g of groepen) codes.add(codeOf(plan, g.groep) ?? "");
  codes.delete("");
  const years = plan.perYear ? groepen.map((g) => Number(g.groep)) : plan.years;
  if (!codes.size) return Effect.succeed("");
  return populationOf([...codes], years).pipe(Effect.catch((e) => Effect.succeed(`inwoners unavailable (CBS 03759ned): ${e.message}`)));
}

/** `inwoners` and `per100k` on the count and on every group; groepeerOp provincie is sorted by per100k. */
export const withRates = Effect.fn("rws.withRates")(function* (out: Counted, raw: AccidentFilter, f: AccidentFilter, groepeerOp: string | undefined): Effect.fn.Return<object, BronError, Upstream | MetaServices> {
  const plan = yield* regionPlan(raw, f, groepeerOp);
  const got = yield* lookup(plan, out.groepen ?? []);
  const pop = typeof got === "string" ? undefined : got;
  const used = new Set<string>();
  const rows = (out.groepen ?? []).map((g) => {
    const inwoners = inwonersOf(pop, codeOf(plan, g.groep), yearsOf(plan, g.groep), used);
    return { groep: g.groep, aantal: g.aantal, inwoners, per100k: per100k(g.aantal, inwoners) };
  });
  const top: Record<string, unknown> = {};
  if (plan.region !== undefined) {
    top.inwoners = inwonersOf(pop, plan.region, plan.years, used);
    top.per100k = per100k(out.aantal ?? out.totaal ?? 0, top.inwoners as number | null);
  }
  const lets = [...(out.let ?? []), ...notes(plan, f, used, plan.unknown)];
  return {
    ...out,
    ...top,
    ...(out.groepen ? { groepen: groepeerOp === "provincie" ? byRate(rows) : rows } : {}),
    ...(pop ? { bronInwoners: `${pop.bron.join("; ")}, 1 januari of the accident year` } : {}),
    ...(typeof got === "string" && got ? { fout: got } : {}),
    ...(lets.length ? { let: lets } : {}),
  };
});
