/**
 * mbo, hbo and wo students from DUO's counts per institution. Every table is small enough to read whole; filtering and
 * summing happen here. For hbo and wo the "geslacht", "niveau opleiding" and "opleidingsvorm" tables describe the same
 * people (totals overlap within the small-cell ranges), so exactly one table is used per sector: never add two.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { fold } from "../../lib/closest.ts";
import { officialProvince, type Provincie } from "../../lib/provinces.ts";
import { add, cell, emptyCount, show, SMALL_NOTE, type Count } from "./cells.ts";
import { allRows, datasets, text, unknown, type DuoError, type DuoServices, type Row } from "./client.ts";
import { placeKey, provinces, resolveGemeente, type Gemeente } from "./places.ts";
import { nameTest } from "./schools.ts";

export const SECTORS = ["mbo", "hbo", "wo", "ho"] as const;
export type Sector = (typeof SECTORS)[number];
export const MEASURES = ["ingeschreven", "eerstejaars", "gediplomeerd", "inschrijvingen"] as const;
export type Measure = (typeof MEASURES)[number];
export const STUDENT_GROUPS = ["jaar", "instelling", "gemeente", "provincie", "onderdeel", "opleiding", "geslacht", "opleidingsvorm", "niveau"] as const;
export type StudentGroup = (typeof STUDENT_GROUPS)[number];

/** One count cell with what it describes; a column the table lacks is "". */
export interface Student {
  jaar: number;
  brin: string;
  instelling: string;
  gemeente: string;
  gemeentecode: string;
  provincie: string;
  onderdeel: string;
  opleiding: string;
  geslacht: string;
  opleidingsvorm: string;
  niveau: string;
  n: number | "<5";
}

export interface StudentsInput {
  onderwijs: Sector;
  maat: Measure;
  per: StudentGroup;
  instelling?: string | undefined;
  gemeente?: string | undefined;
  provincie?: Provincie | undefined;
  onderdeel?: string | undefined;
  opleiding?: string | undefined;
  geslacht?: "man" | "vrouw" | undefined;
  jaar?: number | undefined;
  limit: number;
}

type Needs = { sex: boolean; programme: boolean };

function needs(q: StudentsInput): Needs {
  return { sex: q.geslacht !== undefined || q.per === "geslacht", programme: q.opleiding !== undefined || q.per === "opleiding" };
}

interface HoSet {
  dataset: string;
  what: string;
  column: string;
}

const HO: Record<Measure, HoSet> = {
  ingeschreven: { dataset: "p01hoinges", what: "Ingeschrevenen", column: "AANTAL_INGESCHREVENEN" },
  eerstejaars: { dataset: "p02ho1ejrs", what: "Eerstejaarsingeschrevenen", column: "AANTAL_EERSTEJAARS_INGESCHREVENEN" },
  inschrijvingen: { dataset: "p03hoinschr", what: "Inschrijvingen", column: "AANTAL_INSCHRIJVINGEN" },
  gediplomeerd: { dataset: "p04hogdipl", what: "Gediplomeerden", column: "AANTAL_GEDIPLOMEERDEN" },
};

type Variant = "inclusief geslacht" | "niveau opleiding" | "inclusief opleidingsvorm";

export function hoVariant(q: StudentsInput): Variant | ToolInputError {
  const { sex, programme } = needs(q);
  if (sex && (programme || q.per === "opleidingsvorm")) {
    return inputError("DUO has no hbo/wo table with both sex and programme or study form", "drop geslacht, or drop opleiding / per=opleidingsvorm");
  }
  if (programme && q.per === "opleidingsvorm") return inputError("DUO has no hbo/wo table with both programme and study form", "choose one of them");
  if (sex) return "inclusief geslacht";
  return programme ? "niveau opleiding" : "inclusief opleidingsvorm";
}

/** The table of one sector and variant; DUO appends words to some names, so the start and the variant identify it. */
export function hoTableName(names: readonly string[], what: string, sector: "hbo" | "wo", variant: Variant): string | undefined {
  const start = `${what} ${sector === "hbo" ? "hoger beroepsonderwijs" : "wetenschappelijk onderwijs"} ${variant}`.toLowerCase();
  return names.find((n) => n.toLowerCase().startsWith(start));
}

