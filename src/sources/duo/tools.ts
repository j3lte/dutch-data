/** Tool definitions for DUO Onderwijsdata: names, descriptions and input schemas (what the model sees). Recipes live in the duo skill. */
import { Schema } from "effect";
import { intDefault, optBool, optInt, optOneOf, optStr, optStrList, oneOf, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { DEFAULT_MIN_CANDIDATES, EXAM_GROUPS, examsRun, SEXES } from "./exams.ts";
import { schoolRun } from "./profile.ts";
import { queryRun } from "./query.ts";
import { NIVEAUS, schoolsRun } from "./schools.ts";
import { MEASURES, SECTORS, STUDENT_GROUPS, studentsRun } from "./students.ts";

/** A name or search text needs a letter or digit: "!!" would match everything. */
const WORDS = { trim: true, pattern: /[\p{L}\p{N}]/u, message: "give at least one word or number" } as const;
const name = (description: string) => optStr(description, { ...WORDS, min: 1 });
const gemeente = () => name("Municipality name or GM code (GM0153)");
const provincie = () => optOneOf("Province", PROVINCIES);

const schoolsTool = defineTool({
  name: "duo_schools",
  title: "Find Dutch schools",
  description:
    "Schools and institutions in the Netherlands (DUO): primary (bo), special (so), secondary (vo), mbo, hbo/wo (ho), with address, " +
    "board, denomination, website and BRIN code. Filter by name, place or board.",
  parameters: Schema.Struct({
    zoek: name("Words of the school name (prefixes match)"),
    gemeente: gemeente(),
    plaats: name("Town"),
    postcode: name("Postcode or its start: 7511"),
    niveau: optOneOf("Kind of education", NIVEAUS),
    denominatie: name("Openbaar, Rooms-Katholiek, Protestants-Christelijk, …"),
    bestuur: name("Words of the school board name"),
    limit: intDefault("Rows", 25, { min: 1, max: 100 }),
    offset: optInt("Skip this many rows: use `volgende`", { min: 0 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => schoolsRun(input),
});

const schoolTool = defineTool({
  name: "duo_school",
  title: "Figures of one school",
  description:
    "One school by BRIN code or name: address and board; primary: pupils per year, advice to secondary school, doorstroomtoets, " +
    "reference levels, group 8 repeaters, prognosis; secondary: old pupil counts; exam pass rates need examens=true.",
  parameters: Schema.Struct({
    school: str("BRIN code (00AH or 00AH00) or name", { ...WORDS, min: 2 }),
    niveau: optOneOf("Narrows a name", NIVEAUS),
    jaren: intDefault("School years per series", 5, { min: 1, max: 15 }),
    examens: optBool("Secondary: download the exam file for pass rates; only when results are asked"),
  }),
  readOnly: true,
  positional: ["school"],
  deadlineSeconds: 180,
  handler: (input) => schoolRun(input),
});

const examsTool = defineTool({
  name: "duo_exams",
  title: "School exam pass rates",
  description:
    "Secondary school final exams (vmbo, havo, vwo; last five school years): candidates, passed, pass rate per school, municipality, " +
    "province, type, profile or year. per=school or gemeente ranks.",
  parameters: Schema.Struct({
    school: name("BRIN code or words of one school's name"),
    gemeente: gemeente(),
    provincie: provincie(),
    onderwijstype: optOneOf("School type", ["vmbo", "havo", "vwo"]),
    profiel: name("Words of the profile or programme: N&T"),
    jaar: optInt("School year by its first year: 2024 = 2024-2025. Default newest", { min: 2000, max: 2100 }),
    geslacht: optOneOf("Default totaal", SEXES),
    per: optOneOf("One row per (default onderwijstype)", EXAM_GROUPS),
    minKandidaten: intDefault("Candidates needed to be ranked", DEFAULT_MIN_CANDIDATES, { min: 1, max: 100_000 }),
    volgorde: optOneOf("Default hoog (best first)", ["hoog", "laag"]),
    limit: intDefault("Rows", 25, { min: 1, max: 500 }),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => examsRun(input),
});

const studentsTool = defineTool({
  name: "duo_students",
  title: "mbo, hbo and university students",
  description:
    "Students at mbo, hbo and wo (university): enrolled, first-years, graduates or enrolments, by institution, municipality, province, " +
    "sector, programme, sex or year.",
  parameters: Schema.Struct({
    onderwijs: oneOf("ho = hbo and wo together", SECTORS),
    maat: optOneOf("Default ingeschreven (persons); inschrijvingen counts second enrolments too (hbo/wo)", MEASURES),
    per: optOneOf("One row per (default jaar: a series)", STUDENT_GROUPS),
    instelling: name("BRIN code or words of the institution name"),
    gemeente: gemeente(),
    provincie: provincie(),
    onderdeel: name("Sector: TECHNIEK, ECONOMIE, RECHT, …; mbo: sectorkamer"),
    opleiding: name("Words of the programme name"),
    geslacht: optOneOf("Sex", ["man", "vrouw"]),
    jaar: optInt("Year (study year by its first year; diploma year). Default newest", { min: 2000, max: 2100 }),
    limit: intDefault("Rows", 25, { min: 1, max: 500 }),
  }),
  readOnly: true,
  positional: ["onderwijs"],
  deadlineSeconds: 180,
  handler: ({ maat, per, ...input }) => studentsRun({ ...input, maat: maat ?? "ingeschreven", per: per ?? "jaar" }),
});

const queryTool = defineTool({
  name: "duo_query",
  title: "Query any DUO education table",
  description:
    "Any other DUO open education table (forecasts, inspection ratings, funding, pupils by age or postcode, …): without dataset lists " +
    "datasets; schema=true shows columns; then filter, search, sort and page rows. No sums.",
  parameters: Schema.Struct({
    dataset: name("Dataset name from the list"),
    tabel: name("Table name (words suffice) when the dataset has several"),
    schema: optBool("Columns and a sample row"),
    filter: optStrList('"COLUMN=value"; repeat a column for either value'),
    zoek: name("Without dataset: words of its name. With: words in any column, word* for prefixes"),
    kolommen: optStrList("Columns to return"),
    sorteer: name('"COLUMN" or "COLUMN desc"'),
    limit: intDefault("Rows", 20, { min: 1, max: 200 }),
    offset: optInt("Skip this many rows: use `volgende`", { min: 0 }),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  handler: (input) => queryRun(input),
});

export const tools: ToolDef[] = [schoolsTool, schoolTool, examsTool, studentsTool, queryTool];
