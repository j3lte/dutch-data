/** School and institution locations from DUO's address lists (refreshed monthly), filtered here. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { fold } from "../../lib/closest.ts";
import { norm } from "../../lib/text.ts";
import { allRows, peekRows, text, unknown, type DuoError, type DuoServices, type Row } from "./client.ts";
import { placeKey, resolveGemeente } from "./places.ts";

export const NIVEAUS = ["bo", "so", "vo", "mbo", "ho"] as const;
export type Niveau = (typeof NIVEAUS)[number];

interface List {
  dataset: string;
  locations: string;
  boards: string;
  /** Column of the school's kind of education, if the list has one. */
  kind?: string;
  /** True for lists of locations (6-character code); mbo and ho list institutions. */
  vestigingen: boolean;
}

export const LISTS: Record<Niveau, List> = {
  bo: { dataset: "adressen_bo", locations: "Alle vestigingen in het basisonderwijs", boards: "Adressen bevoegde gezagen basisonderwijs", vestigingen: true },
  so: { dataset: "adressen_so", locations: "Adressen van vestigingen in het speciaal onderwijs", boards: "Adressen van besturen in het speciaal onderwijs", kind: "ONDERWIJS", vestigingen: true },
  vo: { dataset: "adressen_vo", locations: "Adressen van vestigingen in het voortgezet onderwijs", boards: "Adressen van besturen in het voortgezet onderwijs", kind: "ONDERWIJSSTRUCTUUR", vestigingen: true },
  mbo: { dataset: "adressen_mbo", locations: "Adressen instellingen", boards: "Adressen bevoegde gezagen mbo", kind: "MBO INSTELLINGSSOORT - NAAM", vestigingen: false },
  ho: { dataset: "adressen_ho", locations: "Adressen van instellingen in het hoger onderwijs", boards: "Adressen van besturen in het hoger onderwijs", kind: "SOORT HO", vestigingen: false },
};

export interface School {
  brin: string;
  naam: string;
  niveau: Niveau;
  adres: string;
  postcode: string;
  plaats: string;
  gemeente: string;
  gemeentecode: string;
  provincie: string;
  denominatie: string;
  onderwijs: string;
  telefoon: string;
  website: string;
  bestuur: string;
}

export function toSchool(niveau: Niveau, r: Row, boards: ReadonlyMap<string, string>): School {
  const list = LISTS[niveau];
  return {
    brin: text(list.vestigingen ? r.VESTIGINGSCODE : r.INSTELLINGSCODE),
    naam: text(list.vestigingen ? r.VESTIGINGSNAAM : r.INSTELLINGSNAAM),
    niveau,
    adres: `${text(r.STRAATNAAM)} ${text(r["HUISNUMMER-TOEVOEGING"])}`.trim(),
    postcode: text(r.POSTCODE),
    plaats: text(r.PLAATSNAAM),
    gemeente: text(r.GEMEENTENAAM),
    gemeentecode: text(r.GEMEENTENUMMER).padStart(4, "0"),
    provincie: text(r.PROVINCIE),
    denominatie: text(r.DENOMINATIE),
    onderwijs: list.kind ? text(r[list.kind]) : "",
    telefoon: text(r.TELEFOONNUMMER),
    website: text(r.INTERNETADRES),
    bestuur: boards.get(text(r["BEVOEGD GEZAG NUMMER"])) ?? text(r["BEVOEGD GEZAG NUMMER"]),
  };
}

const BOARD_FIELDS = ["BEVOEGD GEZAG NUMMER", "BEVOEGD GEZAG NAAM"];

