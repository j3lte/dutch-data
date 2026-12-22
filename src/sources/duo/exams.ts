/**
 * Exam candidates and passes per school location, profile and sex: the one file download of this source
 * (duo.nl "examenkandidaten en geslaagden", five school years), fetched only for an exam question and kept 7 days as
 * shaped rows. Rates are computed from candidates and passes, never from the file's percentages.
 */
import { Clock, Effect } from "effect";
import type { Scope } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { splitCsvLine } from "../../lib/csv.ts";
import { dayAt } from "../../lib/dates.ts";
import { officialProvince, type Provincie } from "../../lib/provinces.ts";
import { addExam, cell, emptyExam, lowestRate, passRate, show, SMALL_NOTE, type Exam } from "./cells.ts";
import { changed, SOURCE, text, THROTTLE, unknown, type DuoError, type DuoServices } from "./client.ts";
import { placeKey, resolveGemeente } from "./places.ts";
import { loadSchools, nameTest } from "./schools.ts";

export const EXAM_TTL = 7 * 86_400;
export const EXAM_PAGE = "https://duo.nl/open_onderwijsdata/voortgezet-onderwijs/aantal-leerlingen/examenkandidaten-en-geslaagden.jsp";
const EXAM_FILES = "https://duo.nl/open_onderwijsdata/images/examenkandidaten-en-geslaagden-";
export const MAX_EXAM_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MIN_CANDIDATES = 20;

export const SEXES = ["totaal", "man", "vrouw"] as const;
export type Sex = (typeof SEXES)[number];
export const EXAM_GROUPS = ["school", "gemeente", "provincie", "onderwijstype", "profiel", "jaar"] as const;
export type ExamGroup = (typeof EXAM_GROUPS)[number];

export interface ExamRow {
  brin: string;
  naam: string;
  gemeente: string;
  type: string;
  profiel: string;
  /** Per school year: candidates and passes for totaal, man and vrouw (in SEXES order). */
  jaren: (number | "<5")[][];
}

export interface ExamData {
  /** First school year of each entry of `ExamRow.jaren`, ascending. */
  years: number[];
  rows: ExamRow[];
}

const YEAR_COLUMN = /^EXAMENKANDIDATEN SCHOOLJAAR (\d{4})-\d{4} - TOTAAL$/;

/** Where each year's six numbers are, by header name. */
function columns(header: readonly string[]): { years: number[]; at: number[][] } {
  const index = new Map(header.map((h, i) => [h, i]));
  const years = header.flatMap((h) => {
    const y = YEAR_COLUMN.exec(h)?.[1];
    return y ? [Number(y)] : [];
  });
  years.sort((a, b) => a - b);
  const at = years.map((y) =>
    SEXES.flatMap((s) => ["EXAMENKANDIDATEN", "GESLAAGDEN"].map((c) => index.get(`${c} SCHOOLJAAR ${y}-${y + 1} - ${s.toUpperCase()}`) ?? -1)),
  );
  return { years, at };
}

const NEEDED = ["VESTIGINGSCODE", "INSTELLINGSNAAM VESTIGING", "GEMEENTENAAM", "ONDERWIJSTYPE VO", "OPLEIDINGSNAAM"];

/** The exam CSV as rows; undefined when it is not that file. */
export function parseExams(csv: string): ExamData | undefined {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "", ";");
  const names = NEEDED.map((n) => header.indexOf(n));
  const { years, at } = columns(header);
  if (names.includes(-1) || years.length === 0 || at.some((cols) => cols.includes(-1))) return undefined;
  const [brin, naam, gemeente, type, profiel] = names as [number, number, number, number, number];
  const rows: ExamRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const c = splitCsvLine(lines[i] as string, ";");
    rows.push({
      brin: text(c[brin]),
      naam: text(c[naam]),
      gemeente: text(c[gemeente]),
      type: text(c[type]),
      profiel: text(c[profiel]),
      jaren: at.map((cols) => cols.map((k) => cell(c[k]))),
    });
  }
  return { years, rows };
}

function fileSpec(endYear: number): RequestSpec {
  return {
    source: SOURCE,
    url: `${EXAM_FILES}${endYear - 5}-${endYear}.csv`,
    throttle: THROTTLE,
    allowRedirect: (u) => u.hostname === "duo.nl",
    allowStatus: [404],
    maxBytes: MAX_EXAM_BYTES,
    timeoutMs: 60_000,
  };
}

/** One five-year window; undefined when DUO has no such file (it answers 200 with an HTML error page). */
const fetchWindow = Effect.fn("duo.examWindow")(function* (endYear: number): Effect.fn.Return<ExamData | undefined, DuoError, Upstream | Scope.Scope> {
  const up = yield* Upstream;
  const spec = fileSpec(endYear);
  const res = yield* up.request(spec);
  if (res.status === 404 || (res.headers["content-type"] ?? "").includes("html")) return undefined;
  return parseExams(yield* up.read(res, spec));
}, Effect.scoped);