export function hoRow(sector: "hbo" | "wo", column: string, r: Row): Student {
  return {
    jaar: Number(r.STUDIEJAAR ?? r.DIPLOMAJAAR),
    brin: text(r.INSTELLINGSCODE_ACTUEEL),
    instelling: text(r.INSTELLINGSNAAM_ACTUEEL),
    gemeente: text(r.GEMEENTENAAM),
    gemeentecode: text(r.GEMEENTENUMMER).padStart(4, "0"),
    provincie: text(r.PROVINCIENAAM),
    onderdeel: text(r.ONDERDEEL),
    opleiding: text(r.OPLEIDINGSNAAM_ACTUEEL),
    geslacht: text(r.GESLACHT).toLowerCase(),
    opleidingsvorm: text(r.OPLEIDINGSVORM),
    niveau: text(r.TYPE_HOGER_ONDERWIJS ?? r.SOORT_DIPLOMA) || sector,
    n: cell(r[column]),
  };
}

const hoRows = Effect.fn("duo.hoRows")(function* (q: StudentsInput): Effect.fn.Return<Student[], DuoError, DuoServices> {
  const variant = hoVariant(q);
  if (typeof variant !== "string") return yield* Effect.fail(variant);
  const set = HO[q.maat];
  const names = (yield* datasets()).find((d) => d.name === set.dataset)?.resources.map((r) => r.name) ?? [];
  const sectors = q.onderwijs === "ho" ? (["hbo", "wo"] as const) : ([q.onderwijs as "hbo" | "wo"] as const);
  const parts = yield* Effect.forEach(
    sectors,
    (s) => Effect.map(allRows(set.dataset, hoTableName(names, set.what, s, variant) ?? `${set.what} ${s} ${variant}`), (rows) => rows.map((r) => hoRow(s, set.column, r))),
    { concurrency: 2 },
  );
  return parts.flat();
});

const MBO = "mbo-studenten-per-instelling";
const MBO_TOTALS = "Studenten per instelling bevoegd gezag plaats gemeente provincie van de instelling en leerweg";
const MBO_DETAIL = "Studenten per instelling plaats van de instelling sectorkamer leerweg opleiding niveau geslacht";
const LEERWEGEN = ["BBL", "BOLDT", "BOLVT", "EX"] as const;
const SEX_COLUMN = /^(?:DIP)?(MAN|VROUW)(\d{4})$/;

interface Place {
  gemeente: string;
  gemeentecode: string;
  provincie: string;
}

const NO_PLACE: Place = { gemeente: "", gemeentecode: "", provincie: "" };

function student(part: Partial<Student> & { jaar: number; n: number | "<5" }): Student {
  return { brin: "", instelling: "", ...NO_PLACE, onderdeel: "", opleiding: "", geslacht: "", opleidingsvorm: "", niveau: "", ...part };
}

/** The totals table: one row per institution and year, one column per leerweg. */
export function mboTotals(rows: readonly Row[]): Student[] {
  return rows.flatMap((r) =>
    LEERWEGEN.map((l) =>
      student({
        jaar: Number(r.JAAR),
        brin: text(r.INSTELLINGSCODE),
        instelling: text(r.INSTELLINGSNAAM),
        gemeente: text(r["GEMEENTE INSTELLING"]),
        gemeentecode: text(r["GEMEENTENUMMER INSTELLING"]).padStart(4, "0"),
        provincie: text(r["PROVINCIE INSTELLING"]),
        opleidingsvorm: l,
        n: cell(r[l]),
      }),
    ),
  );
}

/** A wide table (one column per sex and year) as one row per non-empty cell. */
export function mboWide(rows: readonly Row[], places: ReadonlyMap<string, Place>): Student[] {
  const out: Student[] = [];
  for (const r of rows) {
    const brin = text(r.INSTELLINGSCODE);
    const base = {
      brin,
      instelling: text(r.INSTELLINGSNAAM),
      ...(places.get(brin) ?? NO_PLACE),
      onderdeel: text(r["SECTORKAMER NAAM"]),
      opleiding: text(r["ERKENDE OPLEIDING NAAM"]),
      opleidingsvorm: text(r.LEERWEG),
      niveau: text(r.NIVEAU),
    };
    for (const k in r) {
      const m = SEX_COLUMN.exec(k);
      if (!m) continue;
      const n = cell(r[k]);
      if (n !== 0) out.push(student({ ...base, jaar: Number(m[2]), geslacht: (m[1] as string).toLowerCase(), n }));
    }
  }
  return out;
}

