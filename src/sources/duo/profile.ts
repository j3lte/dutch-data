/** One school: address and board, and what DUO's per-location tables hold on it. */
import { Effect } from "effect";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { round } from "../../lib/numbers.ts";
import { add, cell, emptyCount, passRate, show, SMALL_NOTE, type Count } from "./cells.ts";
import { ADVICE_NOTE, adviceName } from "./codes.ts";
import { allRows, text, type DuoError, type DuoServices, type Row } from "./client.ts";
import { examData, groupExams, schoolYear, type ExamData } from "./exams.ts";
import { brinCode, loadSchools, pickSchool, type Niveau, type School } from "./schools.ts";

type Filters = Record<string, readonly string[]>;
type Out = Record<string, unknown>;

interface Table {
  dataset: string;
  resource: string;
}

export const PO_TABLES = {
  leerlingen: { dataset: "poleerlingen-v1", resource: "Leerlingen po per vestiging" },
  advies: { dataset: "wpoadvies-v1", resource: "Leerlingen bo en sbo per vestiging naar advies" },
  eindtoets: { dataset: "wpo-eindscores", resource: "Gemiddelde eindscores per vestiging in het bo en sbo" },
  referentieniveaus: { dataset: "wporeferentieniveau-v1", resource: "Referentieniveau per toets en vestiging" },
  zittenblijvers: { dataset: "wpozittenblijvers-v1", resource: "Aantal zittenblijvers bo en sbo per schoolvestiging" },
  prognose: { dataset: "wpoprognoses", resource: "Prognoses bo en sbo per vestiging" },
} as const satisfies Record<string, Table>;

const VO_PUPILS: Table = { dataset: "01voins-v1", resource: "VO-leerlingen per vestiging naar onderwijstype, sector en afdeling." };

/** The newest `n` years present in the rows. */
function newest(rows: readonly Row[], column: string, n: number): number[] {
  return [...new Set(rows.map((r) => Number(r[column])))].sort((a, b) => a - b).slice(-n);
}

/** Sums of `value` per key; `four` for the old VO tables, where 4 stands for 1 to 4. */
function sums(rows: readonly Row[], key: (r: Row) => string, value: string, four = false): Map<string, Count> {
  const out = new Map<string, Count>();
  for (const r of rows) {
    const k = key(r);
    let c = out.get(k);
    if (!c) out.set(k, (c = emptyCount()));
    const v = cell(r[value]);
    add(c, four && v === 4 ? "<5" : v);
  }
  return out;
}

/** One row per school year. */
export function perYear(rows: readonly Row[], column: string, value: string, jaren: number, four = false): Out[] {
  const by = sums(rows, (r) => String(Number(r[column])), value, four);
  return newest(rows, column, jaren).map((y) => ({ schooljaar: schoolYear(y), aantal: show(by.get(String(y)) as Count) }));
}

/** One row per value of `key`, one column per school year. */
export function pivot(rows: readonly Row[], key: string, name: string, jaren: number): Out[] {
  const years = newest(rows, "PEILJAAR", jaren);
  const by = sums(rows, (r) => `${text(r[key])}|${Number(r.PEILJAAR)}`, "AANTAL_LEERLINGEN");
  const keys = [...new Set(rows.filter((r) => years.includes(Number(r.PEILJAAR))).map((r) => text(r[key])))].sort((a, b) => a.localeCompare(b, "nl", { numeric: true }));
  return keys.map((k) => ({
    [name]: /^\d+$/.test(k) ? Number(k) : k,
    ...Object.fromEntries(years.map((y) => [schoolYear(y), show(by.get(`${k}|${y}`) ?? emptyCount())])),
  }));
}

export function finalTests(rows: readonly Row[], jaren: number): Out[] {
  const years = new Set(newest(rows, "PEILJAAR", jaren));
  return rows
    .filter((r) => years.has(Number(r.PEILJAAR)))
    .sort((a, b) => Number(a.PEILJAAR) - Number(b.PEILJAAR) || Number(a.LEERJAAR) - Number(b.LEERJAAR))
    .map((r) => ({
      schooljaar: schoolYear(Number(r.PEILJAAR)),
      leerjaar: Number(r.LEERJAAR),
      toets: text(r.DOORSTROOMTOETS_PO),
      gemiddeldeScore: score(r.GEMIDDELDE_UITSLAG),
      leerlingen: show(countOf(r.AANTAL_LEERLINGEN)),
      ontheffingen: r.AANTAL_ONTHEFFINGEN === null ? 0 : show(countOf(r.AANTAL_ONTHEFFINGEN)),
    }));
}

