/**
 * tenderned_count: how many publications match, optionally per group. TenderNed has no facet endpoint, so each group
 * is one list request with `size=1` (its `totalElements` is the count), at most 12 groups, four at a time, cached an
 * hour. The groups that partition the whole set (years, months, niveau) give the total as their sum; for the rest one
 * more request counts the filters without grouping. typeOpdracht is not one of them: a publication can carry several
 * contract types (2025: W 3 620 + D 15 370 + L 6 924 = 25 914 against a total of 25 776).
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { daysInMonth, unitBounds } from "../../lib/dates.ts";
import { resolveBuyers, tooMany, type Resolved } from "./buyers.ts";
import { tnToday, type TnError } from "./client.ts";
import { BUYER_TYPES, CONTRACT_TYPES, labelOf, NATURES, NOTICE_TYPES, nutsVintages, PROCEDURES, REGIONS, SCOPES, type CodeTable } from "./codes.ts";
import { codesOf, cpvParam, filterEntries, MAX_BUYERS, MAX_CPV, rangeOf, regionCodes, type Entries, type Filters } from "./filters.ts";
import { coverageNotes, listPage, openNotes, withBuyers } from "./search.ts";

export const GROUP_BYS = ["jaar", "maand", "publicatieType", "procedure", "typeOpdracht", "niveau", "soortOpdrachtgever", "regio", "aard", "cpv", "opdrachtgever"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

export interface CountInput extends Filters {
  groupBy?: GroupBy | undefined;
}

const COUNT_TTL_S = 3_600;
export const MAX_GROUPS = 12;
const DEFAULT_YEARS = 10;
const DEFAULT_MONTHS = 12;
const MAX_MONTHS = 24;
const MAX_GROUP_BUYERS = 5;

interface Group {
  waarde: string;
  label: string;
  /** Entries that replace the grouped filter in this group's request. */
  entries: Entries;
}

interface Plan {
  /** Filters without the grouped one. */
  base: Entries;
  groups: Group[];
  /** The groups cover everything the filters match: the total is their sum. */
  partition: boolean;
  /** The caller named the grouped values: the total is the filters with those values as an OR. */
  named: boolean;
  notes: string[];
  buyers?: Resolved;
}

interface CodeKind {
  key: keyof Filters;
  api: string;
  table: CodeTable;
  /** Every publication has exactly one of the codes. */
  partition: boolean;
}

const CODE_KINDS: Readonly<Record<string, CodeKind>> = {
  publicatieType: { key: "publicatieType", api: "publicatieType", table: NOTICE_TYPES, partition: false },
  procedure: { key: "procedure", api: "procedure", table: PROCEDURES, partition: false },
  typeOpdracht: { key: "typeOpdracht", api: "typeOpdracht", table: CONTRACT_TYPES, partition: false },
  soortOpdrachtgever: { key: "soortOpdrachtgever", api: "typeAanbestedendeDienst", table: BUYER_TYPES, partition: false },
  aard: { key: "aard", api: "aardVanDeOpdracht", table: NATURES, partition: false },
};

/** The API ignores a VBE filter, but its AGO filter returns terminations (form EF29), and its REC also MAC rows. */
const TYPE_GROUPS_NOTE = "AGO also counts early terminations (VBE), and groups can overlap (REC also returns MAC rows)";
const AGO_NOTE = "AGO also counts early terminations (VBE): this is not a number of awards";

function without(f: Filters, ...keys: (keyof Filters)[]): Filters {
  const copy: Record<string, unknown> = { ...f };
  for (const k of keys) copy[k] = undefined;
  return copy as Filters;
}

function codeGroups(f: Filters, kind: CodeKind, ids: readonly string[]): Plan {
  const given = f[kind.key] as readonly string[] | undefined;
  const codes = given?.length ? codesOf(kind.table, given) : kind.table.rows.map((r) => r[0]);
  return {
    base: filterEntries(without(f, kind.key), ids),
    groups: codes.map((c) => ({ waarde: c, label: labelOf(kind.table, c), entries: [[kind.api, c]] })),
    partition: kind.partition && !given?.length,
    named: Boolean(given?.length),
    notes: kind.table === NOTICE_TYPES ? [TYPE_GROUPS_NOTE] : [],
  };
}

function scopeGroups(f: Filters, ids: readonly string[]): Plan {
  const codes = f.niveau === undefined ? SCOPES.rows.map((r) => r[0]) : codesOf(SCOPES, [f.niveau]);
  return {
    base: filterEntries(without(f, "niveau"), ids),
    groups: codes.map((c) => ({ waarde: c, label: labelOf(SCOPES, c), entries: [["nationaalOfEuropees", c]] })),
    partition: f.niveau === undefined,
    named: f.niveau !== undefined,
    notes: [],
  };
}

function regionGroups(f: Filters, ids: readonly string[]): Plan {
  // one group per present code; its request also asks for the code it replaced
  const codes = f.regio?.length ? [...new Set(f.regio.map((r) => regionCodes(r)[0] as string))] : REGIONS.rows.map((r) => r[0]);
  return {
    base: filterEntries(without(f, "regio"), ids),
    groups: codes.map((c) => ({ waarde: c, label: labelOf(REGIONS, c), entries: nutsVintages(c).map((code): [string, string] => ["nutsCodes", code]) })),
    partition: false,
    named: Boolean(f.regio?.length),
    notes: ["regio is the place of performance, not the buyer's seat; a publication can name several places, so the groups can overlap"],
  };
}

