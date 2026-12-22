/**
 * Deaths per cause and life expectancy. Four tables with different detail:
 * - deaths: counts and rate per main cause, sex, age; causes only for Nederland and GGD regions; years and four-year sums.
 * - yearly: standardised rates per detailed cause for Nederland and GGD regions, per year; no counts, no age.
 * - indicators: the same per four-year period, also per gemeente (main causes only there).
 * - expectancy: at birth and at 65; per gemeente only four-year periods, no sex split.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { lit, type RawRow } from "../../lib/odata.ts";
import { broken, type Rule } from "./checks.ts";
import { anyKey, codes, columns, dataRows, indelingOf, needColumn, num, text, type Code, type Column, type RivmFn } from "./client.ts";
import { edition, type Edition } from "./edition.ts";
import { loose, matches, matchOne } from "./match.ts";
import { periodKeys, periodLabel, pickPeriod } from "./periods.ts";
import { DIM, regionHead, resolveRegions, type Region } from "./regions.ts";

/** The CBS keys, the same in all four tables. */
const SEXES = { totaal: "T001038", mannen: "3000   ", vrouwen: "4000   " } as const;
export type Sex = keyof typeof SEXES;

const VALUE = "MW00000";
const MARGINS = { "": VALUE, _laag: "MOG0095", _hoog: "MBG0095" } as const;
const TOTAL_CAUSE = "T001440";
const TOTAL_AGE = "10000";
const EXPECTANCY_AGES: Readonly<Record<string, string>> = { "0": "10010", "65": "16500" };

/** Everyday words, by the code of the cause where the title abbreviates. */
const CAUSE_ALIASES: Readonly<Record<string, string>> = {
  kanker: "A045616",
  longkanker: "A045626",
  borstkanker: "A045628",
  prostaatkanker: "A045632",
  darmkanker: "A025544",
  dikkedarmkanker: "A025544",
  diabetes: "A045640",
  "hart en vaatziekten": "A045650",
  hartziekten: "A045650",
  hartinfarct: "A045652",
  beroerte: "A045655",
  luchtwegen: "A045657",
  longontsteking: "A045659",
  zelfmoord: "A045696",
  suicide: "A045696",
};
const EVERY_CAUSE = new Set(["alle", "alles", "all"]);
/** "85+" is a class of the table; "65+" is not. */
const AGE_ALIASES: Readonly<Record<string, string>> = { "0": "0 jaar", "85+": "85 jaar of ouder", totaal: "10000" };

export const NOTE_DEATHS =
  "Overledenen onder inwoners. null = niet gepubliceerd (onder 10 sterfgevallen of niet op dit regioniveau), niet 0. Ruwe sterfte per 10 000 verschilt ook door leeftijdsopbouw: vergelijk regio's op gestandaardiseerde sterfte.";
const NOTE_EXPECTANCY = "Levensverwachting in jaren. Overlappen de 95%-intervallen, zeg dan niet dat regio's verschillen. Gemeenten: alleen vierjaarsperioden, zonder uitsplitsing naar geslacht.";
const NOTE_SUM = "Vierjaarsperioden: overledenen is de som over vier jaar, per 10 000 het gemiddelde per jaar.";
const NOTE_FOUR = "Vierjaarsperioden.";
const NOTE_OVERLAP = "De perioden overlappen: elke schuift een jaar op.";
const NOTE_NEWEST = "Dat jaar valt in meerdere vierjaarsperioden; getoond is de nieuwste vierjaarsperiode met dat jaar.";
const NOTE_MAIN_ONLY = "Per gemeente zijn er alleen hoofdgroepen: totaal, kanker, hart en vaatstelsel, ademhalingsorganen, uitwendige oorzaken en overige.";

export interface MortalityInput {
  regio?: string;
  wat: "sterfte" | "levensverwachting";
  oorzaak?: string;
  geslacht: Sex;
  leeftijd?: string;
  jaar?: string;
  trend: boolean;
  marges: boolean;
}

