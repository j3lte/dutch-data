/**
 * "RIVM Regiobeeld; wijk en buurt": costs and patients per type of care under the basisverzekering (Vektis, via CBS
 * Remote Access). The columns are codes ("zorgkosten:geb2:kosten"); what a code means is the column's own
 * description, which is what labels it here.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import type { RawRow } from "../../lib/odata.ts";
import { areaHead, DIM, gemeenten, padKey, resolveAreas, withParents, type Area } from "./areas.ts";
import { broken, type Rule } from "./checks.ts";
import { anyKey, codes, columns, dataRows, num, text, type Column, type RivmFn } from "./client.ts";
import { edition } from "./edition.ts";
import { matchOne } from "./match.ts";
import { periodLabel } from "./periods.ts";

const CODE = /^zorgkosten:-?([a-z0-9]+):(kosten|patiënten)$/;
const LABEL = /^Kosten aan (.+?)\s+binnen de basisverzekering/;
const SPACES = /\s+/g;
const COUNT = "aantal";
const PER_10K = "per_1e4";
const SCORE = "score";
const SCORE_TITLE = "gem7";
/** The last periods of the table hold the newest year with figures: RIVM adds empty years ahead of the data. */
const RECENT = 3;
const PER = 10_000;

export const NOTE_CARE =
  "Kosten in euro's en patiënten binnen de basisverzekering (Vektis, bewerking RIVM), per totaal en per 10 000 inwoners; geen marges. De bron laat de eenheid leeg. null = niet gepubliceerd. ses_woa is de gemiddelde SES-WOA-score (CBS).";
const NOTE_LEVELS =
  "Cijfers per 10 000 van wijken en buurten zijn niet exact te vergelijken met die van gemeenten en Nederland: ze blijken op een ander inwonertal gebaseerd (de bron legt niet uit waarom).";
const NOTE_GGZ = "GGZ valt in 2021 veel lager uit dan in 2020 en 2022: zie dit als een breuk in de reeks (de bron noemt geen oorzaak).";

export interface CareType {
  key: string;
  title: string;
  kosten: string;
  patienten: string;
}

/** The care types of the table with the label each column's description gives it. */
export function careTypes(all: readonly Column[]): CareType[] {
  const patients = new Map<string, string>();
  for (const c of all) {
    const m = CODE.exec(c.title);
    if (m?.[2] === "patiënten") patients.set(m[1] as string, c.key);
  }
  const out: CareType[] = [];
  for (const c of all) {
    const m = CODE.exec(c.title);
    const label = LABEL.exec(c.description)?.[1];
    const patient = m ? patients.get(m[1] as string) : undefined;
    if (m?.[2] === "kosten" && label && patient) out.push({ key: m[1] as string, title: label.replace(SPACES, " "), kosten: c.key, patienten: patient });
  }
  return out;
}

export interface CareInput {
  gebied?: string;
  zorgsoort?: string;
  jaar?: number;
  trend: boolean;
}

const ALIASES: Readonly<Record<string, string>> = {
  alle: "totale zorg",
  totaal: "totale zorg",
  "geestelijke gezondheidszorg": "ggz",
  huisarts: "huisartsenzorg",
  ziekenhuis: "ziekenhuiszorg",
  tandarts: "mondzorg",
  medicijnen: "farmacie",
  kraamzorg: "geboortezorg",
  fysiotherapie: "paramedische zorg",
  wijkverpleging: "verpleging en verzorging zonder verblijf",
};

function pickTypes(all: readonly CareType[], wanted: string | undefined): CareType[] | ToolInputError {
  if (!wanted) return [...all];
  const one = matchOne("zorgsoort", all, wanted, ALIASES);
  return "key" in one ? [one] : one;
}

/** Rows by "code|cijfersoort|year". */
function index(rows: readonly RawRow[]): Map<string, RawRow> {
  const m = new Map<string, RawRow>();
  for (const r of rows) m.set(`${text(r[DIM])}|${text(r.Cijfersoort)}|${periodLabel(text(r.Perioden))}`, r);
  return m;
}

function yearsWith(rows: readonly RawRow[], types: readonly CareType[]): string[] {
  const years = new Set<string>();
  for (const r of rows) if (types.some((t) => num(r[t.kosten]) !== null)) years.add(periodLabel(text(r.Perioden)));
  return [...years].sort();
}

function careRow(by: Map<string, RawRow>, area: Area, t: CareType, year: string) {
  const total = by.get(`${area.code}|${COUNT}|${year}`);
  const rate = by.get(`${area.code}|${PER_10K}|${year}`);
  return {
    gebied: area.code,
    zorg: t.title,
    jaar: year,
    kosten: num(total?.[t.kosten]),
    kosten_per_10000: num(rate?.[t.kosten]),
    patienten: num(total?.[t.patienten]),
    patienten_per_10000: num(rate?.[t.patienten]),
  };
}

