/**
 * Inhabitants for politie per-1000 rates: the cbs population lookup (src/sources/cbs/population.ts), with each
 * politie-eenheid (RE), provincie and landsdeel summed from its member gemeenten. The police tables file every year under today's gemeenten,
 * 03759ned counts each year in that year's borders: before a herindeling the gemeenten of then are summed. A split
 * gemeente can't be summed, so its receivers take the first year in today's borders. `bron` says both.
 */
import { Effect } from "effect";
import { herindelingenByCode, populationOf, type Herindeling, type Population } from "../cbs/lib.ts";
import { pushTo } from "../../lib/multimap.ts";
import type { PolFn } from "./client.ts";
import { hierarchy } from "./regions.ts";

type ByCode = Readonly<Record<string, Herindeling[]>>;

/** 47013NED files these in today's borders, 03759ned in each year's own: summed over their gemeenten. */
const SUMMED = /^(RE|PV|LD)/;

/** Member gemeenten per politie-eenheid, provincie and landsdeel code. */
const summedMembers = Effect.fn("politie.summedMembers")(function* (codes: readonly string[]): PolFn<Map<string, string[]>> {
  const summed = codes.filter((c) => SUMMED.test(c));
  const out = new Map<string, string[]>();
  if (!summed.length) return out;
  const h = yield* hierarchy();
  for (const c of summed) out.set(c, h.members.get(c) ?? []);
  return out;
});

/** `predecessor date` of every gemeente that went to more than one receiver on that date. */
function splits(her: ByCode): Set<string> {
  const receivers = new Map<string, string[]>();
  for (const [code, hs] of Object.entries(her))
    for (const h of hs) for (const p of h.codes) if (p !== code) pushTo(receivers, `${p} ${h.datum}`, code);
  return new Set([...receivers].filter(([, r]) => r.length > 1).map(([k]) => k));
}

/** The gemeenten whose 1 January `year` population adds up to `codes` in today's borders. */
interface Part {
  codes: string[];
  year: number;
  /** Set when a split moved the year from the asked one. */
  split: boolean;
}

/** The first 1 January on or after `datum`. */
function januaryFrom(datum: string): number {
  const y = Number(datum.slice(0, 4));
  return datum.endsWith("-01-01") ? y : y + 1;
}

/** The gemeenten that `code` consisted of on 1 January `year`; `split` collects the year a split forces. */
function predecessors(her: ByCode, split: ReadonlySet<string>, code: string, year: number, before: string, found: { codes: string[]; split: number }): void {
  const after = (her[code] ?? []).filter((h) => h.datum > `${year}-01-01` && h.datum < before);
  // "Ontstaan" leaves the gemeente itself out: it did not exist yet
  if (after.every((h) => h.codes.includes(code))) found.codes.push(code);
  // a handful of herindelingen per gemeente, each of a few gemeenten
  for (const h of after)
    for (const p of h.codes) {
      if (p === code) continue;
      if (split.has(`${p} ${h.datum}`)) found.split = Math.max(found.split, januaryFrom(h.datum));
      else predecessors(her, split, p, year, h.datum, found);
    }
}

function partOf(her: ByCode, split: ReadonlySet<string>, code: string, year: number): Part {
  const found = { codes: [] as string[], split: 0 };
  predecessors(her, split, code, year, "9999", found);
  if (found.split <= year) return { codes: [...new Set(found.codes)], year, split: false };
  return { ...partOf(her, split, code, found.split), split: true };
}

/** Most gemeenten a note names. */
const MAX_NAMED = 5;

/** `2018-2021` for a run of years, else the list. */
function yearsText(years: readonly number[]): string {
  const s = [...years].sort((a, b) => a - b);
  const first = s[0] as number;
  const last = s[s.length - 1] as number;
  return s.length > 2 && last - first === s.length - 1 ? `${first}-${last}` : s.join(",");
}

/** `head: text years; …`, the first few gemeenten by name. */
function note(head: string, years: ReadonlyMap<string, number[]>): string[] {
  if (!years.size) return [];
  const named = [...years].slice(0, MAX_NAMED).map(([k, ys]) => k.replace("#", yearsText(ys)));
  if (years.size > MAX_NAMED) named.push(`… nog ${years.size - MAX_NAMED}`);
  return [`${head}: ${named.join("; ")}`];
}