/** The newest window: try the one ending this year, then up to two older ones. */
const fetchExams = Effect.fn("duo.fetchExams")(function* (thisYear: number): Effect.fn.Return<ExamData, DuoError, Upstream> {
  for (let end = thisYear; end > thisYear - 3; end--) {
    const data = yield* fetchWindow(end);
    if (data) return data;
  }
  return yield* Effect.fail(changed(`no exam file found; see ${EXAM_PAGE}`));
});

export const examData = Effect.fn("duo.examData")(function* (): Effect.fn.Return<ExamData, DuoError, DuoServices> {
  const cache = yield* Cache;
  const now = yield* Clock.currentTimeMillis;
  return yield* cache.cached({ source: SOURCE, key: "exams", ttlSeconds: EXAM_TTL }, fetchExams(Number(dayAt(now).slice(0, 4))));
});

export const schoolYear = (y: number): string => `${y}-${y + 1}`;

export interface ExamFilter {
  school?: string | undefined;
  gemeente?: string | undefined;
  provincie?: Provincie | undefined;
  onderwijstype?: string | undefined;
  profiel?: string | undefined;
}

const BRIN = /^\d{2}[A-Z]{2}(\d{2})?$/i;

/** The locations meant by a code or name: a name must point to one school (its locations together). */
export function schoolRows(rows: readonly ExamRow[], input: string): ExamRow[] | ToolInputError {
  const code = input.trim().toUpperCase();
  if (BRIN.test(code)) {
    const hit = rows.filter((r) => r.brin.startsWith(code));
    return hit.length > 0 ? hit : inputError(`no exam results for school "${input}"`, "only secondary schools with examinations are in the file; find codes with duo_schools niveau=vo");
  }
  const match = nameTest(input);
  const hit = rows.filter((r) => match(r.naam));
  if (hit.length === 0) return unknown("school", input, [...new Set(rows.map((r) => r.naam))], "find it with duo_schools niveau=vo");
  const schools = new Map(hit.map((r) => [r.brin.slice(0, 4), `${r.brin.slice(0, 4)} ${r.naam} (${r.gemeente})`]));
  if (schools.size === 1) return hit;
  return inputError(`"${input}" matches ${schools.size} schools`, `give one code: ${[...schools.values()].slice(0, 10).join("; ")}`);
}

/** Apply the filters that need only the file itself. */
export function filterExams(rows: readonly ExamRow[], f: ExamFilter, gemeente: string | undefined): ExamRow[] | ToolInputError {
  let out = f.school ? schoolRows(rows, f.school) : [...rows];
  if (!Array.isArray(out)) return out;
  if (gemeente) {
    const key = placeKey(gemeente);
    out = out.filter((r) => placeKey(r.gemeente) === key);
  }
  if (f.onderwijstype) out = out.filter((r) => r.type.toLowerCase() === f.onderwijstype);
  if (f.profiel) {
    const match = nameTest(f.profiel);
    if (!rows.some((r) => match(r.profiel))) return unknown("profiel", f.profiel, [...new Set(rows.map((r) => r.profiel))]);
    out = out.filter((r) => match(r.profiel));
  }
  return out;
}

interface Group {
  label: Record<string, string>;
  exam: Exam;
}

/** The columns that name a row's group. Schools and places keep the school types apart unless one was asked. */
function labelOf(r: ExamRow, per: ExamGroup, year: number, provincie: string): Record<string, string> {
  if (per === "school") return { brin: r.brin, school: r.naam, gemeente: r.gemeente, onderwijstype: r.type };
  if (per === "gemeente") return { gemeente: r.gemeente, onderwijstype: r.type };
  if (per === "provincie") return { provincie, onderwijstype: r.type };
  if (per === "profiel") return { profiel: r.profiel };
  if (per === "jaar") return { schooljaar: schoolYear(year) };
  return { onderwijstype: r.type };
}

export interface GroupRequest {
  per: ExamGroup;
  sex: Sex;
  /** Indexes into `ExamRow.jaren`. */
  years: readonly number[];
  data: readonly number[];
  provincies: ReadonlyMap<string, string>;
}

export function groupExams(rows: readonly ExamRow[], q: GroupRequest): { groups: Group[]; total: Exam } {
  const at = SEXES.indexOf(q.sex) * 2;
  const groups = new Map<string, Group>();
  const total = emptyExam();
  for (const r of rows) {
    for (const i of q.years) {
      const values = r.jaren[i] as (number | "<5")[];
      const candidates = values[at] as number | "<5";
      if (candidates === 0) continue;
      const label = labelOf(r, q.per, q.data[i] as number, q.provincies.get(r.brin) ?? "onbekend");
      const key = Object.values(label).join("|");
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { label, exam: emptyExam() }));
      addExam(group.exam, candidates, values[at + 1] as number | "<5");
      addExam(total, candidates, values[at + 1] as number | "<5");
    }
  }
  return { groups: [...groups.values()], total };
}