function hasGemeente(picked: readonly Region[]): boolean {
  return picked.some((r) => r.code.startsWith("GM"));
}

function noSexSplit(input: MortalityInput, picked: readonly Region[]): ToolInputError | undefined {
  return input.geslacht !== "totaal" && hasGemeente(picked) ? inputError("per gemeente there are only totals for men and women together", "Drop geslacht, or ask the GGD region.") : undefined;
}

/** The chosen periods: all of the kind for a trend, else the asked or newest one. */
function periodsFor(all: readonly { key: string }[], kind: "year" | "four", input: MortalityInput): string[] | ToolInputError {
  const keys = periodKeys(all, kind);
  if (input.trend) return keys;
  const one = pickPeriod(keys, input.jaar);
  return typeof one === "string" ? [one] : one;
}

function periodFilter(periods: readonly string[], trend: boolean): string[] {
  return trend ? [] : [`Perioden eq ${lit(periods[0] as string)}`];
}

function periodKind(input: MortalityInput, gemeente: boolean): "year" | "four" {
  return gemeente || input.jaar?.includes("-") ? "four" : "year";
}

/** What to say about four-year periods, if they are what is shown. */
function fourNotes(kind: "year" | "four", input: MortalityInput, first: string): string[] {
  if (kind === "year") return [];
  if (input.trend) return [first, NOTE_OVERLAP];
  return input.jaar && !input.jaar.includes("-") ? [first, NOTE_NEWEST] : [first];
}

function explained(notes: readonly string[]): { toelichting?: string } {
  return notes.length ? { toelichting: notes.join(" ") } : {};
}

function head(ed: Edition, indeling: string | undefined, picked: readonly Region[], note: string): Record<string, unknown> {
  return { tabel: ed.id, ...(indeling ? { indeling } : {}), regios: regionHead(picked), let_op: note };
}

/** The region list of the deaths table: expectancy and the rate tables follow the same indeling. */
const regionsOf = Effect.fn("rivm.mortalityRegions")(function* (spec: string | undefined): RivmFn<Region[]> {
  return (yield* resolveRegions((yield* edition("deaths")).id, spec)).picked;
});

function expectancyRows(rows: readonly RawRow[], column: string, picked: readonly Region[], periods: readonly string[], marges: boolean) {
  const by = new Map<string, number | null>();
  for (const r of rows) by.set(`${text(r[DIM])}|${text(r.Marges) || VALUE}|${text(r.Perioden)}`, num(r[column]));
  return picked.flatMap((g) =>
    periods.flatMap((p) => {
      const cells = Object.fromEntries(Object.entries(MARGINS).filter(([s]) => marges || !s).map(([s, m]) => [`jaren${s}`, by.get(`${g.code}|${m}|${p}`) ?? null]));
      return Object.values(cells).some((v) => v !== null) ? [{ regio: g.code, periode: periodLabel(p), ...cells }] : [];
    }),
  );
}

