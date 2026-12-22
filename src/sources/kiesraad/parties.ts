/**
 * Which lists of an election a party name means. List names change over the years ("Partij van de Arbeid
 * (P.v.d.A.)", "GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA-GroenLinks"), so a name is read as the parties it
 * holds. A name is cut into parts only to find known parties: it is a joint list when its parts are two or more of
 * them, and everything else is one name. No fuzzy matching: a wrong party is worse than none.
 */
import { fold } from "../../lib/closest.ts";

/** The names one party went by on a ballot, folded. The first is its key. */
const PARTIES: readonly (readonly string[])[] = [
  ["pvda", "partijvandearbeid", "europesesociaaldemocraten"],
  ["vvd", "volkspartijvoorvrijheidendemocratie"],
  ["d66", "democraten66", "alde"],
  ["cda", "christendemocratischappel", "europesevolkspartij"],
  ["gl", "groenlinks"],
  ["sp", "socialistischepartij"],
  ["pvv", "partijvoordevrijheid"],
  ["cu", "christenunie"],
  ["sgp", "staatkundiggereformeerdepartij"],
  ["pvdd", "partijvoordedieren"],
  ["fvd", "forumvoordemocratie"],
  ["bbb", "boerburgerbeweging"],
  ["nsc", "nieuwsociaalcontract"],
  ["lpf", "lijstpimfortuyn", "fortuyn"],
  ["bvnl", "belangvannederland", "groepvanhaga"],
  ["fnp", "fryskenasjonalepartij"],
  ["trots", "trotsopnederland", "trotsopnederlandlijstritaverdonk"],
  ["lp", "libertarischepartij", "libertairepartij"],
  ["volt", "voltnederland"],
  ["denk"],
  ["bij1"],
  ["ja21"],
  ["50plus"],
  ["groenen", "degroenen"],
  ["piratenpartij"],
  ["vanderegio"],
  ["nida"],
  ["aov"],
  ["unie55"],
  ["ds70"],
  ["evp", "evangelischevolkspartij"],
  ["rpf"],
  ["gpv"],
  ["arp", "antirevolutionairepartij"],
  ["chu", "christelijkhistorischeunie"],
  ["kvp", "katholiekevolkspartij"],
  ["rksp", "roomskatholiekestaatspartij"],
  ["sdap"],
  ["cpn", "communistischepartijvannederland"],
  ["psp", "pacifistischsocialistischepartij", "psp92"],
  ["ppr", "politiekepartijradicalen"],
  ["gnp"],
];

const KEYS: ReadonlyMap<string, string> = new Map(PARTIES.flatMap((names) => names.map((name) => [name, names[0] as string] as const)));

/** The SP began in 1971; before that "Socialistische Partij" was another party. */
const SP_SINCE = 1971;

/** Tried in turn: a part that is a party's name is not cut further ("Christen-Democratisch Appèl"). */
const SEPARATORS = [/[()[\]/+|_,&]/, /\s+en\s+/i, /[-–—]/];

interface Reading {
  /** Keys of the known parties among the parts. */
  parties: Set<string>;
  /** The parts that are no known party. */
  others: string[];
}

function party(folded: string, year: number | undefined): string | undefined {
  if (folded === "socialistischepartij" && year !== undefined && year < SP_SINCE) return undefined;
  return KEYS.get(folded);
}

function read(piece: string, year: number | undefined, into: Reading, level: number): Reading {
  const folded = fold(piece);
  if (folded === "") return into;
  const key = party(folded, year);
  const separator = SEPARATORS[level];
  if (key !== undefined) into.parties.add(key);
  else if (separator === undefined) into.others.push(folded);
  else for (const part of piece.split(separator)) read(part, year, into, level + 1);
  return into;
}

function reading(name: string, year?: number): Reading {
  return read(name, year, { parties: new Set(), others: [] }, 0);
}

/** A list of two or more parties. */
export function isJoint(name: string): boolean {
  return reading(name).parties.size > 1;
}

/** The parties a list is of: two or more, or one that is the whole name. A party among other words is not one. */
function listParties(r: Reading): ReadonlySet<string> {
  return r.parties.size > 1 || r.others.length === 0 ? r.parties : new Set();
}

/** The full name and, for "Dorpspartij Mierlo (DPM)", what is in and outside the brackets. */
function bracketKeys(name: string): string[] {
  return name.split(/[()]/).map(fold);
}

/** What else a list answers to than its parties and its full name. */
function otherKeys(name: string, r: Reading): string[] {
  if (r.parties.size > 1) return r.others;
  return r.parties.size === 0 ? bracketKeys(name) : [];
}

/** 0 the full name, 1 a list of just these parties, 2 a joint list with more. */
function byParties(wanted: ReadonlySet<string>, names: readonly string[], folded: string, year: number | undefined): string[] {
  const tiers: string[][] = [[], [], []];
  for (const name of names) {
    const own = listParties(reading(name, year));
    if (![...wanted].every((k) => own.has(k))) continue;
    tiers[fold(name) === folded ? 0 : own.size === wanted.size ? 1 : 2]?.push(name);
  }
  return tiers.flat();
}

/** The lists named by a name that is no known party: a local party, or a part of a joint list. */
function byName(query: string, q: Reading, names: readonly string[], year: number | undefined): string[] {
  const wanted = new Set(q.parties.size === 0 ? bracketKeys(query) : [fold(query)]);
  wanted.delete("");
  return names.filter((name) => otherKeys(name, reading(name, year)).some((k) => wanted.has(k)));
}

/**
 * The names that are the party or parties asked for, best first (the order of `names` within a tier). A query of
 * parties matches every list that holds all of them; another full list name matches that list alone.
 */
export function matchLists(query: string, names: readonly string[], year?: number): string[] {
  const folded = fold(query);
  if (folded === "") return [];
  const q = reading(query, year);
  if (q.parties.size > 0 && q.others.length === 0) return byParties(q.parties, names, folded, year);
  const exact = names.filter((name) => fold(name) === folded);
  if (exact.length > 0) return exact;
  return q.parties.size > 1 ? byParties(q.parties, names, folded, year) : byName(query, q, names, year);
}
