/**
 * Which election a `verkiezing` argument means. The list is the committed seed (elections-seed.json, made by
 * scripts/kiesraad-elections.ts): the site has it on HTML pages only. A full code that is not in the seed is
 * tried live, so a new election works before a release.
 */
import { inputError } from "../../core/errors.ts";
import { norm } from "../../lib/text.ts";
import seed from "./elections-seed.json" with { type: "json" };

export const SOORTEN = ["TK", "PS", "GR", "EP", "EK", "WS", "NR", "ER", "KC"] as const;
export type Soort = (typeof SOORTEN)[number];

export const SOORT_NAMES: Record<Soort, string> = {
  TK: "Tweede Kamer",
  PS: "Provinciale Staten",
  GR: "Gemeenteraad",
  EP: "Europees Parlement",
  EK: "Eerste Kamer",
  WS: "Waterschap",
  NR: "Nationaal referendum",
  ER: "Eilandsraad",
  KC: "Kiescollege",
};

export interface Election {
  code: string;
  soort: Soort;
  datum: string;
  /** National turnout in %. */
  opkomst: number | null;
  /** herindelingsverkiezing, uitgestelde or nieuwe verkiezing; null for a general election. */
  subtype: string | null;
  /** GM codes that voted, for an election with a subtype. */
  gemeenten: readonly string[];
}

/** EK results stop at the province, ER and KC at the openbaar lichaam. */
export function hasGemeenten(soort: Soort): boolean {
  return soort !== "EK" && soort !== "ER" && soort !== "KC";
}

/** Results the databank does not have. */
export const MISSING_RESULTS: Readonly<Record<string, string>> = {
  WS20150318: "WS20150318: waterschap Vechtstromen is missing in the databank.",
};

/** The soorten whose per-gemeente export has rows; NR, EK, ER and KC answer a header only. */
export function hasExport(soort: Soort): boolean {
  return soort === "TK" || soort === "PS" || soort === "GR" || soort === "EP" || soort === "WS";
}

/** The elections with a per-polling-station CSV on data.overheid.nl (GR2022 has only OSV XML). */
const STATION_FILES: ReadonlySet<string> = new Set([
  "TK20100609", "TK20120912", "TK20170315", "TK20210317", "TK20231122", "TK20251029",
  "PS20230315", "WS20230315", "GR20140319", "GR20180321",
]);

export const STATION_CODES: readonly string[] = [...STATION_FILES].sort().reverse();

export function stationsAvailable(code: string): boolean {
  return STATION_FILES.has(code);
}

function isoDate(code: string): string {
  return `${code.slice(2, 6)}-${code.slice(6, 8)}-${code.slice(8)}`;
}

function fromSeed(entry: (string | number | string[] | null)[]): Election {
  const code = String(entry[0]);
  return {
    code,
    soort: code.slice(0, 2) as Soort,
    datum: isoDate(code),
    opkomst: typeof entry[1] === "number" ? entry[1] : null,
    subtype: typeof entry[2] === "string" ? entry[2] : null,
    gemeenten: Array.isArray(entry[3]) ? entry[3] : [],
  };
}

/** Newest first. */
export const ELECTIONS: readonly Election[] = (seed as (string | number | string[] | null)[][])
  .map(fromSeed)
  .sort((a, b) => (a.datum < b.datum ? 1 : a.datum > b.datum ? -1 : 0));

const BY_CODE: ReadonlyMap<string, Election> = new Map(ELECTIONS.map((e) => [e.code, e]));

/** Not in the seed, so the site may not have it. */
export function isUnlisted(code: string): boolean {
  return !BY_CODE.has(code);
}

/** What people call an election, without "verkiezing(en)". */
const WORDS: Record<Soort, readonly string[]> = {
  TK: ["tk", "tweede kamer", "tweedekamer", "landelijke", "parlement"],
  PS: ["ps", "provinciale staten", "provinciale", "staten", "provincie"],
  GR: ["gr", "gemeenteraad", "gemeenteraads", "gemeente", "raad"],
  EP: ["ep", "europees parlement", "europees", "europese", "europa", "europese parlements"],
  EK: ["ek", "eerste kamer", "senaat"],
  WS: ["ws", "waterschap", "waterschaps", "waterschappen"],
  NR: ["nr", "referendum", "nationaal referendum", "raadgevend referendum", "oekraine referendum"],
  ER: ["er", "eilandsraad", "eilandsraads"],
  KC: ["kc", "kiescollege", "kiescolleges"],
};

const BY_WORD: ReadonlyMap<string, Soort> = new Map(SOORTEN.flatMap((s) => WORDS[s].map((w) => [w, s] as const)));

const CODE = /^([a-z]{2})\s?(\d{8})$/;
/** A year, or "2026-03" for a month. */
const YEAR = /(19|20)\d{2}(-\d{2})?/;
const ELECTIONS_WORD = /^verkiezing(?:en)?$/;
const SUFFIX = /(?:s?verkiezing(?:en)?)$/;
const CODE_HINT = "Give the full code (soort + yyyymmdd, e.g. TK20251029): a newer election than this list has is then tried live.";

export interface Resolved {
  election: Election;
  /** Other elections of the same soort in that year. */
  andere: string[];
  /** Not in the seed: tried live. */
  live: boolean;
}

function known(election: Election, andere: string[] = []): Resolved {
  return { election, andere, live: false };
}

