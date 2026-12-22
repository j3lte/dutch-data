/**
 * Which lists of an election a party name means. List names change over the years ("Partij van de Arbeid
 * (P.v.d.A.)", "GROENLINKS / Partij van de Arbeid (PvdA)", "PvdA-GroenLinks"), so a name is read as the parties it
 * holds: a part that is a name of the party, or a distinctive name of it standing as words anywhere ("CDA West
 * Betuwe"). The other parts are local names. No fuzzy matching: a wrong party is worse than none.
 */
import { fold } from "../../lib/closest.ts";
import { words } from "../../lib/prefix-pick.ts";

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
  ["aov", "algemeenouderenverbond"],
  ["unie55"],
  ["ds70"],
  ["evp", "evangelischevolkspartij"],
  ["rpf", "reformatorischepolitiekefederatie"],
  ["gpv", "gereformeerdpolitiekverbond"],
  ["arp", "antirevolutionairepartij"],
  ["chu", "christelijkhistorischeunie"],
  ["kvp", "katholiekevolkspartij"],
  ["rksp", "roomskatholiekestaatspartij"],
  ["sdap", "sociaaldemocratischearbeiderspartij"],
  ["cpn", "communistischepartijvannederland", "communistischepartijholland"],
  ["psp", "pacifistischsocialistischepartij", "psp92"],
  ["ppr", "politiekepartijradicalen", "politiekepartijradikalen"],
  ["gnp"],
  ["ln", "leefbaarnederland"],
  ["cd", "centrumdemocraten"],
  ["cp", "centrumpartij"],
  ["vdb", "vrijzinnigdemocratischebond"],
  ["bp", "boerenpartij"],
  ["knp", "katholiekenationalepartij"],
  ["nsb", "nationaalsocialistischebeweging"],
  ["cdu", "christendemocratischeunie"],
  ["hgsp", "hervormdgereformeerdestaatspartij"],
  ["lsp", "liberalestaatspartij"],
  ["pvdv", "partijvandevrijheid"],
  ["rkpn", "roomskatholiekepartijnederland"],
  ["rsp", "revolutionairsocialistischepartij"],
  ["vrijheidsbond"],
];

const KEYS: ReadonlyMap<string, string> = new Map(PARTIES.flatMap((names) => names.map((name) => [name, names[0] as string] as const)));

/** Names that may be an ordinary word or the initials of something else: they count only as a whole part. */
const AMBIGUOUS: ReadonlySet<string> = new Set([
  "sp", "socialistischepartij", "lp", "cu", "gl", "denk", "volt", "voltnederland", "50plus", "nsc", "lpf", "fortuyn", "trots", "aov", "unie55", "bvnl", "fnp", "groenen", "degroenen", "alde",
  "ds70", "evp", "rpf", "gpv", "arp", "chu", "kvp", "katholiekevolkspartij", "rksp", "sdap", "cpn", "psp", "ppr", "gnp",
  "ln", "cd", "cp", "vdb", "bp", "knp", "nsb", "cdu", "hgsp", "lsp", "pvdv", "rkpn", "rsp",
]);

/** How a party is written in a note; the others are their key in capitals. */
const LABELS: Readonly<Record<string, string>> = {
  pvda: "PvdA", d66: "D66", gl: "GroenLinks", volt: "Volt", vanderegio: "vandeRegio", pvdd: "PvdD", fvd: "FvD", groenen: "De Groenen", piratenpartij: "Piratenpartij", trots: "Trots op Nederland", pvdv: "PvdV", vrijheidsbond: "Vrijheidsbond",
};

/** The first election of a party whose name or letters were another's before: "Socialistische Partij", "BBB". */
const SINCE: ReadonlyMap<string, number> = new Map([
  ["sp", 1971],
  ["bbb", 2019],
]);

/** Tried in turn: a part that is a party's name is not cut further ("Christen-Democratisch Appèl"). */
const SEPARATORS = [/[()[\]/+|_,&]/, /\s+en\s+/i, /[-–—]/];

/** Other parties that hold a party's name or letters. */
const OTHER_PARTIES: ReadonlySet<string> = new Set(["nationaalsocialistischepartij", "bbbndb"]);

/** "CHU 1", "Vrijheidsbond 3": one party's lists in one election. "Blanco lijst 8" is a nameless list with its ballot number. */
const NUMBERED = /(?<!^blanco\s+lijst\s*)\s+[1-9]$/i;

/** The name without the number of a numbered list. */
export function unnumbered(name: string): string {
  return name.replace(NUMBERED, "");
}

/** "ex-VVD", "voorheen PvdA", "los van het CDA": the word is glued to what follows, so it is no party's name. */
const NEGATION = /\b(ex|voorheen|niet|geen|zonder|anti|(?:los|vrij) van(?: de| het)?)[\s-]+|\b(oud)-/gi;

