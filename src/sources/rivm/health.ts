/**
 * "Gezondheid per wijk en buurt" (RIVM): percentages per gemeente, wijk and buurt. They are model estimates from the
 * Gezondheidsmonitor, not counts, with a 95 % interval.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { lit, type RawRow } from "../../lib/odata.ts";
import { slug } from "../../lib/text.ts";
import { areaHead, areasByCode, COUNTRY, DIM, gemeenteByName, gemeenten, NL_CODE, padKey, resolveAreas, withParents, type Area } from "./areas.ts";
import { broken, type Rule } from "./checks.ts";
import { anyKey, codes, columns, dataRows, num, text, type Column, type RivmFn } from "./client.ts";
import { edition, type Edition } from "./edition.ts";
import { matchOne } from "./match.ts";
import { ALIASES, BY_THEME, NEAR, THEMES, type Theme } from "./measures.ts";
import { periodKeys, periodLabel, pickPeriod } from "./periods.ts";
import { rank, tieNote } from "./rank.ts";

export const AGES = { "18+": "20300", "18-65": "53115", "65+": "80200" } as const;
export type Age = keyof typeof AGES;
const DEFAULT_AGE: Age = "18+";
/** Order in which an age with figures is picked when the question names none. */
const AGE_ORDER: readonly Age[] = ["18+", "18-65", "65+"];

const VALUE = "MW00000";
const MARGINS = { "": VALUE, _laag: "MOG0095", _hoog: "MBG0095" } as const;
const NOT_MEASURES = /^(Gemeentenaam|Soort regio|Codering)$/;

export const NOTE_MODEL =
  "Modelschatting van RIVM op basis van de Gezondheidsmonitor (geen telling), in %. Overlappen de 95%-intervallen van twee gebieden, zeg dan niet dat ze verschillen. null = niet gepubliceerd, niet 0. Tel of middel geen percentages over gebieden.";
const NOTE_TREND = "2012 en 2016 zijn ook 18+: de monitor vroeg toen 19-jarigen en ouder, RIVM schatte de 18-jarigen bij. 2022 was de Corona Gezondheidsmonitor.";
const NOTE_OTHER_AGE = "Niet gepubliceerd voor 18+: getoond voor de leeftijd tussen haakjes.";
const NOTE_NO_INTERVAL = "Zonder betrouwbaarheidsinterval: vergelijk buren in de lijst met gebied en marges.";

export interface HealthInput {
  gebied?: string;
  maat?: string;
  thema?: Theme;
  jaar?: number;
  trend: boolean;
  ranglijst?: "gemeenten" | "wijken" | "buurten";
  binnen?: string;
  leeftijd?: Age;
  marges: boolean;
  top: number;
  volgorde: "hoog" | "laag";
}

interface Measure {
  key: string;
  title: string;
  thema?: Theme;
}

function themeOf(title: string): Theme | undefined {
  return THEMES.find((t) => BY_THEME[t].some((e) => e.title === title));
}

function measureList(all: readonly Column[]): Measure[] {
  return all.filter((c) => !NOT_MEASURES.test(c.title)).map((c) => ({ key: c.key, title: c.title, ...(themeOf(c.title) ? { thema: themeOf(c.title) as Theme } : {}) }));
}

/** The measures a profile shows: the named one, a theme, or the core of every theme. */
function selectMeasures(all: readonly Measure[], input: HealthInput): Measure[] | ToolInputError {
  if (input.maat) {
    const one = matchOne("maat", all.map((m) => ({ ...m, key: slug(m.title) })), input.maat, ALIASES, NEAR);
    if (!("title" in one)) return one;
    return all.filter((m) => m.title === one.title);
  }
  const byTitle = new Map(all.map((m) => [m.title, m]));
  const themes = input.thema ? [input.thema] : THEMES;
  return themes
    .flatMap((t) => BY_THEME[t].filter((e) => input.thema !== undefined || e.core))
    .flatMap((e) => byTitle.get(e.title) ?? []);
}

function baseFilter(period: string | undefined, margins: boolean): string[] {
  const marge = margins ? anyKey("Marges", Object.values(MARGINS)) : `Marges eq ${lit(VALUE)}`;
  return [marge, ...(period ? [`Perioden eq ${lit(period)}`] : [])];
}

/** The ages for which these rows have a figure in `column`. */
function agesWith(rows: readonly RawRow[], column: string): Age[] {
  const have = new Set(rows.filter((r) => num(r[column]) !== null).map((r) => text(r.Leeftijd)));
  return AGE_ORDER.filter((a) => have.has(AGES[a]));
}