function cpvGroups(f: Filters, ids: readonly string[]): Plan {
  const list = f.cpv ?? [];
  if (list.length < 2 || list.length > MAX_CPV) throw inputError(`groupBy cpv needs 2 to ${MAX_CPV} cpv codes`, "Name the CPV codes to compare in cpv; TenderNed has no list of codes per count.");
  return {
    base: filterEntries(without(f, "cpv"), ids),
    groups: list.map((c) => ({ waarde: c, label: c, entries: [["cpvCodes", cpvParam(c)]] })),
    partition: false,
    named: true,
    notes: ["cpv includes sub-codes, so groups with nested codes overlap"],
  };
}

function futureVan(): ToolInputError {
  return inputError("van is in the future", "Give a van that is not after today, or add a tot.");
}

/** Year of a YYYY-MM-DD. */
function yearOf(d: string): number {
  return Number(d.slice(0, 4));
}

function yearGroups(f: Filters, today: string, ids: readonly string[]): Plan {
  const given = rangeOf(f.van, f.tot, "van", "tot");
  const last = given.tot ?? `${yearOf(today)}-12-31`;
  if (given.tot === undefined && given.van !== undefined && given.van > today) throw futureVan();
  const first = given.van ?? `${yearOf(last) - (DEFAULT_YEARS - 1)}-01-01`;
  const n = yearOf(last) - yearOf(first) + 1;
  if (n > MAX_GROUPS) throw inputError(`${n} years is more than ${MAX_GROUPS} groups`, "Narrow van/tot to at most 12 years, or count a longer span in several calls.");
  if (first > last) throw inputError("van is after tot", "Give van before tot.");
  const groups = Array.from({ length: n }, (_, i): Group => {
    const y = yearOf(first) + i;
    const from = `${y}-01-01` < first ? first : `${y}-01-01`;
    const to = `${y}-12-31` > last ? last : `${y}-12-31`;
    return { waarde: String(y), label: String(y), entries: [["publicatieDatumVanaf", from], ["publicatieDatumTot", to]] };
  });
  return { base: filterEntries(without(f, "van", "tot"), ids), groups, partition: true, named: false, notes: periodNotes(f, first, last) };
}

/** What the groups cover when the caller left van or tot out, and the coverage caveat. */
function periodNotes(f: Filters, first: string, last: string): string[] {
  return [...(f.van === undefined || f.tot === undefined ? [`groups cover ${first} to ${last}`] : []), ...coverageNotes(first)];
}

/** `YYYY-MM` strings from `first` to `last` (both dates), at most `max + 1`. */
function monthsOf(first: string, last: string, max: number): string[] {
  const out: string[] = [];
  let y = yearOf(first);
  let m = Number(first.slice(5, 7));
  const end = last.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key > end || out.length > max) return out;
    out.push(key);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
}

function monthRange(f: Filters, today: string): { first: string; last: string } {
  const given = rangeOf(f.van, f.tot, "van", "tot");
  const last = given.tot ?? `${today.slice(0, 7)}-${String(daysInMonth(yearOf(today), Number(today.slice(5, 7)))).padStart(2, "0")}`;
  if (given.van) return { first: given.van, last };
  const idx = yearOf(last) * 12 + Number(last.slice(5, 7)) - 1 - (DEFAULT_MONTHS - 1);
  return { first: `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}-01`, last };
}

function monthGroups(f: Filters, today: string, ids: readonly string[]): Plan {
  const { first, last } = monthRange(f, today);
  if (f.tot === undefined && f.van !== undefined && first > today) throw futureVan();
  if (first > last) throw inputError("van is after tot", "Give van before tot.");
  const months = monthsOf(first, last, MAX_MONTHS);
  if (months.length > MAX_MONTHS) throw inputError(`the period is more than ${MAX_MONTHS} months`, "groupBy maand takes at most 24 months; use jaar for longer spans.");
  const groups = months.map((mo): Group => {
    const b = unitBounds(mo, "van");
    return { waarde: mo, label: mo, entries: [["publicatieDatumVanaf", b.van < first ? first : b.van], ["publicatieDatumTot", b.tot > last ? last : b.tot]] };
  });
  return { base: filterEntries(without(f, "van", "tot"), ids), groups, partition: true, named: false, notes: periodNotes(f, first, last) };
}

/** A group of one buyer is labelled with its name; one that ORs several buyers says so (the first name would mislead). */
function buyerLabel(given: string, buyers: readonly { naam: string | null }[]): string {
  if (buyers.length > 1) return `${given} (${buyers.length} buyers)`;
  return buyers[0]?.naam ?? given;
}