function unsaid(name: string): string {
  return name.replace(NEGATION, (said) => said.replace(/[\s-]+/g, ""));
}

interface Reading {
  /** Keys of the parties the name holds. */
  parties: Set<string>;
  /** The parts that are no party's name: local names. */
  others: string[];
}

function party(folded: string, year: number | undefined): string | undefined {
  const key = KEYS.get(folded);
  if (key === undefined || (year !== undefined && year < (SINCE.get(key) ?? 0))) return undefined;
  return key;
}

function read(piece: string, year: number | undefined, into: Reading, level: number): Reading {
  const folded = fold(piece);
  if (folded === "") return into;
  const key = party(folded, year);
  const separator = SEPARATORS[level];
  if (key !== undefined) into.parties.add(key);
  else if (separator === undefined || OTHER_PARTIES.has(folded)) into.others.push(folded);
  else for (const part of piece.split(separator)) read(part, year, into, level + 1);
  return into;
}

/** The longest distinctive name, in words ("Volkspartij voor Vrijheid en Democratie"). */
const LONGEST = 6;

/** Parties whose distinctive name stands anywhere in the name as whole words. */
function standing(name: string, year: number | undefined): string[] {
  const all = words(name).split(" ");
  const found: string[] = [];
  for (let from = 0; from < all.length; from++) {
    let joined = "";
    for (let to = from; to < Math.min(all.length, from + LONGEST); to++) {
      joined += all[to];
      const key = AMBIGUOUS.has(joined) ? undefined : party(joined, year);
      if (key !== undefined) found.push(key);
    }
  }
  return found;
}

function initials(text: string): string {
  return words(text)
    .split(" ")
    .map((word) => word[0])
    .join("");
}

/** "LP (Lokale partijen)", "Almelose Ouderen Verbond (A.O.V.)": letters that a local name spells out are not the party's. */
function explained(name: string): boolean {
  const parts = /^([^()]+)\(([^()]+)\)\s*$/.exec(name);
  if (!parts) return false;
  const [outside, inside] = [parts[1] as string, parts[2] as string];
  const spells = (letters: string, text: string) => AMBIGUOUS.has(fold(letters)) && !KEYS.has(fold(text)) && initials(text) === fold(letters);
  return spells(outside, inside) || spells(inside, outside);
}

function reading(name: string, year?: number): Reading {
  const said = unnumbered(unsaid(name));
  if (OTHER_PARTIES.has(fold(said))) return { parties: new Set(), others: [fold(said)] };
  if (explained(said)) return { parties: new Set(), others: said.split(/[()]/).map(fold).filter((k) => k !== "") };
  const out = read(said, year, { parties: new Set(), others: [] }, 0);
  for (const key of standing(said, year)) out.parties.add(key);
  return out;
}

/** A list of two or more parties. */
export function isJoint(name: string): boolean {
  return reading(name).parties.size > 1;
}

/** A list of one party with or under a local name. */
export function isLocal(name: string): boolean {
  const r = reading(name);
  return r.parties.size === 1 && r.others.length > 0;
}

/** The parties a list holds, as written in a note. */
export function partyNames(name: string): string[] {
  return [...reading(name).parties].map((key) => LABELS[key] ?? key.toUpperCase()).sort();
}

/** The full name and, for "Dorpspartij Mierlo (DPM)", what is in and outside the brackets. */
function bracketKeys(name: string): string[] {
  return name.split(/[()]/).map(fold);
}

/** What else a list answers to than its parties and its full name. */
function otherKeys(name: string, r: Reading): string[] {
  return r.parties.size === 0 ? bracketKeys(unnumbered(name)) : r.others;
}

/** 0 the full name, 1 a list of just these parties, 2 one with a local name too, 3 a joint list with more. */
function byParties(wanted: ReadonlySet<string>, names: readonly string[], folded: string, year: number | undefined): string[] {
  const tiers: string[][] = [[], [], [], []];
  for (const name of names) {
    const r = reading(name, year);
    if (![...wanted].every((k) => r.parties.has(k))) continue;
    const just = r.parties.size === wanted.size ? (r.others.length === 0 ? 1 : 2) : 3;
    tiers[fold(name) === folded ? 0 : just]?.push(name);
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
  const exact = names.filter((name) => fold(name) === folded);
  if (NUMBERED.test(query) && exact.length > 0) return exact;
  const q = reading(query, year);
  if (q.parties.size > 0 && q.others.length === 0) return byParties(q.parties, names, folded, year);
  if (exact.length > 0) return exact;
  return q.parties.size > 1 ? byParties(q.parties, names, folded, year) : byName(query, q, names, year);
}