/** The age to show: the one asked for, else 18+, else the first that is published at all. */
function ageFor(published: readonly Age[], wanted: Age | undefined): Age {
  if (wanted) return wanted;
  return published.includes(DEFAULT_AGE) ? DEFAULT_AGE : (published[0] ?? DEFAULT_AGE);
}

function titled(title: string, age: Age, wanted: Age | undefined): string {
  return age === (wanted ?? DEFAULT_AGE) ? title : `${title} (${age})`;
}

/** Rows by "code|marge|period|age"; a dimension the request fixed is not selected and takes the given value. */
function index(rows: readonly RawRow[], period: string): Map<string, RawRow> {
  const m = new Map<string, RawRow>();
  for (const r of rows) m.set(`${text(r[DIM])}|${text(r.Marges) || VALUE}|${text(r.Perioden) || period}|${text(r.Leeftijd)}`, r);
  return m;
}

interface Table {
  by: Map<string, RawRow>;
  areas: readonly Area[];
  margins: boolean;
}

/** The cells of one row: a column per area code, plus _laag/_hoog with intervals. */
function cells(t: Table, column: string, period: string, age: Age): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const a of t.areas)
    for (const [suffix, marge] of Object.entries(MARGINS)) {
      if (suffix && !t.margins) continue;
      out[`${a.code}${suffix}`] = num(t.by.get(`${a.code}|${t.margins ? marge : VALUE}|${period}|${AGES[age]}`)?.[column]);
    }
  return out;
}

function hasFigure(row: Record<string, unknown>): boolean {
  return Object.values(row).some((v) => typeof v === "number");
}

interface Ctx {
  ed: Edition;
  measures: Measure[];
  periods: string[];
  gms: Area[];
}

const context = Effect.fn("rivm.healthContext")(function* (): RivmFn<Ctx> {
  const ed = yield* edition("health");
  const [all, periodCodes, gms] = yield* Effect.all([columns(ed.id), codes(ed.id, "Perioden"), gemeenten(ed.id)], { concurrency: 3 });
  return { ed, measures: measureList(all), periods: periodKeys(periodCodes, "year"), gms };
});

function head(ed: Edition, age: Age): Record<string, unknown> {
  return { tabel: ed.id, ...(ed.indeling ? { indeling: ed.indeling } : {}), leeftijd: age, let_op: NOTE_MODEL };
}

function trendAnswer(ctx: Ctx, input: HealthInput, t: Table, m: Measure, published: readonly Age[]): Record<string, unknown> {
  const age = ageFor(published, input.leeftijd);
  const reeks = ctx.periods.map((p) => ({ jaar: periodLabel(p), ...cells(t, m.key, p, age) })).filter(hasFigure);
  const none = !reeks.length && published.length ? { niet_gepubliceerd: [`${m.title} (wel voor ${published.join(", ")})`] } : {};
  const other = age !== (input.leeftijd ?? DEFAULT_AGE);
  return { ...(other ? { leeftijd: age } : {}), maat: titled(m.title, age, input.leeftijd), reeks, ...none, toelichting: other ? `${NOTE_TREND} ${NOTE_OTHER_AGE}` : NOTE_TREND };
}

interface Row {
  cells: Record<string, unknown>;
  missing: string;
  age: Age;
  other: boolean;
}

function profileRow(input: HealthInput, t: Table, m: Measure, published: readonly Age[], period: string): Row {
  const age = ageFor(published, input.leeftijd);
  const elsewhere = published.filter((a) => a !== age);
  return {
    cells: { ...(m.thema ? { thema: m.thema } : {}), maat: titled(m.title, age, input.leeftijd), ...cells(t, m.key, period, age) },
    missing: elsewhere.length ? `${m.title} (wel voor ${elsewhere.join(", ")})` : m.title,
    age,
    other: age !== (input.leeftijd ?? DEFAULT_AGE),
  };
}

/** The head's age when every row shown is for one other age. */
function onlyAge(shown: readonly Row[]): { leeftijd?: Age } {
  const age = shown[0]?.age;
  return age && shown.every((r) => r.other && r.age === age) ? { leeftijd: age } : {};
}

function profileAnswer(input: HealthInput, t: Table, picked: readonly Measure[], rows: readonly RawRow[], period: string): Record<string, unknown> {
  const all = picked.map((m) => profileRow(input, t, m, agesWith(rows, m.key), period));
  const shown = all.filter((r) => hasFigure(r.cells));
  const missing = all.filter((r) => !hasFigure(r.cells)).map((r) => r.missing);
  return {
    ...onlyAge(shown),
    jaar: periodLabel(period),
    cijfers: shown.map((r) => r.cells),
    ...(missing.length ? { niet_gepubliceerd: missing } : {}),
    ...(shown.some((r) => r.other) ? { toelichting: NOTE_OTHER_AGE } : {}),
  };
}