const expectancy = Effect.fn("rivm.lifeExpectancy")(function* (input: MortalityInput): RivmFn<unknown> {
  const age = EXPECTANCY_AGES[input.leeftijd ?? "0"];
  if (!age) return yield* inputError(`no life expectancy at age ${input.leeftijd}`, "Use leeftijd 0 or 65.");
  const ed = yield* edition("expectancy");
  const [picked, all, periodCodes, indeling] = yield* Effect.all([regionsOf(input.regio), columns(ed.id), codes(ed.id, "Perioden"), indelingOf(ed.id)], { concurrency: 4 });
  const wrong = noSexSplit(input, picked);
  if (wrong) return yield* wrong;
  const column = yield* needColumn(all, "Levensverwachting");
  const kind = periodKind(input, hasGemeente(picked));
  const periods = periodsFor(periodCodes, kind, input);
  if (!Array.isArray(periods)) return yield* periods;
  const filter = [
    anyKey(DIM, picked.map((r) => r.key)),
    `Geslacht eq ${lit(SEXES[input.geslacht])}`,
    `Leeftijd eq ${lit(age)}`,
    input.marges ? anyKey("Marges", Object.values(MARGINS)) : `Marges eq ${lit(VALUE)}`,
    ...periodFilter(periods, input.trend),
  ].join(" and ");
  const rows = yield* dataRows(ed.id, filter, [DIM, "Perioden", ...(input.marges ? ["Marges"] : []), column]);
  const cijfers = expectancyRows(rows, column, picked, periods, input.marges);
  const have = new Set(cijfers.map((r) => r.regio));
  const missing = picked.filter((r) => !have.has(r.code));
  return {
    ...head(ed, indeling, picked, NOTE_EXPECTANCY),
    leeftijd: input.leeftijd ?? "0",
    geslacht: input.geslacht,
    ...explained(fourNotes(kind, input, NOTE_FOUR)),
    cijfers,
    ...(missing.length ? { zonder_cijfer: missing.map((r) => r.naam) } : {}),
  };
});

type DeathFamily = "deaths" | "yearly" | "indicators";

/** Output name → column title. */
const COUNTS = { overledenen: "Overledenen", per_10000: "Overledenen per 10 000 inwoners" };
const RATES = { per_10000: "Sterfte per 10 000 inwoners", direct_gestandaardiseerd: "Sterfte, direct gestandaardiseerd", cmf: "Comparative mortality figure (CMF)" };

interface Plan {
  family: DeathFamily;
  cause?: Code | undefined;
  /** Where to look when the deaths table has no figure for the cause (dementia). */
  otherwise?: DeathFamily;
}

/** The cause of `table`'s list for what a person typed. */
const causeOf = Effect.fn("rivm.cause")(function* (table: string, wanted: string): RivmFn<Code> {
  const hit = matchOne("oorzaak", yield* codes(table, "Doodsoorzaak"), wanted, CAUSE_ALIASES);
  return "key" in hit ? hit : yield* hit;
});

/** The cause asked for; "alle" is none. */
function wantedCause(input: MortalityInput): string | undefined {
  return input.oorzaak && !EVERY_CAUSE.has(loose(input.oorzaak)) ? input.oorzaak : undefined;
}

/**
 * Which table answers: gemeenten have causes only in the four-year rates, Nederland and GGD regions have counts for
 * the main causes and rates for the detailed ones.
 */
const planFor = Effect.fn("rivm.deathPlan")(function* (input: MortalityInput, picked: readonly Region[]): RivmFn<Plan> {
  const wanted = wantedCause(input);
  const gemeente = hasGemeente(picked);
  if (wanted && loose(wanted) === "totaal") return { family: "deaths", cause: { key: TOTAL_CAUSE, title: "totaal" } };
  if (gemeente) return { family: "indicators", cause: wanted ? yield* causeOf((yield* edition("indicators")).id, wanted) : undefined };
  if (!wanted) return { family: "deaths" };
  const detailed: DeathFamily = periodKind(input, false) === "four" ? "indicators" : "yearly";
  const main = matches(yield* codes((yield* edition("deaths")).id, "Doodsoorzaak"), wanted, CAUSE_ALIASES);
  if (main.length === 1) return { family: "deaths", cause: main[0], otherwise: detailed };
  return { family: detailed, cause: yield* causeOf((yield* edition(detailed)).id, wanted) };
});

function checkPlan(plan: Plan, input: MortalityInput, picked: readonly Region[]): ToolInputError | undefined {
  if (plan.family === "deaths") return undefined;
  if (input.leeftijd && plan.family === "yearly") return inputError("an age split exists only for the main causes", "Drop leeftijd, or ask totaal, kanker, hart en vaatziekten, ademhalingsorganen or uitwendige doodsoorzaken.");
  if (input.leeftijd && hasGemeente(picked)) return inputError("per gemeente there is no age split by cause", "Drop leeftijd, or ask the GGD region.");
  if (input.leeftijd) return inputError("there is no age split for detailed causes or four-year rates", "Drop leeftijd, or ask a year and a main cause.");
  return noSexSplit(input, picked);
}