/** DUO leaves the score empty, or writes -1, for a group it hides: no score, never 0. */
function score(v: unknown): number | null {
  const n = v === null || v === "" ? Number.NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Advice codes with their names, where a code has one. */
function named(rows: Out[]): Out[] {
  return rows.map(({ adviescode, ...years }) => ({ adviescode, advies: adviceName(Number(adviescode)), ...years }));
}

function countOf(v: unknown): Count {
  const c = emptyCount();
  add(c, cell(v));
  return c;
}

export function prognosis(rows: readonly Row[]): Out[] {
  const by = new Map<number, number>();
  for (const r of rows) by.set(Number(r.JAAR), (by.get(Number(r.JAAR)) ?? 0) + Number(r.PROGNOSEAANTALLEN));
  return [...by]
    .sort(([a], [b]) => a - b)
    .slice(0, 10)
    .map(([y, n]) => ({ schooljaar: schoolYear(y), prognose: round(n, 0) }));
}

/** A failing part becomes a note in its place: the rest of the profile stays. */
function part<R>(effect: Effect.Effect<readonly Out[], DuoError, R>) {
  return effect.pipe(
    Effect.map((rows): unknown => (rows.length > 0 ? rows : "geen cijfers voor deze vestiging")),
    Effect.catchTags({
      UpstreamError: (e: UpstreamError) => Effect.succeed<unknown>({ fout: e.message }),
      SourceUnavailable: (_e: SourceUnavailable) => Effect.succeed<unknown>({ fout: "DUO is temporarily unavailable" }),
    }),
  );
}

const poParts = Effect.fn("duo.poParts")(function* (s: School, jaren: number) {
  const filters: Filters = { INSTELLINGSCODE: [s.brin.slice(0, 4)], VESTIGINGSCODE: [s.brin.slice(4)] };
  const of = (t: Table, shape: (rows: Row[]) => Out[]) => part(Effect.map(allRows(t.dataset, t.resource, { filters }), shape));
  return yield* Effect.all(
    {
      leerlingen: of(PO_TABLES.leerlingen, (r) => perYear(r, "PEILJAAR", "AANTAL_LEERLINGEN", jaren)),
      schooladviezen: of(PO_TABLES.advies, (r) => named(pivot(r, "ADVIES", "adviescode", jaren))),
      doorstroomtoets: of(PO_TABLES.eindtoets, (r) => finalTests(r, jaren)),
      referentieniveaus: of(PO_TABLES.referentieniveaus, (r) => pivot(r, "REFERENTIENIVEAU", "niveau", jaren)),
      zittenblijversLeerjaar8: of(PO_TABLES.zittenblijvers, (r) => perYear(r, "PEILJAAR", "AANTAL_LEERLINGEN", jaren)),
      prognoseLeerlingen: of(PO_TABLES.prognose, prognosis),
    },
    { concurrency: 8 },
  );
});

/** Exam figures of one location per school year and school type. */
export function schoolExams(data: ExamData, brin: string, jaren: number): Out[] {
  const rows = data.rows.filter((r) => r.brin === brin);
  const years = data.years.map((_, i) => i).slice(-jaren);
  const out: Out[] = [];
  for (const type of [...new Set(rows.map((r) => r.type))].sort()) {
    const { groups } = groupExams(rows.filter((r) => r.type === type), { per: "jaar", sex: "totaal", years, data: data.years, provincies: new Map() });
    for (const g of groups) out.push({ ...g.label, onderwijstype: type, kandidaten: show(g.exam.candidates), geslaagd: show(g.exam.passed), percentage: passRate(g.exam) });
  }
  return out;
}

const EXAMS_NOT_FETCHED = (brin: string) =>
  `niet opgehaald: exam results are one file download from duo.nl. Ask for them with examens=true, or use duo_exams with school="${brin}".`;

const voParts = Effect.fn("duo.voParts")(function* (s: School, jaren: number, examens: boolean) {
  const filters: Filters = { "BRIN NUMMER": [s.brin.slice(0, 4)], VESTIGINGSNUMMER: [String(Number(s.brin.slice(4)))] };
  return yield* Effect.all(
    {
      examens: examens ? part(Effect.map(examData(), (d) => schoolExams(d, s.brin, jaren))) : Effect.succeed<unknown>(EXAMS_NOT_FETCHED(s.brin)),
      leerlingenOud: part(Effect.map(allRows(VO_PUPILS.dataset, VO_PUPILS.resource, { filters }), (r) => perYear(r, "SCHOOLJAAR", "AANTAL LEERLINGEN", jaren, true))),
    },
    { concurrency: 2 },
  );
});

const PO_NOTES = [
  "A school year starts on 1 October of the count year. Prognoses are estimates by DUO and get less certain further ahead.",
  ADVICE_NOTE,
  "doorstroomtoets scores are raw averages per test (each test has its own scale) and can differ from scholenopdekaart.nl; gemiddeldeScore null: DUO gives none.",
  "zittenblijvers counts only pupils of 12 or older still in group 8, not all repeaters.",
];
const VO_NOTES = ["leerlingenOud comes from a DUO table that ends in an old school year (see the years): not the current size."];
const EXAM_NOTE = "Exam pass rates come from candidates and passes; DUO's percentage per cell narrows the rate where a count is hidden.";

export const schoolRun = Effect.fn("duo.school")(function* (input: { school: string; niveau?: Niveau | undefined; jaren: number; examens?: boolean | undefined }) {
  const found = pickSchool(yield* loadSchools(input.niveau, brinCode(input.school)), input.school);
  if ("_tag" in found) return yield* Effect.fail(found);
  const { gemeentecode, ...school } = found;
  const head = { school: { ...school, gemeentecode: `GM${gemeentecode}` } };
  if (found.niveau === "bo" || found.niveau === "so") {
    return { ...head, ...(yield* poParts(found, input.jaren)), notes: [...PO_NOTES, SMALL_NOTE] };
  }
  if (found.niveau === "vo") {
    const examens = input.examens === true;
    return { ...head, ...(yield* voParts(found, input.jaren, examens)), notes: [...(examens ? [EXAM_NOTE] : []), ...VO_NOTES, SMALL_NOTE] };
  }
  return { ...head, notes: [`Student and graduate numbers: duo_students with instelling="${found.brin}".`] };
});