/** Profile or trend of up to five areas: one data request, with every age so a one-age measure is not "missing". */
const profile = Effect.fn("rivm.healthProfile")(function* (ctx: Ctx, input: HealthInput): RivmFn<unknown> {
  const picked = selectMeasures(ctx.measures, input);
  if (!Array.isArray(picked)) return yield* picked;
  const period = pickPeriod(ctx.periods, input.jaar);
  if (typeof period !== "string") return yield* period;
  const areas = yield* withParents(ctx.ed.id, yield* resolveAreas(ctx.ed.id, input.gebied, ctx.gms), ctx.gms);
  const dims = ["Leeftijd", ...(input.trend ? ["Perioden"] : []), ...(input.marges ? ["Marges"] : [])];
  const filter = [anyKey(DIM, areas.map((a) => padKey(a.code))), ...baseFilter(input.trend ? undefined : period, input.marges)].join(" and ");
  const rows = yield* dataRows(ctx.ed.id, filter, [DIM, ...dims, ...picked.map((m) => m.key)]);
  const t: Table = { by: index(rows, period), areas, margins: input.marges };
  const m = picked[0] as Measure;
  const published = agesWith(rows, m.key);
  const body = input.trend ? trendAnswer(ctx, input, t, m, published) : profileAnswer(input, t, picked, rows, period);
  return { ...head(ctx.ed, input.leeftijd ?? DEFAULT_AGE), ...areaHead(areas), ...body };
});

interface Scope {
  prefix: string;
  gm?: Area;
}

const rankScope = Effect.fn("rivm.rankScope")(function* (ctx: Ctx, input: HealthInput): RivmFn<Scope> {
  const level = input.ranglijst as "gemeenten" | "wijken" | "buurten";
  if (level === "gemeenten") return { prefix: "GM" };
  const p = level === "wijken" ? "WK" : "BU";
  if (input.binnen) {
    const code = input.binnen.toUpperCase();
    const gm = ctx.gms.find((g) => g.code === code) ?? (yield* gemeenteByName(ctx.gms, input.binnen));
    return { prefix: `${p}${gm.code.slice(2)}`, gm };
  }
  if (level === "buurten") return yield* inputError("ranking all 14 000 buurten is too large", "Pass binnen (a gemeente), or rank wijken.");
  return { prefix: p };
});

/** Every wijk or buurt title of one gemeente. */
const scopeNames = Effect.fn("rivm.scopeNames")(function* (ctx: Ctx, scope: Scope): RivmFn<Map<string, string>> {
  const list = yield* codes(ctx.ed.id, DIM, `startswith(Key,'${scope.prefix}')`);
  return new Map(list.map((c) => [c.key.trim(), c.title]));
});

/** Titles of the ranked areas: the gemeente list, one gemeente's wijken/buurten, or just the codes shown. */
const rankNames = Effect.fn("rivm.rankNames")(function* (ctx: Ctx, scope: Scope, wanted: readonly string[]): RivmFn<Map<string, string>> {
  if (scope.prefix === "GM") return new Map(ctx.gms.map((g) => [g.code, g.naam]));
  return new Map((yield* areasByCode(ctx.ed.id, wanted, ctx.gms)).map((a) => [a.code, a.naam]));
});

interface Wanted {
  m: Measure;
  period: string;
  scope: Scope;
}

const rankRows = Effect.fn("rivm.rankRows")(function* (ctx: Ctx, w: Wanted, age: Age, input: HealthInput): RivmFn<ReturnType<typeof rank>> {
  const filter = [`startswith(${DIM},${lit(w.scope.prefix)})`, `Leeftijd eq ${lit(AGES[age])}`, ...baseFilter(w.period, false)].join(" and ");
  const rows = yield* dataRows(ctx.ed.id, filter, [DIM, w.m.key]);
  return rank(rows.map((x) => ({ code: text(x[DIM]), value: num(x[w.m.key]) })), input.top, input.volgorde === "hoog");
});

/** Nothing to rank: the ages for which Nederland has a figure tell whether the measure is for another age. */
const otherAges = Effect.fn("rivm.otherAges")(function* (ctx: Ctx, w: Wanted): RivmFn<Age[]> {
  const filter = [`${DIM} eq ${lit(padKey(NL_CODE))}`, ...baseFilter(w.period, false)].join(" and ");
  return agesWith(yield* dataRows(ctx.ed.id, filter, ["Leeftijd", w.m.key]), w.m.key);
});

