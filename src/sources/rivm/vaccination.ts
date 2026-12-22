/**
 * "Rijksvaccinatieprogramma": registered vaccination uptake per vaccine for Nederland, the GGD regions and the
 * gemeenten. Since 2022 anonymously registered vaccinations are not counted, so real uptake is higher.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { lit, type RawRow } from "../../lib/odata.ts";
import { broken, type Rule } from "./checks.ts";
import { anyKey, codes, columns, dataRows, needColumn, num, text, type Code, type RivmFn } from "./client.ts";
import { edition, type Edition } from "./edition.ts";
import { loose, matches } from "./match.ts";
import { periodKeys, periodLabel, pickPeriod } from "./periods.ts";
import { rank, tieNote } from "./rank.ts";
import { DIM, regionHead, resolveRegions, type Region } from "./regions.ts";

const VAC = "Vaccinaties";
const WITH_LIMIT = "Vaccinatiegraad met leeftijdsgrens";
const WITHOUT_LIMIT = "Vaccinatiegraad zonder leeftijdsgrens";

/** A disease or everyday word, and every vaccine of the list that is against it. */
const ALIASES: Readonly<Record<string, RegExp>> = {
  mazelen: /^BMR\b/,
  bof: /^BMR\b/,
  rodehond: /^BMR\b/,
  bmr: /^BMR\b/,
  dktp: /DKTP|D\(K\)TP/,
  polio: /DKTP|D\(K\)TP/,
  kinkhoest: /DKTP|D\(K\)TP|DKT-/,
  meningokokken: /MenC\/ACWY|MenACWY/,
  menacwy: /MenC\/ACWY|MenACWY/,
  rotavirus: /^Rota/,
  griep: /griep/i,
};
/** Footnote marks ("#", "#^") the table's description does not explain. */
const MARKS = /[\s#^*]+$/;
const MATERNAL_FLU = /^Maternale griep/;
/** The first report year without anonymous vaccinations, and with a figure without age limit. */
const ANONYMOUS_FROM = 2022;

const NOTE_BASE =
  "Geregistreerde vaccinatiegraad in %. null = niet gepubliceerd (niet 0); sommige vaccins hebben geen cijfer zonder leeftijdsgrens of per gemeente. Wees voorzichtig met verschillen tussen gemeenten en tussen jaren: ze hangen ook af van hoe vaak toestemming voor registratie wordt gevraagd en gegeven.";
const NOTE_ANONYMOUS = `Vanaf 2022 tellen anoniem geregistreerde vaccinaties niet mee (behalve maternale griep): de werkelijke graad ligt hoger (in verslagjaar 2022 en 2023 nog weinig).`;
const NOTE_PROVISIONAL = "* = voorlopig.";
const NOTE_FLU = "Maternale griepvaccinatie is alleen per GGD-regio en voor Nederland gepubliceerd.";

export interface VaccinationInput {
  regio?: string;
  vaccin?: string;
  jaar?: number;
  trend: boolean;
  ranglijst: boolean;
  top: number;
  volgorde: "hoog" | "laag";
  leeftijdsgrens: boolean;
}

interface Ctx {
  ed: Edition;
  vaccines: Code[];
  periods: string[];
  /** Year title by period key, with the table's "*" on a provisional one. */
  years: Map<string, string>;
  column: string;
}

const context = Effect.fn("rivm.vaccinationContext")(function* (input: VaccinationInput): RivmFn<Ctx> {
  const ed = yield* edition("vaccination");
  const [all, listed, periods] = yield* Effect.all([columns(ed.id), codes(ed.id, VAC), codes(ed.id, "Perioden")], { concurrency: 3 });
  const column = yield* needColumn(all, input.leeftijdsgrens ? WITH_LIMIT : WITHOUT_LIMIT);
  const vaccines = listed.map((v) => ({ key: v.key, title: v.title.replace(MARKS, "") }));
  return { ed, vaccines, periods: periodKeys(periods, "year"), years: new Map(periods.map((p) => [p.key, p.title])), column };
});

function yearTitle(ctx: Ctx, key: string): string {
  return ctx.years.get(key) ?? periodLabel(key);
}

function pickVaccines(all: readonly Code[], wanted: string): Code[] | ToolInputError {
  const family = ALIASES[loose(wanted)];
  const hit = family ? all.filter((v) => family.test(v.title)) : matches(all, wanted);
  return hit.length ? hit : inputError(`no vaccine "${wanted}"`, `Vaccines: ${all.map((v) => v.title).join("; ")}.`);
}

/** The year asked for; without an age limit the table starts in 2022. */
function pickYear(ctx: Ctx, input: VaccinationInput): string | ToolInputError {
  if (!input.leeftijdsgrens && input.jaar !== undefined && input.jaar < ANONYMOUS_FROM)
    return inputError(`no uptake without age limit for ${input.jaar}`, `It is published from report year ${ANONYMOUS_FROM}; pass leeftijdsgrens true for earlier years.`);
  return pickPeriod(ctx.periods, input.jaar);
}

function head(ctx: Ctx, input: VaccinationInput, keys: readonly string[]): Record<string, unknown> {
  const notes = [NOTE_BASE];
  if (keys.some((k) => Number(periodLabel(k)) >= ANONYMOUS_FROM)) notes.push(NOTE_ANONYMOUS);
  if (!input.leeftijdsgrens) notes.push(`Zonder leeftijdsgrens: vanaf verslagjaar ${ANONYMOUS_FROM}.`);
  if (keys.some((k) => yearTitle(ctx, k).endsWith("*"))) notes.push(NOTE_PROVISIONAL);
  return { tabel: ctx.ed.id, ...(ctx.ed.indeling ? { indeling: ctx.ed.indeling } : {}), leeftijdsgrens: input.leeftijdsgrens, let_op: notes.join(" ") };
}

/** A row per vaccine (and per year in a trend) with a column per region; rows without a single figure are left out. */
function table(rows: readonly RawRow[], ctx: Ctx, picked: readonly Region[], vaccines: readonly Code[], years: readonly string[]) {
  const by = new Map<string, number | null>();
  for (const r of rows) by.set(`${text(r[VAC])}|${text(r[DIM])}|${text(r.Perioden)}`, num(r[ctx.column]));
  return vaccines.flatMap((v) =>
    years.flatMap((y) => {
      const cells = Object.fromEntries(picked.map((g) => [g.code, by.get(`${v.key.trim()}|${g.code}|${y}`) ?? null]));
      return Object.values(cells).some((c) => c !== null) ? [{ vaccin: v.title, jaar: yearTitle(ctx, y), ...cells }] : [];
    }),
  );
}

/** Why a gemeente's maternal flu column is empty, or nothing was found at all. */
function gap(vaccines: readonly Code[], picked: readonly Region[], found: number): { toelichting?: string } {
  if (vaccines.some((v) => MATERNAL_FLU.test(v.title)) && picked.some((r) => r.code.startsWith("GM"))) return { toelichting: NOTE_FLU };
  return found ? {} : { toelichting: "Geen cijfers voor deze keuze; vraag een ander jaar of een ander vaccin." };
}

const compare = Effect.fn("rivm.vaccinationCompare")(function* (ctx: Ctx, input: VaccinationInput): RivmFn<unknown> {
  const vaccines = input.vaccin ? pickVaccines(ctx.vaccines, input.vaccin) : ctx.vaccines;
  if (!Array.isArray(vaccines)) return yield* vaccines;
  const period = pickYear(ctx, input);
  if (typeof period !== "string") return yield* period;
  const { picked } = yield* resolveRegions(ctx.ed.id, input.regio);
  const filter = [
    anyKey(DIM, picked.map((r) => r.key)),
    ...(input.vaccin ? [anyKey(VAC, vaccines.map((v) => v.key))] : []),
    ...(input.trend ? [] : [`Perioden eq ${lit(period)}`]),
  ].join(" and ");
  const rows = yield* dataRows(ctx.ed.id, filter, [VAC, DIM, "Perioden", ctx.column]);
  const years = input.trend ? ctx.periods : [period];
  const cijfers = table(rows, ctx, picked, vaccines, years);
  const shown = years.filter((y) => cijfers.some((c) => c.jaar === yearTitle(ctx, y)));
  return {
    ...head(ctx, input, shown),
    ...(input.trend ? {} : { jaar: yearTitle(ctx, period) }),
    regios: regionHead(picked),
    cijfers,
    ...gap(vaccines, picked, cijfers.length),
  };
});

/** The one vaccine a ranking is about. */
function oneVaccine(ctx: Ctx, wanted: string): Code | ToolInputError {
  const hits = pickVaccines(ctx.vaccines, wanted);
  if (!Array.isArray(hits)) return hits;
  if (hits.every((v) => MATERNAL_FLU.test(v.title))) return inputError("maternal flu vaccination is not published per gemeente", "Ask regio 'GGD <name>' or Nederland.");
  if (hits.length > 1) return inputError(`vaccin "${wanted}" matches several`, `Use one of: ${hits.map((v) => v.title).join("; ")}.`);
  return hits[0] as Code;
}

const ranking = Effect.fn("rivm.vaccinationRanking")(function* (ctx: Ctx, input: VaccinationInput): RivmFn<unknown> {
  const vaccine = oneVaccine(ctx, input.vaccin as string);
  if (!("key" in vaccine)) return yield* vaccine;
  const period = pickYear(ctx, input);
  if (typeof period !== "string") return yield* period;
  const { all } = yield* resolveRegions(ctx.ed.id, undefined);
  const filter = `startswith(${DIM},'GM') and ${VAC} eq ${lit(vaccine.key)} and Perioden eq ${lit(period)}`;
  const rows = yield* dataRows(ctx.ed.id, filter, [DIM, ctx.column]);
  const r = rank(rows.map((x) => ({ code: text(x[DIM]), value: num(x[ctx.column]) })), input.top, input.volgorde === "hoog");
  const names = new Map(all.map((g) => [g.code, g.naam]));
  const tie = tieNote(r);
  return {
    ...head(ctx, input, [period]),
    vaccin: vaccine.title,
    jaar: yearTitle(ctx, period),
    volgorde: input.volgorde === "hoog" ? "hoogste eerst" : "laagste eerst",
    aantal_gemeenten: r.areas,
    zonder_cijfer: r.without,
    ranglijst: r.top.map((t) => ({ rang: t.rang, code: t.code, naam: names.get(t.code) ?? t.code, waarde: t.value })),
    ...(tie ? { toelichting: tie } : {}),
  };
});

const RULES: readonly Rule<VaccinationInput>[] = [
  [(i) => i.trend && !i.vaccin, "trend needs a vaccin", "Pass one, e.g. 'BMR'."],
  [(i) => i.ranglijst && !i.vaccin, "ranglijst needs a vaccin", "Pass one, e.g. 'BMR basisimmuun'."],
  [(i) => i.trend && i.ranglijst, "trend and ranglijst cannot be combined", "Choose one."],
  [(i) => i.trend && i.jaar !== undefined, "trend shows every year", "Drop jaar, or drop trend."],
  [(i) => i.ranglijst && i.regio !== undefined, "a ranglijst ranks all gemeenten, so regio would be ignored", "Drop regio, or drop ranglijst to see its figures."],
];

export const vaccination = Effect.fn("rivm.vaccination")(function* (input: VaccinationInput): RivmFn<unknown> {
  const wrong = broken(input, RULES);
  if (wrong) return yield* wrong;
  const ctx = yield* context(input);
  return yield* input.ranglijst ? ranking(ctx, input) : compare(ctx, input);
});
