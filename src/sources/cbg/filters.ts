/**
 * The filters of cbg_search. Each is compiled once per call into a test of a row number; the distinct names of the
 * register (substances, holders, ATC codes) are judged once, not per row. A filter whose term matches nothing in the
 * whole register says so (`onbekend`), so a misspelling is not reported as "there are none".
 */
import { closest } from "../../lib/closest.ts";
import type { Dictionary, Register } from "./file.ts";
import { has, hasAll, haystack, haystacks, readings, words, writesAll } from "./words.ts";

export const CHANNELS = ["recept", "apotheek", "drogist", "vrij", "zonder_recept"] as const;
export type Channel = (typeof CHANNELS)[number];

export interface Criteria {
  tekst?: string;
  stof?: readonly string[];
  atc?: string;
  houder?: string;
  aflevering?: Channel;
  vorm?: string;
  toediening?: string;
  bevat?: readonly string[];
  zonder?: readonly string[];
  extraMonitoring?: boolean;
  sinds?: string;
}

export type Test = (row: number) => boolean;

/** A term that matches nothing in the register, and what may have been meant. */
export interface Unknown {
  melding: string;
  bedoelde: string[];
}

export interface Compiled {
  tests: Test[];
  onbekend: Unknown[];
}

/** Class words people use for an ATC group. */
const CLASSES: ReadonlyMap<string, string> = new Map([
  ["vaccin", "J07"],
  ["vaccins", "J07"],
  ["vaccine", "J07"],
  ["vaccines", "J07"],
  ["antibiotica", "J01"],
  ["antibioticum", "J01"],
  ["antibiotics", "J01"],
]);
/** Substance names shown that hold an unmatched word. */
const MAX_INSIDE = 10;
const ATC_CODE = /^[a-z](\d\d([a-z][a-z]?(\d\d)?)?)?$/i;

/** The ids of the dictionary whose name passes. */
function ids(reg: Register, dict: Dictionary, test: (name: string) => boolean): Set<number> {
  const out = new Set<number>();
  reg.dict[dict].forEach((name, id) => {
    if (test(name)) out.add(id);
  });
  return out;
}

/** The distinct words of at least 4 letters of some names: what a misspelling is compared with. */
export function vocabulary(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const name of names) for (const w of words(name)) if (w.length >= 4 && !/\d/.test(w)) out.add(w);
  return [...out];
}

function unknown(what: string, term: string, candidates: readonly string[]): Unknown {
  return { melding: `No ${what} in the register matches "${term}".`, bedoelde: closest(term, candidates) };
}

/** A column of one id per row, or a list of ids per row, against a set. */
function inColumn(column: readonly number[], set: ReadonlySet<number>): Test {
  return (i) => set.has(column[i] as number);
}

function inLists(column: readonly (readonly number[] | null)[], set: ReadonlySet<number>): Test {
  return (i) => column[i]?.some((id) => set.has(id)) ?? false;
}

/** One word of free text: in the product name, a substance, an ATC code or name, or the holder. */
function textWord(reg: Register, names: readonly string[][], word: string): Test {
  const judged = (dict: Dictionary) => ids(reg, dict, (n) => has(haystack(n), word));
  const tests = [inLists(reg.stof, judged("stof")), inLists(reg.atc, judged("atc")), inColumn(reg.houder, judged("houder"))];
  return (i) => names[i]!.some((hay) => has(hay, word)) || tests.some((t) => t(i));
}

function textFilter(reg: Register, c: Criteria, out: Compiled): void {
  const wanted = words(c.tekst ?? "");
  if (wanted.length === 0) return;
  const names = reg.naam.map(haystacks);
  const byWord = new Map<string, Test>();
  const test = (word: string): Test => byWord.get(word) ?? byWord.set(word, textWord(reg, names, word)).get(word)!;
  // an amount counts only as a name writes it: its number and unit loose are in "10 mg/ml, oplossing 5 ml" too
  const each = readings(c.tekst ?? "").map((asked) => ({ asked, tests: asked.map(test) }));
  out.tests.push((i) => each.some((r) => r.tests.every((t) => t(i)) && writesAll(names[i]!, r.asked)));
  const perWord = wanted.map((word) => ({ word, test: test(word) }));
  const nowhere = perWord.filter((p) => !reg.naam.some((_, i) => p.test(i)));
  let vocab: string[] | undefined;
  for (const { word } of nowhere) {
    vocab ??= vocabulary([...reg.naam, ...reg.dict.stof]);
    const code = CLASSES.get(word);
    const found = unknown("name, substance, ATC name or holder", word, vocab);
    out.onbekend.push(code ? { melding: `${found.melding} For that class use atc "${code}".`, bedoelde: [] } : found);
  }
}