/** With a BRIN code: the whole lists when the cache has them, else only its rows and then only their boards. */
const listRows = Effect.fn("duo.listRows")(function* (list: List, brin: string | undefined) {
  const everyBoard = allRows(list.dataset, list.boards, { fields: BOARD_FIELDS });
  if (brin === undefined) return yield* Effect.all([allRows(list.dataset, list.locations), everyBoard], { concurrency: 2 });
  const whole = yield* peekRows(list.dataset, list.locations);
  const allBoards = whole && (yield* peekRows(list.dataset, list.boards, { fields: BOARD_FIELDS }));
  if (whole && allBoards) return [whole, allBoards] as const;
  const rows = yield* allRows(list.dataset, list.locations, { filters: { [brin.length === 4 ? "INSTELLINGSCODE" : "VESTIGINGSCODE"]: [brin] } });
  if (rows.length === 0) return [rows, [] as Row[]] as const;
  const numbers = [...new Set(rows.map((r) => text(r["BEVOEGD GEZAG NUMMER"])))];
  return [rows, yield* allRows(list.dataset, list.boards, { fields: BOARD_FIELDS, filters: { "BEVOEGD GEZAG NUMMER": numbers } })] as const;
});

const loadNiveau = Effect.fn("duo.loadNiveau")(function* (niveau: Niveau, brin: string | undefined): Effect.fn.Return<School[], DuoError, DuoServices> {
  const list = LISTS[niveau];
  const [rows, boardRows] = yield* listRows(list, brin);
  const boards = new Map(boardRows.map((r) => [text(r["BEVOEGD GEZAG NUMMER"]), text(r["BEVOEGD GEZAG NAAM"])]));
  return rows.map((r) => toSchool(niveau, r, boards));
});

export const loadSchools = Effect.fn("duo.loadSchools")(function* (niveau?: Niveau, brin?: string): Effect.fn.Return<School[], DuoError, DuoServices> {
  // a 6-character code names a location: mbo and ho list institutions only
  const wanted = (niveau ? [niveau] : NIVEAUS).filter((n) => brin?.length !== 6 || LISTS[n].vestigingen);
  const lists = yield* Effect.forEach(wanted, (n) => loadNiveau(n, brin), { concurrency: 4 });
  return lists.flat();
});

const NOT_WORD = /[^a-z0-9]+/;

function wordsOf(s: string): string[] {
  return norm(s).split(NOT_WORD).filter(Boolean);
}

/** A test that every word of `query` starts a word of the name. */
export function nameTest(query: string): (name: string) => boolean {
  const wanted = wordsOf(query);
  return (name) => {
    const have = wordsOf(name);
    return wanted.every((w) => have.some((h) => h.startsWith(w)));
  };
}

export interface SchoolFilter {
  zoek?: string | undefined;
  gemeente?: string | undefined;
  plaats?: string | undefined;
  postcode?: string | undefined;
  denominatie?: string | undefined;
  bestuur?: string | undefined;
}

type Test = (s: School) => boolean;

const PROVINCE_LETTERS = / (GR|GN|FR|DR|OV|GLD|UT|NH|ZH|ZL|NB|LB|FL)$/;

/** Keep the schools whose `field` is the wanted value; a value nobody has is an error with the near ones. */
function valueTest(all: readonly School[], field: "plaats" | "denominatie", input: string): Test | ToolInputError {
  const key = placeKey(input);
  if (all.some((s) => placeKey(s[field]) === key)) return (s) => placeKey(s[field]) === key;
  // DUO writes a town that exists twice with its province: "HENGELO OV", "HENGELO GLD"
  const bare = (s: School) => placeKey(s.plaats.replace(PROVINCE_LETTERS, ""));
  if (field === "plaats" && all.some((s) => bare(s) === key)) return (s) => bare(s) === key;
  return unknown(field, input, [...new Set(all.map((s) => s[field]).filter(Boolean))]);
}

function partTest(all: readonly School[], field: "naam" | "bestuur", what: string, input: string): Test | ToolInputError {
  const match = nameTest(input);
  if (all.some((s) => match(s[field]))) return (s) => match(s[field]);
  return unknown(what, input, [...new Set(all.map((s) => s[field]))], `no ${what} has these words`);
}