const ageOf = Effect.fn("rivm.age")(function* (table: string, wanted: string): RivmFn<Code> {
  const all = yield* codes(table, "Leeftijd");
  const hit = matches(all, wanted, AGE_ALIASES);
  if (hit.length === 1) return hit[0] as Code;
  const problem = hit.length ? `leeftijd "${wanted}" matches several` : `no leeftijd class "${wanted}"`;
  return yield* inputError(problem, `The classes are: ${all.map((a) => a.title).join("; ")}.`);
});

/** Named value columns of one table. */
function valueKeys(all: readonly Column[], titles: Readonly<Record<string, string>>): Effect.Effect<[string, string][], ToolInputError> {
  return Effect.forEach(Object.entries(titles), ([name, title]) => Effect.map(needColumn(all, title), (key): [string, string] => [name, key]));
}

function cmfNote(all: readonly Column[]): string {
  const unit = all.find((c) => c.title === RATES.cmf)?.unit ?? "";
  const base = /\((.+)\)/.exec(unit)?.[1];
  return `CMF is gestandaardiseerde sterfte als index${base ? ` (${base})` : ""}.`;
}

interface Series {
  rows: RawRow[];
  values: [string, string][];
  names: Map<string, string>;
}

interface DeathRow {
  regio: string;
  oorzaak: string;
  periode: string;
  [value: string]: string | number | null;
}

function deathRow(s: Series, r: RawRow): DeathRow {
  return {
    regio: text(r[DIM]),
    oorzaak: s.names.get(text(r.Doodsoorzaak)) ?? text(r.Doodsoorzaak),
    periode: periodLabel(text(r.Perioden)),
    ...Object.fromEntries(s.values.map(([name, key]) => [name, num(r[key])])),
  };
}

function figured(s: Series, r: DeathRow): boolean {
  return s.values.some(([name]) => typeof r[name] === "number");
}

/**
 * One row per region, cause and period, in the order asked. Without a figure a row is left out; a trend keeps it when
 * the region has other periods, so a suppressed year shows as null.
 */
function deathRows(s: Series, picked: readonly Region[], trend: boolean) {
  const order = new Map(picked.map((r, i) => [r.code, i]));
  const all = s.rows.map((r) => deathRow(s, r));
  const have = new Set(all.filter((r) => figured(s, r)).map((r) => `${r.regio}|${r.oorzaak}`));
  const causes = new Set(all.filter((r) => figured(s, r)).map((r) => r.oorzaak));
  const kept = all.filter((r) => (trend ? have.has(`${r.regio}|${r.oorzaak}`) : figured(s, r)));
  return {
    cijfers: kept.sort((a, b) => (order.get(a.regio) ?? 0) - (order.get(b.regio) ?? 0) || a.periode.localeCompare(b.periode)),
    empty: [...new Set(all.map((r) => r.oorzaak))].filter((c) => !causes.has(c)),
  };
}

interface Found {
  ed: Edition;
  kind: "year" | "four";
  columns: Column[];
  cijfers: DeathRow[];
  empty: string[];
}