interface Notes {
  summed: Map<string, number[]>;
  split: Map<string, number[]>;
  other: Map<string, number[]>;
}

/** What to say about one gemeente and year: summed predecessors, a split, or a year the table lacks. */
function noteOf(n: Notes, code: string, year: number, part: Part, pop: Population): void {
  if (part.split) pushTo(n.split, `${code} #→${part.year}`, year);
  else if (part.codes.length > 1 || part.codes[0] !== code) pushTo(n.summed, `${code} # = ${part.codes.join(" + ")}`, year);
  for (const c of part.codes) {
    const used = pop.year(c, part.year);
    if (used !== null && used !== part.year) pushTo(n.other, `${c} ${part.year}→#`, used);
  }
}

/** The lookup in today's borders over what was fetched for every part. */
function todaysBorders(pop: Population, parts: ReadonlyMap<string, Part>, members: ReadonlyMap<string, readonly string[]>): Pick<Population, "get" | "year"> {
  function sum(codes: readonly string[], of: (c: string) => number | null): number | null {
    let total = 0;
    for (const c of codes) {
      const v = of(c);
      if (v == null) return null;
      total += v;
    }
    return codes.length ? total : null;
  }
  function get(code: string, year: number): number | null {
    const ms = members.get(code);
    if (ms) return sum(ms, (c) => get(c, year));
    const part = parts.get(`${code} ${year}`);
    return part ? sum(part.codes, (c) => pop.get(c, part.year)) : pop.get(code, year);
  }
  function yearOf(code: string, year: number): number | null {
    if (members.has(code)) return null;
    const part = parts.get(`${code} ${year}`);
    return part ? pop.year(part.codes[0] ?? code, part.year) : pop.year(code, year);
  }
  return { get, year: yearOf };
}

/** Population per code and year, in today's borders; `prefix` (GM, BU0363, …) asks for a whole level in one call. */
export const population = Effect.fn("politie.population")(function* (codes: readonly string[], years: readonly number[], prefix?: string): PolFn<Population> {
  const members = yield* summedMembers(codes);
  const gms = [...new Set([...codes, ...[...members.values()].flat()])].filter((c) => c.startsWith("GM"));
  const her: ByCode = gms.length ? yield* herindelingenByCode() : {};
  const split = splits(her);
  const parts = new Map<string, Part>();
  // gemeenten × years: a few thousand at most
  for (const c of gms) for (const y of years) parts.set(`${c} ${y}`, partOf(her, split, c, y));
  const askedCodes = new Set(codes.filter((c) => !c.startsWith("GM") && !members.has(c)));
  const askedYears = new Set(years);
  // each gemeente only for the years it is summed in: after it ended there is no figure to look for
  const needed = new Map<string, Set<number>>();
  for (const p of parts.values()) {
    for (const c of p.codes) {
      askedCodes.add(c);
      needed.set(c, (needed.get(c) ?? new Set()).add(p.year));
    }
    askedYears.add(p.year);
  }
  // a level request for provincies or landsdelen would leave the gemeenten to sum out
  const pop = yield* populationOf([...askedCodes], [...askedYears], members.size ? undefined : prefix, undefined, needed);
  const notes: Notes = { summed: new Map(), split: new Map(), other: new Map() };
  for (const [key, part] of parts) {
    const [code = "", year] = key.split(" ");
    noteOf(notes, code, Number(year), part, pop);
  }
  const bron = [
    ...pop.bron,
    ...note("politiecijfers volgen de huidige grenzen: inwoners opgeteld over de gemeenten van vóór de herindeling", notes.summed),
    ...note("een gesplitste gemeente is niet op te tellen: inwoners van het eerste jaar in de huidige grenzen", notes.split),
    ...note("geen inwoners voor dat jaar, ander jaar gebruikt", notes.other),
  ];
  return { ...todaysBorders(pop, parts, members), bron };
});