export function filterSchools(all: readonly School[], f: SchoolFilter, gemeentecode: string | undefined): School[] | ToolInputError {
  const tests: (Test | ToolInputError)[] = [];
  if (f.zoek) tests.push(partTest(all, "naam", "school", f.zoek));
  if (f.bestuur) tests.push(partTest(all, "bestuur", "bestuur", f.bestuur));
  if (f.plaats) tests.push(valueTest(all, "plaats", f.plaats));
  if (f.denominatie) tests.push(valueTest(all, "denominatie", f.denominatie));
  if (gemeentecode) tests.push((s) => s.gemeentecode === gemeentecode);
  if (f.postcode) {
    const prefix = f.postcode.replace(/\s+/g, "").toUpperCase();
    tests.push((s) => s.postcode.replace(/\s+/g, "").startsWith(prefix));
  }
  const bad = tests.find((t) => typeof t !== "function");
  if (bad) return bad;
  return all.filter((s) => (tests as Test[]).every((t) => t(s)));
}

export interface SchoolsInput extends SchoolFilter {
  niveau?: Niveau | undefined;
  limit: number;
  offset?: number | undefined;
}

/** vo lists another denomination vocabulary: say when a value leaves every secondary school out. */
export function vocabularyNote(all: readonly School[], denominatie: string | undefined): string[] {
  if (!denominatie) return [];
  const secondary = all.filter((s) => s.niveau === "vo");
  const key = placeKey(denominatie);
  if (secondary.length === 0 || secondary.some((s) => placeKey(s.denominatie) === key)) return [];
  const known = [...new Set(secondary.map((s) => s.denominatie).filter(Boolean))].sort().join("; ");
  return [`No secondary schools in this list: DUO records them with another vocabulary (${known}), so "${denominatie}" matches none of them.`];
}

export const schoolsRun = Effect.fn("duo.schools")(function* (input: SchoolsInput) {
  const gemeente = input.gemeente ? yield* resolveGemeente(input.gemeente) : undefined;
  const all = yield* loadSchools(input.niveau);
  const found = filterSchools(all, input, gemeente?.code);
  if (!Array.isArray(found)) return yield* Effect.fail(found);
  const offset = input.offset ?? 0;
  const rows = found
    .sort((a, b) => a.plaats.localeCompare(b.plaats, "nl") || a.naam.localeCompare(b.naam, "nl"))
    .slice(offset, offset + input.limit)
    .map(({ gemeentecode: _code, provincie: _p, ...row }) => row);
  const next = offset + rows.length;
  return {
    totaal: found.length,
    ...(gemeente ? { gemeente: `${gemeente.naam} (GM${gemeente.code})` } : {}),
    ...(next < found.length ? { volgende: next } : {}),
    scholen: rows,
    notes: ["Current address lists (DUO, refreshed monthly). mbo and ho rows are institutions, the others locations.", ...vocabularyNote(all, input.denominatie)],
  };
});

const BRIN = /^(\d{2}[A-Z]{2})(\d{2})?$/i;

function listed(all: readonly School[]): string {
  return all
    .slice(0, 10)
    .map((s) => `${s.brin} ${s.naam} (${s.niveau}, ${s.plaats})`)
    .join("; ");
}

/** The input as a BRIN code, or undefined when it is a name. */
export function brinCode(input: string): string | undefined {
  return BRIN.test(input.trim()) ? input.trim().toUpperCase() : undefined;
}

/** The one location (or mbo/ho institution) meant by a BRIN code or a name. */
export function pickSchool(all: readonly School[], input: string): School | ToolInputError {
  const code = brinCode(input);
  let hits: School[];
  if (code) {
    hits = all.filter((s) => s.brin === code || (code.length === 4 && s.brin.startsWith(code)));
    if (hits.length === 0) return inputError(`unknown school code "${input}"`, "find the code with duo_schools");
  } else {
    const exact = all.filter((s) => fold(s.naam) === fold(input));
    const match = nameTest(input);
    hits = exact.length > 0 ? exact : all.filter((s) => match(s.naam));
    if (hits.length === 0) return unknown("school", input, [...new Set(all.map((s) => s.naam))], "find it with duo_schools");
  }
  const [first, second] = hits;
  if (first && !second) return first;
  return inputError(`"${input}" is ${hits.length} locations`, `give one code (add niveau to narrow): ${listed(hits)}`);
}