function placesOf(totals: readonly Student[]): Map<string, Place> {
  return new Map(totals.map((s) => [s.brin, { gemeente: s.gemeente, gemeentecode: s.gemeentecode, provincie: s.provincie }]));
}

const YEAR_PREFIX = /^(\d{4}) .*met-soorten-instroom$/;

/** New in mbo in one year (instroom mbo = J): the per-year files of DUO. */
const mboStarters = Effect.fn("duo.mboStarters")(function* (jaar: number | undefined, places: ReadonlyMap<string, Place>, names: ReadonlyMap<string, string>): Effect.fn.Return<Student[], DuoError, DuoServices> {
  const dataset = "instromende-mbo-studenten";
  const resources = (yield* datasets()).find((d) => d.name === dataset)?.resources ?? [];
  const years = new Map(resources.flatMap((r) => (YEAR_PREFIX.exec(r.name)?.[1] ? [[Number(YEAR_PREFIX.exec(r.name)?.[1]), r.name] as const] : [])));
  const year = jaar ?? Math.max(...years.keys());
  const resource = years.get(year);
  if (!resource) return yield* Effect.fail(inputError(`no mbo first-year figures for ${year}`, `years: ${[...years.keys()].sort().join(", ")}`));
  const rows = yield* allRows(dataset, resource, {
    filters: { "INSTROOM MBO": ["J"] },
    fields: ["INSTELLINGSCODE", "NIVEAU", "LEERWEG", "BEROEPSOPLEIDING NAAM", "AANTAL"],
  });
  return rows.map((r) => {
    const brin = text(r.INSTELLINGSCODE);
    return student({
      jaar: year,
      brin,
      instelling: names.get(brin) ?? brin,
      ...(places.get(brin) ?? NO_PLACE),
      opleiding: text(r["BEROEPSOPLEIDING NAAM"]),
      opleidingsvorm: text(r.LEERWEG),
      niveau: text(r.NIVEAU),
      n: cell(r.AANTAL),
    });
  });
});

export function mboRefusal(q: StudentsInput): ToolInputError | undefined {
  if (q.maat === "inschrijvingen") return inputError("mbo has no inschrijvingen table", "maat: ingeschreven, eerstejaars or gediplomeerd");
  if (q.maat !== "eerstejaars") return undefined;
  if (needs(q).sex || q.onderdeel || q.per === "onderdeel") return inputError("mbo first-year figures have no geslacht or onderdeel", "drop it, or use maat=ingeschreven or gediplomeerd");
  return undefined;
}

interface Loaded {
  rows: Student[];
  /** mbo: the same students from the table that does not split them, so a total has no more hidden cells than needed. */
  undivided?: Student[];
  /** mbo: the totals table, to name institutions. */
  institutions?: Student[];
}

const mboRows = Effect.fn("duo.mboRows")(function* (q: StudentsInput): Effect.fn.Return<Loaded, DuoError, DuoServices> {
  const refusal = mboRefusal(q);
  if (refusal) return yield* Effect.fail(refusal);
  const totals = mboTotals(yield* allRows(MBO, MBO_TOTALS));
  const places = placesOf(totals);
  const institutions = totals;
  if (q.maat === "eerstejaars") return { rows: yield* mboStarters(q.jaar, places, new Map(totals.map((s) => [s.brin, s.instelling]))), institutions };
  if (q.maat === "gediplomeerd") return { rows: mboWide(yield* allRows("gediplomeerde-mbo-studenten", "Gediplomeerden"), places), institutions };
  const detail = needs(q).sex || needs(q).programme || q.onderdeel !== undefined || q.per === "onderdeel" || q.per === "niveau";
  if (!detail) return { rows: totals, institutions };
  const rows = mboWide(yield* allRows(MBO, MBO_DETAIL), places);
  const split = q.geslacht !== undefined || q.onderdeel !== undefined || q.opleiding !== undefined;
  return { rows, institutions, ...(split ? {} : { undivided: totals }) };
});

type Test = (s: Student) => boolean;

type NameKey = "instelling" | "onderdeel" | "opleiding";

function values(rows: readonly Student[], key: NameKey): string[] {
  return [...new Set(rows.map((r) => r[key]).filter(Boolean))];
}