function validDate(yyyymmdd: string): boolean {
  const iso = `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6)}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso);
}

/** The elections of one soort nearest to a year, for a hint. */
function nearby(soort: Soort, year: number): string {
  return ELECTIONS.filter((e) => e.soort === soort)
    .map((e) => ({ code: e.code, far: Math.abs(Number(e.datum.slice(0, 4)) - year) }))
    .sort((a, b) => a.far - b.far)
    .slice(0, 4)
    .map((e) => e.code)
    .join(", ");
}

function byCode(soort: string, date: string): Resolved {
  const code = `${soort.toUpperCase()}${date}`;
  const hit = BY_CODE.get(code);
  if (hit) return known(hit);
  const s = soort.toUpperCase() as Soort;
  const usable = SOORTEN.includes(s) && validDate(date) && date >= "19180101";
  const newest = ELECTIONS.find((e) => e.soort === s);
  if (!usable || (newest && isoDate(code) <= newest.datum)) {
    throw inputError(`unknown election ${code}`, `${usable ? `Nearest: ${nearby(s, Number(date.slice(0, 4)))}. ` : ""}${CODE_HINT}`);
  }
  return { election: { code, soort: s, datum: isoDate(code), opkomst: null, subtype: null, gemeenten: [] }, andere: [], live: true };
}

/** "tweede kamerverkiezingen" → TK; undefined when the words name no soort. */
export function parseSoort(words: string): Soort | undefined {
  const w = words.trim().replace(SUFFIX, "").trim();
  return BY_WORD.get(w);
}

/** The election of one soort in a year: the general one when there is one, else the only one. */
function inYear(soort: Soort, year: string): Resolved {
  const all = ELECTIONS.filter((e) => e.soort === soort && e.datum.startsWith(year));
  const general = all.filter((e) => e.subtype === null);
  const pick = general[0] ?? (all.length === 1 ? all[0] : undefined);
  if (pick) return known(pick, all.filter((e) => e !== pick).map((e) => e.code));
  if (all.length > 0) throw inputError(`several ${SOORT_NAMES[soort]} elections in ${year}`, `Give the code: ${all.map((e) => e.code).join(", ")}.`);
  throw inputError(`no ${SOORT_NAMES[soort]} election in ${year} in the list`, `Nearest: ${nearby(soort, Number(year.slice(0, 4)))}. ${CODE_HINT}`);
}

const ISO_DATE = /\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/;
const DUTCH_DATE = /\b(\d{1,2})-(\d{1,2})-((?:19|20)\d{2})\b/;
const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];
const WRITTEN_DATE = new RegExp(`\\b(?:(\\d{1,2}) )?(${MONTHS.join("|")}) ((?:19|20)\\d{2})\\b`);

function pad(n: string | number | undefined): string {
  return String(n ?? "").padStart(2, "0");
}

/** "29 oktober 2025" → the digits of a code; "maart 2026" → "2026-03". */
function written(_: string, day: string | undefined, month: string, year: string): string {
  const m = pad(MONTHS.indexOf(month) + 1);
  return day === undefined ? `${year}-${m}` : `${year}${m}${pad(day)}`;
}

/** A date as the digits of a code, without punctuation and the words around the soort. */
function tidy(input: string): string {
  return norm(input)
    .replace(ISO_DATE, (_, y, m, d) => `${y}${pad(m)}${pad(d)}`)
    .replace(DUTCH_DATE, (_, d, m, y) => `${y}${pad(m)}${pad(d)}`)
    .replace(/[-.,;:()'"]+/g, " ")
    .replace(/\b(?:van|de|uit|in)\b|^\s*verkiezing(?:en)?\b(?! (?:van )?\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(WRITTEN_DATE, written);
}

/** The votes on the islands alone: no year means them unless they are asked for. */
const ISLANDS: ReadonlySet<Soort> = new Set(["ER", "KC"]);

/** The soort of a year or month without one: Tweede Kamer when held, else the only soort that was. */
function soortOf(year: string, words: string): Soort {
  const held = ELECTIONS.filter((e) => e.subtype === null && e.datum.startsWith(year));
  const soorten = [...new Set(held.map((e) => e.soort))].filter((s) => !ISLANDS.has(s));
  if (words === "" && soorten.includes("TK")) return "TK";
  if (soorten.length === 1) return soorten[0] as Soort;
  if (soorten.length === 0) return "TK";
  throw inputError(`several elections in ${year}`, `Give the soort or the code: ${held.map((e) => e.code).join(", ")}.`);
}

/** The soort the words name; without one, a date is Tweede Kamer and a year is what was held. */
function soortIn(words: string, year: string | undefined, dated: string | undefined): Soort | undefined {
  if (year !== undefined && (words === "" || ELECTIONS_WORD.test(words))) return soortOf(year, words);
  return words === "" && dated !== undefined ? "TK" : parseSoort(words);
}

/** `verkiezing`: a code, soort + year or date, a year (Tweede Kamer) or a soort (the newest). */
export function resolveElection(input?: string): Resolved {
  const q = tidy(input ?? "TK");
  const code = CODE.exec(q);
  if (code) return byCode(code[1] ?? "", code[2] ?? "");
  const dated = /\b((?:19|20)\d{6})\b/.exec(q)?.[1];
  const year = dated === undefined ? YEAR.exec(q)?.[0] : undefined;
  const rest = q.replace(dated ?? year ?? "", " ").replace(/\s+/g, " ").trim();
  const soort = soortIn(rest, year, dated);
  if (!soort) throw inputError(`unknown election "${input}"`, `Use a soort (${SOORTEN.map((s) => `${s} = ${SOORT_NAMES[s]}`).join(", ")}), optionally with a year, or a code. ${CODE_HINT}`);
  if (dated !== undefined) return byCode(soort, dated);
  if (year !== undefined) return inYear(soort, year);
  const newest = ELECTIONS.find((e) => e.soort === soort && e.subtype === null) as Election;
  return known(newest);
}

export function pageUrl(code: string, regionId?: number): string {
  return `https://www.verkiezingsuitslagen.nl/verkiezingen/detail/${code}${regionId === undefined ? "" : `/${regionId}`}`;
}