/** One table's answer: one data request. */
const deathSeries = Effect.fn("rivm.deathSeries")(function* (plan: Plan, picked: Region[], input: MortalityInput): RivmFn<Found> {
  const wrong = checkPlan(plan, input, picked);
  if (wrong) return yield* wrong;
  const ed = yield* edition(plan.family);
  const kind = plan.family === "indicators" ? "four" : periodKind(input, false);
  const [all, periodCodes] = yield* Effect.all([columns(ed.id, ["Unit"]), codes(ed.id, "Perioden")], { concurrency: 2 });
  const values = yield* valueKeys(all, plan.family === "deaths" ? COUNTS : RATES);
  const periods = periodsFor(periodCodes, kind, input);
  if (!Array.isArray(periods)) return yield* periods;
  const age = input.leeftijd ? (yield* ageOf(ed.id, input.leeftijd)).key : TOTAL_AGE;
  const filter = [
    anyKey(DIM, picked.map((r) => r.key)),
    `Geslacht eq ${lit(SEXES[input.geslacht])}`,
    ...(plan.cause ? [`Doodsoorzaak eq ${lit(plan.cause.key)}`] : []),
    plan.family === "deaths" ? `Leeftijd eq ${lit(age)}` : `Marges eq ${lit(VALUE)}`,
    ...periodFilter(periods, input.trend),
  ].join(" and ");
  const got = yield* dataRows(ed.id, filter, [DIM, "Doodsoorzaak", "Perioden", ...values.map(([, k]) => k)]);
  // a trend request has no period filter: keep the kind asked for (the deaths table holds years and four-year sums)
  const wanted = new Set(periods);
  const rows = got.filter((r) => wanted.has(text(r.Perioden)));
  const names = new Map((yield* codes(ed.id, "Doodsoorzaak")).map((c) => [c.key.trim(), c.title]));
  return { ed, kind, columns: all, ...deathRows({ rows, values, names }, picked, input.trend) };
});

function deathNotes(plan: Plan, found: Found, input: MortalityInput, missing: readonly Region[]): string[] {
  const rates = plan.family === "deaths" ? [] : [cmfNote(found.columns)];
  const main = missing.some((r) => r.code.startsWith("GM")) && plan.cause ? [NOTE_MAIN_ONLY] : [];
  return [...fourNotes(found.kind, input, plan.family === "deaths" ? NOTE_SUM : NOTE_FOUR), ...rates, ...main];
}

const deaths = Effect.fn("rivm.deaths")(function* (input: MortalityInput): RivmFn<unknown> {
  const picked = yield* regionsOf(input.regio);
  let plan = yield* planFor(input, picked);
  let found = yield* deathSeries(plan, picked, input);
  if (!found.cijfers.length && plan.otherwise && !input.leeftijd) {
    plan = { family: plan.otherwise, cause: plan.cause };
    found = yield* deathSeries(plan, picked, input);
  }
  const have = new Set(found.cijfers.map((r) => r.regio));
  const missing = picked.filter((r) => !have.has(r.code));
  return {
    ...head(found.ed, yield* indelingOf(found.ed.id), picked, NOTE_DEATHS),
    geslacht: input.geslacht,
    ...explained(deathNotes(plan, found, input, missing)),
    cijfers: found.cijfers,
    ...(missing.length ? { zonder_cijfer: missing.map((r) => r.naam) } : {}),
    ...(!plan.cause && found.empty.length ? { zonder_cijfer_oorzaken: found.empty } : {}),
  };
});

const isExpectancy = (i: MortalityInput) => i.wat === "levensverwachting";

const RULES: readonly Rule<MortalityInput>[] = [
  [(i) => !isExpectancy(i) && i.trend && !wantedCause(i), "trend needs an oorzaak", "Pass one, e.g. 'totaal' or 'dementie'."],
  [(i) => i.trend && i.jaar !== undefined, "trend shows every period", "Drop jaar, or drop trend."],
  [(i) => isExpectancy(i) && i.oorzaak !== undefined, "life expectancy has no causes", "Drop oorzaak, or pass wat sterfte."],
  [(i) => !isExpectancy(i) && i.marges, "marges only goes with life expectancy", "Drop marges, or pass wat levensverwachting."],
];

export const mortality = Effect.fn("rivm.mortality")(function* (input: MortalityInput): RivmFn<unknown> {
  const wrong = broken(input, RULES);
  if (wrong) return yield* wrong;
  return yield* isExpectancy(input) ? expectancy(input) : deaths(input);
});