interface Wanted {
  areas: Area[];
  select: string[];
  types: CareType[];
}

/** One data request for the periods given; none is every year. */
const careData = Effect.fn("rivm.careData")(function* (table: string, w: Wanted, periods: readonly string[]): RivmFn<{ rows: RawRow[]; years: string[] }> {
  const filter = [anyKey(DIM, w.areas.map((a) => padKey(a.code))), ...(periods.length ? [anyKey("Perioden", periods)] : [])].join(" and ");
  const rows = yield* dataRows(table, filter, w.select);
  return { rows, years: yearsWith(rows, w.types) };
});

const periodsAsked = Effect.fn("rivm.carePeriods")(function* (table: string, input: CareInput): RivmFn<string[]> {
  if (input.trend) return [];
  if (input.jaar !== undefined) return [`${input.jaar}JJ00`];
  return (yield* codes(table, "Perioden")).map((c) => c.key).sort().slice(-RECENT);
});

/** The rows of the year asked for, of every year for a trend, else of the newest with figures. */
const careYears = Effect.fn("rivm.careYears")(function* (table: string, w: Wanted, input: CareInput): RivmFn<{ rows: RawRow[]; years: string[] }> {
  const asked = yield* periodsAsked(table, input);
  const got = yield* careData(table, w, asked);
  if (got.years.length || !asked.length) return { rows: got.rows, years: input.trend ? got.years : got.years.slice(-1) };
  const all = yield* careData(table, w, []);
  if (input.jaar === undefined) return { rows: all.rows, years: all.years.slice(-1) };
  return yield* inputError(`no care figures for ${input.jaar}`, `Years with figures: ${all.years.join(", ") || "none for these areas"}.`);
});

function scores(by: Map<string, RawRow>, areas: readonly Area[], column: string | undefined, year: string | undefined) {
  return areas.map(({ ook: _, ...a }) => ({ ...a, ses_woa: column && year ? num(by.get(`${a.code}|${SCORE}|${year}`)?.[column]) : null }));
}

/** More patients per 10 000 inhabitants than inhabitants: the source's denominator is wrong there. */
function impossible(cijfers: readonly ReturnType<typeof careRow>[]): { waarschuwingen?: string[] } {
  const out = cijfers
    .filter((c) => (c.patienten_per_10000 ?? 0) > PER)
    .map((c) => `${c.gebied} ${c.zorg} ${c.jaar}: ${c.patienten_per_10000} patiënten per 10 000 inwoners, meer dan er inwoners zijn.`);
  return out.length ? { waarschuwingen: out } : {};
}

function careNote(areas: readonly Area[]): string {
  return areas.some((a) => a.soort === "wijk" || a.soort === "buurt") ? `${NOTE_CARE} ${NOTE_LEVELS}` : NOTE_CARE;
}

function ggzBreak(types: readonly CareType[], years: readonly string[]): { toelichting?: string } {
  return types.some((t) => t.key === "ggz") && years.includes("2021") ? { toelichting: NOTE_GGZ } : {};
}

const RULES: readonly Rule<CareInput>[] = [
  [(i) => i.trend && !i.zorgsoort, "trend needs a zorgsoort", "Pass one, e.g. 'totale zorg' or 'ggz'."],
  [(i) => i.trend && i.jaar !== undefined, "trend shows every year", "Drop jaar, or drop trend."],
];

export const careCosts = Effect.fn("rivm.careCosts")(function* (input: CareInput): RivmFn<unknown> {
  const wrong = broken(input, RULES);
  if (wrong) return yield* wrong;
  const ed = yield* edition("care");
  const [all, gms] = yield* Effect.all([columns(ed.id, ["Description"]), gemeenten(ed.id)], { concurrency: 2 });
  const types = pickTypes(careTypes(all), input.zorgsoort);
  if (!Array.isArray(types)) return yield* types;
  const areas = yield* withParents(ed.id, yield* resolveAreas(ed.id, input.gebied, gms), gms);
  const score = all.find((c) => c.title === SCORE_TITLE)?.key;
  const select = [DIM, "Cijfersoort", "Perioden", ...(score ? [score] : []), ...types.flatMap((t) => [t.kosten, t.patienten])];
  const { rows, years } = yield* careYears(ed.id, { areas, select, types }, input);
  const by = index(rows);
  const cijfers = areas.flatMap((a) => types.flatMap((t) => years.map((y) => careRow(by, a, t, y))));
  const { ook_mogelijk } = areaHead(areas);
  return {
    tabel: ed.id,
    ...(ed.indeling ? { indeling: ed.indeling } : {}),
    ...(input.trend ? {} : { jaar: years[0] ?? null }),
    gebieden: scores(by, areas, score, years.at(-1)),
    ...(ook_mogelijk ? { ook_mogelijk } : {}),
    cijfers,
    ...impossible(cijfers),
    ...ggzBreak(types, years),
    let_op: careNote(areas),
  };
});