const buyerGroups = Effect.fn("tenderned.buyerGroups")(function* (f: Filters): Effect.fn.Return<Plan, TnError, Upstream | Cache> {
  const names = f.opdrachtgever ?? [];
  if (names.length < 2 || names.length > MAX_GROUP_BUYERS) return yield* Effect.fail(inputError(`groupBy opdrachtgever needs 2 to ${MAX_GROUP_BUYERS} opdrachtgever values`, "Name the buyers to compare; tenderned_buyers finds names and ids."));
  const base = yield* fromPure(() => filterEntries(without(f, "opdrachtgever")));
  const resolved = yield* Effect.forEach(names, (n) => resolveBuyers([n]), { concurrency: 4 });
  const all: Resolved = { buyers: resolved.flatMap((r) => r.buyers), notes: resolved.flatMap((r) => r.notes) };
  const unique = new Set(all.buyers.map((b) => b.id));
  if (unique.size > MAX_BUYERS) return yield* tooMany(unique.size);
  const groups = names.map((n, i): Group => ({ waarde: n, label: buyerLabel(n, resolved[i]?.buyers ?? []), entries: (resolved[i]?.buyers ?? []).map((b): [string, string] => ["aanbestedendeDienstId", b.id]) }));
  return { base, groups, partition: false, named: true, notes: [], buyers: all };
});

/**
 * The plan for a grouping; ToolInputError for bad input. The pure plan and the filters are checked first, so bad input
 * costs no request; buyer names in `opdrachtgever` are resolved after that and the plan is built again with their ids.
 */
const planOf = Effect.fn("tenderned.countPlan")(function* (f: Filters, by: GroupBy): Effect.fn.Return<Plan, TnError, Upstream | Cache> {
  const today = yield* tnToday();
  if (by === "opdrachtgever") return yield* buyerGroups(f);
  const checked = yield* fromPure(() => {
    filterEntries(f);
    return planPure(f, by, today, []);
  });
  if (!f.opdrachtgever?.length) return checked;
  const buyers = yield* resolveBuyers(f.opdrachtgever);
  const plan = yield* fromPure(() => planPure(f, by, today, buyers.buyers.map((b) => b.id)));
  return { ...plan, buyers };
});

function planPure(f: Filters, by: GroupBy, today: string, ids: readonly string[]): Plan {
  if (by === "jaar") return yearGroups(f, today, ids);
  if (by === "maand") return monthGroups(f, today, ids);
  if (by === "niveau") return scopeGroups(f, ids);
  if (by === "regio") return regionGroups(f, ids);
  if (by === "cpv") return cpvGroups(f, ids);
  const kind = CODE_KINDS[by];
  if (!kind) throw inputError(`groupBy "${by}" is not known`, `Use one of: ${GROUP_BYS.join(", ")}.`);
  return codeGroups(f, kind, ids);
}

const countOf = Effect.fn("tenderned.count1")(function* (entries: Entries): Effect.fn.Return<number, TnError, Upstream | Cache> {
  const page = yield* listPage(entries, 0, 1, entries.some((e) => e[0] === "aanbestedendeDienstId"), COUNT_TTL_S);
  return page.totalElements ?? 0;
});

function singleNotes(f: Filters): string[] {
  const awards = codesOf(NOTICE_TYPES, f.publicatieType).includes("AGO") ? [AGO_NOTE] : [];
  return [...awards, ...coverageNotes(rangeOf(f.van, undefined, "van", "tot").van)];
}

const countPlain = Effect.fn("tenderned.countPlain")(function* (f: Filters): Effect.fn.Return<unknown, TnError, Upstream | Cache> {
  const { entries, resolved } = yield* withBuyers(f);
  const notes = [...openNotes(f.open), ...singleNotes(f), ...(resolved?.notes ?? [])];
  return { totaal: yield* countOf(entries), ...(resolved ? { opdrachtgevers: resolved.buyers } : {}), ...(notes.length ? { notes } : {}) };
});

export const tnCount = Effect.fn("tenderned.count")(function* (input: CountInput): Effect.fn.Return<unknown, TnError, Upstream | Cache> {
  if (input.groupBy === undefined) return yield* countPlain(input);
  const plan = yield* planOf(input, input.groupBy);
  const counts = yield* Effect.forEach(plan.groups, (g) => countOf([...plan.base, ...g.entries]), { concurrency: 4 });
  const sum = counts.reduce((a, b) => a + b, 0);
  const totaal = plan.partition ? sum : yield* countOf(totalEntries(plan));
  const notes = [...openNotes(input.open), ...plan.notes, ...(plan.buyers?.notes ?? [])];
  return {
    totaal,
    groupBy: input.groupBy,
    groepen: plan.groups.map((g, i) => ({ waarde: g.waarde, label: g.label, aantal: counts[i] ?? 0 })),
    ...(plan.buyers ? { opdrachtgevers: plan.buyers.buyers } : {}),
    ...(notes.length ? { notes } : {}),
  };
});

/** The filters without grouping: the base, plus the grouped values as an OR when the caller named them. */
function totalEntries(plan: Plan): Entries {
  if (!plan.named) return plan.base;
  const seen = new Set<string>();
  const out: Entries = [...plan.base];
  for (const g of plan.groups) {
    for (const e of g.entries) {
      const key = `${e[0]}=${e[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}