interface Ranked {
  age: Age;
  r: ReturnType<typeof rank>;
  note?: string;
}

const rankAge = Effect.fn("rivm.rankAge")(function* (ctx: Ctx, w: Wanted, input: HealthInput): RivmFn<Ranked> {
  const age = input.leeftijd ?? DEFAULT_AGE;
  const r = yield* rankRows(ctx, w, age, input);
  if (r.top.length) return { age, r };
  const others = (yield* otherAges(ctx, w)).filter((a) => a !== age);
  const other = others[0];
  if (!other) return { age, r };
  if (input.leeftijd) return { age, r, note: `Niet gepubliceerd voor ${age}, wel voor ${others.join(", ")}.` };
  return { age: other, r: yield* rankRows(ctx, w, other, input), note: NOTE_OTHER_AGE };
});

const ranking = Effect.fn("rivm.healthRanking")(function* (ctx: Ctx, input: HealthInput): RivmFn<unknown> {
  const picked = selectMeasures(ctx.measures, input);
  if (!Array.isArray(picked)) return yield* picked;
  const m = picked[0] as Measure;
  const period = pickPeriod(ctx.periods, input.jaar);
  if (typeof period !== "string") return yield* period;
  const scope = yield* rankScope(ctx, input);
  const w: Wanted = { m, period, scope };
  // inside one gemeente the names are all of them, so they need not wait for the figures
  const [got, inside] = yield* Effect.all([rankAge(ctx, w, input), scope.gm ? scopeNames(ctx, scope) : Effect.succeed(undefined)], { concurrency: 2 });
  const names = inside ?? (yield* rankNames(ctx, scope, got.r.top.map((t) => t.code)));
  const note = [got.note, tieNote(got.r), NOTE_NO_INTERVAL].filter(Boolean).join(" ");
  return {
    ...head(ctx.ed, got.age),
    maat: titled(m.title, got.age, input.leeftijd),
    jaar: periodLabel(period),
    niveau: input.ranglijst,
    ...(scope.gm ? { binnen: scope.gm.naam } : {}),
    volgorde: input.volgorde === "hoog" ? "hoogste eerst" : "laagste eerst",
    aantal_gebieden: got.r.areas,
    zonder_cijfer: got.r.without,
    ranglijst: got.r.top.map((t) => ({ rang: t.rang, code: t.code, naam: names.get(t.code) ?? t.code, waarde: t.value })),
    toelichting: note,
  };
});

/** `gebied` next to a ranking: "Nederland" adds nothing, another one narrows the list. */
function narrows(input: HealthInput): boolean {
  return input.ranglijst !== undefined && input.gebied !== undefined && !COUNTRY.test(input.gebied);
}

const RULES: readonly Rule<HealthInput>[] = [
  [(i) => i.ranglijst && !i.maat, "ranglijst needs a maat", "Pass one, e.g. 'roken' or 'eenzaam'."],
  [(i) => i.trend && !i.maat, "trend needs a maat", "Pass one, e.g. 'roken' or 'eenzaam'."],
  [(i) => i.trend && i.ranglijst, "trend and ranglijst cannot be combined", "Choose one."],
  [(i) => i.trend && i.jaar !== undefined, "trend shows every year", "Drop jaar, or drop trend."],
  [(i) => i.thema && i.maat, "thema is ignored next to maat", "Drop thema, or drop maat."],
  [(i) => i.marges && i.ranglijst, "a ranglijst has no intervals", "Drop marges, or ask gebied with marges."],
  [(i) => i.binnen && i.ranglijst !== "wijken" && i.ranglijst !== "buurten", "binnen only goes with ranglijst wijken or buurten", "Drop binnen, or pass ranglijst."],
  [(i) => narrows(i) && i.ranglijst === "gemeenten", "ranglijst gemeenten ranks them all, so gebied would be ignored", "Drop gebied, or drop ranglijst to see its figures."],
  [(i) => narrows(i) && i.binnen, "gebied and binnen cannot be combined with ranglijst", "Pass only binnen: the gemeente to rank in."],
];

export const health = Effect.fn("rivm.health")(function* (input: HealthInput): RivmFn<unknown> {
  const wrong = broken(input, RULES);
  if (wrong) return yield* wrong;
  const ctx = yield* context();
  if (!input.ranglijst) return yield* profile(ctx, input);
  const binnen = narrows(input) ? input.gebied : input.binnen;
  return yield* ranking(ctx, binnen ? { ...input, binnen } : input);
});