/** One institution, never a sum of several: a BRIN code, else the exact name, else words that match only one. */
function institution(rows: readonly Student[], input: string): Test | ToolInputError {
  const code = input.trim().toUpperCase();
  if (rows.some((r) => r.brin === code)) return (s) => s.brin === code;
  const exact = rows.filter((r) => fold(r.instelling) === fold(input));
  const match = nameTest(input);
  const hits = new Map((exact.length > 0 ? exact : rows.filter((r) => match(r.instelling))).map((r) => [r.brin, `${r.brin} ${r.instelling}`]));
  const [first, second] = hits.keys();
  if (first === undefined) return unknown("instelling", input, values(rows, "instelling"));
  if (second !== undefined) return inputError(`"${input}" matches ${hits.size} institutions`, `give one code or the full name: ${[...hits.values()].slice(0, 10).join("; ")}`);
  return (s) => s.brin === first;
}

function nameFilter(rows: readonly Student[], key: "onderdeel" | "opleiding", input: string): Test | ToolInputError {
  const match = nameTest(input);
  if (rows.some((r) => match(r[key]))) return (s) => match(s[key]);
  return unknown(key, input, values(rows, key));
}

/** Which institution, sectors and programmes a filter took: words can match another name than the user meant. */
export function matchedNames(rows: readonly Student[], q: StudentsInput): { instelling?: string; onderdelen?: string[]; opleidingen?: string[] } {
  const list = (key: NameKey) => values(rows, key).sort((a, b) => a.localeCompare(b, "nl"));
  const capped = (all: string[]) => (all.length > 20 ? [...all.slice(0, 20), `… and ${all.length - 20} more`] : all);
  const [taken] = q.instelling ? rows : [];
  return { ...(taken ? { instelling: `${taken.brin} ${taken.instelling}` } : {}), ...(q.onderdeel ? { onderdelen: capped(list("onderdeel")) } : {}), ...(q.opleiding ? { opleidingen: capped(list("opleiding")) } : {}) };
}

export function filterStudents(rows: readonly Student[], q: StudentsInput, gemeente: Gemeente | undefined): Student[] | ToolInputError {
  const tests: (Test | ToolInputError)[] = [];
  if (q.instelling) tests.push(institution(rows, q.instelling));
  if (q.onderdeel) tests.push(nameFilter(rows, "onderdeel", q.onderdeel));
  if (q.opleiding) tests.push(nameFilter(rows, "opleiding", q.opleiding));
  if (gemeente) tests.push((s) => s.gemeentecode === gemeente.code);
  if (q.provincie) {
    const wanted = placeKey(officialProvince(q.provincie));
    tests.push((s) => placeKey(s.provincie) === wanted);
  }
  if (q.geslacht) tests.push((s) => s.geslacht === q.geslacht);
  const bad = tests.find((t) => typeof t !== "function");
  if (bad) return bad;
  return rows.filter((r) => (tests as Test[]).every((t) => t(r)));
}

function labelOf(s: Student, per: StudentGroup): Record<string, string | number> {
  if (per === "jaar") return { jaar: s.jaar };
  if (per === "instelling") return { brin: s.brin, instelling: s.instelling };
  return { [per]: s[per] };
}

export function sumStudents(rows: readonly Student[], per: StudentGroup): { rows: { label: Record<string, string | number>; count: Count }[]; total: Count } {
  const groups = new Map<string, { label: Record<string, string | number>; count: Count }>();
  const total = emptyCount();
  for (const r of rows) {
    const label = labelOf(r, per);
    const key = Object.values(label).join("|");
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { label, count: emptyCount() }));
    add(g.count, r.n);
    add(total, r.n);
  }
  const out = [...groups.values()];
  out.sort(per === "jaar" ? (a, b) => Number(a.label.jaar) - Number(b.label.jaar) : (a, b) => b.count.max - a.count.max);
  return { rows: out, total };
}

/** The rows of one year (the newest unless asked), or all of them for a series. */
export function ofYear(rows: readonly Student[], q: StudentsInput, years: readonly number[]): { rows: readonly Student[]; jaar?: number } | ToolInputError {
  if (q.jaar === undefined && q.per === "jaar") return { rows };
  const jaar = q.jaar ?? years.at(-1);
  if (jaar === undefined || !years.includes(jaar)) return inputError(`no figures for jaar ${q.jaar ?? ""}`, `years in this table: ${years.join(", ")}`);
  return { rows: rows.filter((r) => r.jaar === jaar), jaar };
}