const figures = (e: Exam) => ({ kandidaten: show(e.candidates), geslaagd: show(e.passed), percentage: passRate(e) });
const RANKED: ReadonlySet<ExamGroup> = new Set(["school", "gemeente"]);

export interface ExamsInput extends ExamFilter {
  jaar?: number | undefined;
  geslacht?: Sex | undefined;
  per?: ExamGroup | undefined;
  minKandidaten: number;
  volgorde?: "hoog" | "laag" | undefined;
  limit: number;
}

/** Rows in order; rankings leave out groups under the minimum number of candidates. */
export function order(groups: readonly Group[], per: ExamGroup, minimum: number, direction: "hoog" | "laag"): { kept: Group[]; small: number } {
  if (!RANKED.has(per)) {
    return { kept: [...groups].sort((a, b) => Object.values(a.label).join("|").localeCompare(Object.values(b.label).join("|"), "nl")), small: 0 };
  }
  const sign = direction === "hoog" ? -1 : 1;
  const kept = groups.filter((g) => g.exam.candidates.min >= minimum).sort((a, b) => sign * (lowestRate(a.exam) - lowestRate(b.exam)) || b.exam.candidates.min - a.exam.candidates.min);
  return { kept, small: groups.length - kept.length };
}

const provinceMap = Effect.fn("duo.provinces")(function* (): Effect.fn.Return<Map<string, string>, DuoError, DuoServices> {
  return new Map((yield* loadSchools("vo")).map((s) => [s.brin, s.provincie]));
});

function yearIndexes(data: ExamData, per: ExamGroup, jaar: number | undefined): number[] | ToolInputError {
  if (jaar === undefined) return per === "jaar" ? data.years.map((_, i) => i) : [data.years.length - 1];
  const i = data.years.indexOf(jaar);
  const range = `${schoolYear(data.years[0] as number)} to ${schoolYear(data.years.at(-1) as number)}`;
  return i >= 0 ? [i] : inputError(`no exam figures for school year ${schoolYear(jaar)}`, `jaar is the first year of a school year; the file holds ${range}`);
}

/** Rows of one province; schools no longer in the address list cannot be placed. */
function inProvince(rows: ExamRow[], provincies: ReadonlyMap<string, string>, p: Provincie | undefined): ExamRow[] {
  if (!p) return rows;
  const wanted = placeKey(officialProvince(p));
  return rows.filter((r) => placeKey(provincies.get(r.brin) ?? "") === wanted);
}

function notes(o: { total: Exam; per: ExamGroup; small: number; minimum: number; provincie: boolean }): string[] {
  const out = [`Source file: ${EXAM_PAGE}. Passes count after the second sitting as DUO publishes them; percentages are computed here from candidates and passes.`];
  if (o.total.candidates.min !== o.total.candidates.max || o.total.passed.min !== o.total.passed.max) out.push(SMALL_NOTE);
  if (RANKED.has(o.per)) out.push(`Ranking: ${o.small} group(s) with fewer than ${o.minimum} candidates left out. Small groups differ a lot from year to year by chance.`);
  if (o.provincie) out.push("Province comes from the current address list: closed locations fall under 'onbekend' and outside a province filter.");
  return out;
}

export const examsRun = Effect.fn("duo.exams")(function* (input: ExamsInput) {
  const gemeente = input.gemeente ? yield* resolveGemeente(input.gemeente) : undefined;
  const data = yield* examData();
  const per = input.per ?? "onderwijstype";
  const years = yearIndexes(data, per, input.jaar);
  if (!Array.isArray(years)) return yield* Effect.fail(years);
  const found = filterExams(data.rows, input, gemeente?.naam);
  if (!Array.isArray(found)) return yield* Effect.fail(found);
  const needsProvince = per === "provincie" || input.provincie !== undefined;
  const provincies = needsProvince ? yield* provinceMap() : new Map<string, string>();
  const rows = inProvince(found, provincies, input.provincie);
  const { groups, total } = groupExams(rows, { per, sex: input.geslacht ?? "totaal", years, data: data.years, provincies });
  const { kept, small } = order(groups, per, input.minKandidaten, input.volgorde ?? "hoog");
  const shown = kept.slice(0, input.limit);
  return {
    schooljaar: years.map((i) => schoolYear(data.years[i] as number)).join(", "),
    ...(gemeente ? { gemeente: gemeente.naam } : {}),
    totaal: figures(total),
    ...(shown.length < kept.length ? { afgekapt: `${shown.length} of ${kept.length} rows; raise limit for more` } : {}),
    rows: shown.map((g) => ({ ...g.label, ...figures(g.exam) })),
    notes: [...notes({ total, per, small, minimum: input.minKandidaten, provincie: needsProvince }), ...(rows.length === 0 ? ["No secondary school exam candidates match this selection."] : [])],
  };
});