/** A word only matches the start of a word, so say which names hold it further on. */
function unknownSubstance(reg: Register, term: string): Unknown {
  const found = unknown("active substance", term, vocabulary(reg.dict.stof));
  const part = words(term).join(" ");
  const inside = part.length < 4 ? [] : reg.dict.stof.filter((n) => haystack(n).includes(part));
  if (inside.length === 0) return found;
  return { melding: `${found.melding} ${inside.length} substance names hold it inside a word: ${inside.slice(0, MAX_INSIDE).join("; ")}.`, bedoelde: [] };
}

/** Every substance term must be in one of the row's substances; the words of a term in the same one. */
function substanceFilter(reg: Register, c: Criteria, out: Compiled): void {
  for (const term of c.stof ?? []) {
    const wanted = words(term);
    const set = ids(reg, "stof", (n) => wanted.length > 0 && hasAll(haystack(n), wanted));
    if (set.size === 0) out.onbekend.push(unknownSubstance(reg, term));
    out.tests.push(inLists(reg.stof, set));
  }
}

function atcIds(reg: Register, atc: string): Set<number> {
  const asked = atc.trim();
  const code = CLASSES.get(asked.toLowerCase()) ?? (ATC_CODE.test(asked) ? asked : undefined);
  if (code) return ids(reg, "atc", (n) => n.startsWith(code.toUpperCase()));
  const wanted = words(asked);
  return ids(reg, "atc", (n) => wanted.length > 0 && hasAll(haystack(n), wanted));
}

function atcFilter(reg: Register, c: Criteria, out: Compiled): void {
  if (c.atc === undefined) return;
  const set = atcIds(reg, c.atc);
  if (set.size === 0) out.onbekend.push(unknown("ATC code or class name (English)", c.atc, vocabulary(reg.dict.atc)));
  out.tests.push(inLists(reg.atc, set));
}

/** A plural finds its singular ("tabletten", "capsules"). */
function formWord(hay: string, word: string): boolean {
  return has(hay, word) || has(hay, word.replace(/(ten|s|n)$/, ""));
}

const NAMED = [
  ["houder", "holder", "houder", has],
  ["vorm", "pharmaceutical form", "vorm", formWord],
  ["toediening", "route", "route", has],
] as const;

function namedFilters(reg: Register, c: Criteria, out: Compiled): void {
  for (const [field, what, dict, test] of NAMED) {
    const term = c[field];
    if (term === undefined) continue;
    const wanted = words(term);
    const set = ids(reg, dict, (n) => wanted.length > 0 && wanted.every((w) => test(haystack(n), w)));
    if (set.size === 0) out.onbekend.push(unknown(what, term, reg.dict[dict]));
    out.tests.push(inColumn(reg[dict], set));
  }
}

/** The dispensing categories a status cell names; one product can have several (by pack size). */
export function channels(status: string): Set<Channel> {
  const out = new Set<Channel>();
  for (const part of status.split("; ")) {
    if (part.startsWith("Uitsluitend recept")) out.add("recept");
    else if (part.startsWith("Uitsluitend apotheek of drogist")) out.add("drogist");
    else if (part.startsWith("Uitsluitend apotheek")) out.add("apotheek");
    else if (part.startsWith("Algemene verkoop")) out.add("vrij");
  }
  if (out.size > 0 && !out.has("recept")) out.add("zonder_recept");
  return out;
}

/** The rows with a pack size in this dispensing category. */
export function channelTest(reg: Register, channel: Channel): Test {
  return inColumn(reg.aflevering, ids(reg, "aflevering", (s) => channels(s).has(channel)));
}

function otherFilters(reg: Register, c: Criteria, out: Compiled): void {
  const { aflevering, extraMonitoring, sinds } = c;
  if (aflevering) out.tests.push(channelTest(reg, aflevering));
  if (extraMonitoring !== undefined) out.tests.push((i) => reg.monitoring[i] === (extraMonitoring ? 1 : 0));
  if (sinds !== undefined) out.tests.push((i) => (reg.ingeschreven[i] as string) >= sinds);
}

/** Rows that need a prescription in some pack sizes only: in none of the categories of zonder_recept. */
export function partlyPrescription(reg: Register): Test {
  const some = (s: string) => channels(s).has("recept") && channels(s).size > 1;
  return inColumn(reg.aflevering, ids(reg, "aflevering", some));
}

export function compile(reg: Register, c: Criteria): Compiled {
  const out: Compiled = { tests: [], onbekend: [] };
  for (const filter of [textFilter, substanceFilter, atcFilter, namedFilters, otherFilters]) filter(reg, c, out);
  return out;
}