const EXPLAIN: Record<Measure, string> = {
  ingeschreven: "ingeschrevenen counts persons (main enrolment)",
  eerstejaars: "first-years",
  gediplomeerd: "graduates",
  inschrijvingen: "inschrijvingen counts enrolments, including second ones: more than the number of persons",
};

export function studentNotes(q: StudentsInput): string[] {
  const out = [`Measure: ${EXPLAIN[q.maat]}.`];
  if (q.onderwijs === "mbo") {
    out.push("jaar is the count date 1 October (school year starting then); the newest year may be provisional. Gemeente and provincie are the institution's, not where students live. opleidingsvorm is the leerweg.");
    if (q.maat === "eerstejaars") out.push("First-years are students new to mbo; one year per call.");
  } else {
    out.push(q.maat === "gediplomeerd" ? "jaar is the diploma year." : "jaar is the study year by its first calendar year (2024 = 2024-2025).");
    if (q.maat === "eerstejaars") out.push("First-years are people new to higher education as a whole (hbo and wo together, each counted once); hbo masters are left out.");
    out.push("Funded institutions only; private (aangewezen) ones are not in these figures. opleidingsvorm: VT full-time, DT part-time, DU dual.");
  }
  return out;
}

/** mbo figures are filed under the institution's own municipality: an empty one says where the nearby ones are. */
const elsewhere = Effect.fn("duo.elsewhere")(function* (gemeente: Gemeente, institutions: readonly Student[]): Effect.fn.Return<string, DuoError, DuoServices> {
  const province = (yield* provinces()).get(placeKey(gemeente.naam)) ?? "";
  const near = new Set(institutions.filter((s) => placeKey(s.provincie) === placeKey(province)).map((s) => `${s.instelling} (${s.gemeente})`));
  const listed = near.size > 0 ? ` Registered in ${province}: ${[...near].slice(0, 8).join("; ")}.` : "";
  return `mbo figures are filed under the municipality an institution is registered in, not where it teaches: ask with instelling.${listed}`;
});

/** The total: from the undivided table when the rows only split it, else the sum of the rows. */
function totalOf(q: StudentsInput, loaded: Loaded, gemeente: Gemeente | undefined, jaar: number | undefined, sum: Count): Count {
  if (!loaded.undivided) return sum;
  const found = filterStudents(loaded.undivided, q, gemeente);
  if (!Array.isArray(found)) return sum;
  const total = emptyCount();
  for (const r of found) if (jaar === undefined || r.jaar === jaar) add(total, r.n);
  return total;
}

export const studentsRun = Effect.fn("duo.students")(function* (q: StudentsInput) {
  const gemeente = q.gemeente ? yield* resolveGemeente(q.gemeente) : undefined;
  const loaded: Loaded = q.onderwijs === "mbo" ? yield* mboRows(q) : { rows: yield* hoRows(q) };
  const years = [...new Set(loaded.rows.map((r) => r.jaar))].sort((a, b) => a - b);
  const picked = ofYear(loaded.rows, q, years);
  if ("_tag" in picked) return yield* Effect.fail(picked);
  const found = filterStudents(picked.rows, q, gemeente);
  if (!Array.isArray(found)) return yield* Effect.fail(found);
  const summed = sumStudents(found, q.per);
  const { rows } = summed;
  const total = totalOf(q, loaded, gemeente, picked.jaar, summed.total);
  const shown = rows.slice(0, q.limit);
  const ranged = summed.total.min !== summed.total.max;
  const away = rows.length === 0 && gemeente && loaded.institutions ? [yield* elsewhere(gemeente, loaded.institutions)] : [];
  return {
    onderwijs: q.onderwijs,
    maat: q.maat,
    ...(picked.jaar === undefined ? {} : { jaar: picked.jaar }),
    ...(gemeente ? { gemeente: gemeente.naam } : {}),
    ...matchedNames(found, q),
    ...(q.per === "jaar" ? {} : { totaal: show(total) }),
    ...(shown.length < rows.length ? { afgekapt: `${shown.length} of ${rows.length} rows; raise limit for more` } : {}),
    rows: shown.map((g) => ({ ...g.label, aantal: show(g.count) })),
    notes: [...studentNotes(q), ...(ranged ? [SMALL_NOTE] : []), ...(rows.length === 0 ? ["No students match this selection.", ...away] : [])],
  };
});
