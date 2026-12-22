/** cbg_search: the registrations that pass every filter, counted, with the first of them in name order. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { AVAILABILITY, fileOf, frame, numberNote, shortRow } from "./answer.ts";
import { breakdown, type Per } from "./breakdown.ts";
import type { Register } from "./file.ts";
import { channelTest, compile, partlyPrescription, type Criteria, type Test, type Unknown } from "./filters.ts";
import { register } from "./register.ts";
import { amounts, orderNote, withoutAmounts, words } from "./words.ts";
import { bevatTerms, withAll, without, zonderTerms, type Term, type UnclearRows, type Without } from "./without.ts";

export interface SearchInput extends Criteria {
  per?: Per;
  toonOnduidelijk?: boolean;
  max: number;
}

const COUNTS = "registrations: one medicine has several (per strength, form and holder, parallel imports included)";

function passing(reg: Register, tests: readonly Test[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < reg.nummer.length; i++) if (tests.every((t) => t(i))) out.push(i);
  return out;
}

function terms(found: Term[] | ToolInputError): Effect.Effect<Term[], ToolInputError> {
  return Array.isArray(found) ? Effect.succeed(found) : Effect.fail(found);
}

function unclearPart(unclear: UnclearRows) {
  const more = unclear.namen > unclear.ingredienten.length ? { namenTotaal: unclear.namen } : {};
  return { aantal: unclear.rows.length, ...(unclear.ingredienten.length ? { ingredienten: unclear.ingredienten } : {}), ...more };
}

/** What each asked term was read as, when that is another word: E102 stands for every azo dye. */
function readAs(terms: readonly Term[]) {
  const other = terms.filter((t) => t.als !== undefined && t.als !== t.term.toLowerCase()).map((t) => `${t.term} = ${t.als}`);
  return other.length ? { gelezenAls: other } : {};
}

/** Terms of bevat outside the table: the names were only searched for the text, so say so. */
function textOnly(terms: readonly Term[]) {
  const free = terms.filter((t) => t.als === undefined).map((t) => t.term);
  if (free.length === 0) return {};
  return { alleenOpTekst: free, waarschuwing: `${free.join(", ")}: matched on the text of the names only; other names for it are missed.` };
}

const ONE_ANIMAL = "The register does not always give the animal of a gelatine; fish gelatine is not counted. Only gelatine is judged, not other material from pigs or cattle.";

/** Said when a term was read as this ingredient. */
const REMARKS: Readonly<Record<string, string>> = {
  suiker: "suiker leaves lactose (milk sugar) out: ask it too if it matters.",
  glucose: "lactose counts as glucose: it is made of glucose and galactose.",
  varkensgelatine: ONE_ANIMAL,
  rundergelatine: ONE_ANIMAL,
};

function remarks(terms: readonly Term[]): string[] {
  return [...new Set(terms.map((t) => REMARKS[t.als ?? ""]).filter((r) => r !== undefined))];
}

function withoutPart(w: Without, terms: readonly Term[]) {
  const unclear = w.onduidelijk.rows.length;
  return {
    nietVermeld: w.rows.length,
    bevatHet: w.bevatHet,
    onduidelijk: unclearPart(w.onduidelijk),
    hulpstoffenNietIngevuld: w.nietIngevuld,
    hulpstoffen: w.hulpstoffen,
    ...readAs(terms),
    melding: [
      `The rows are those where the register does not list it; that is no proof it is absent. Left out: ${w.bevatHet} that list it, ${unclear} with a name that may hold it, ${w.nietIngevuld} with no excipients filled in.`,
      unclear ? "toonOnduidelijk lists the unclear ones." : "",
      ...remarks(terms),
      "Manufacturing residues are not named: the leaflet (bijsluiter) is decisive, ask a pharmacist.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

function withPart(found: ReturnType<typeof withAll>, terms: readonly Term[]) {
  const maybe = found.misschien.rows.length;
  return {
    hulpstoffen: found.hulpstoffen,
    ...(maybe ? { misschienOok: { ...unclearPart(found.misschien), melding: `${maybe} more may have it, by a name that does not say: not counted as "with".` } } : {}),
    ...readAs(terms),
    ...textOnly(terms),
    ...(remarks(terms).length ? { melding: remarks(terms).join(" ") } : {}),
  };
}

function notes(reg: Register, input: SearchInput, numbers: readonly string[]): string[] {
  const out: string[] = [];
  if (input.atc !== undefined) out.push(`${reg.atc.filter((a) => a.length === 0).length} registrations without an ATC code (mostly homeopathic) cannot be found by atc.`);
  const numbered = numberNote(numbers);
  if (numbered) out.push(numbered);
  return out;
}

const STRENGTH = " tekst finds an amount only where a name writes it (per ml or dose is another strength): search without it to see the strengths.";

function noMatch(reg: Register, onbekend: readonly Unknown[], otherStrength: boolean) {
  const all = onbekend.length ? onbekend.map((u) => u.melding).join(" ") : "Each filter may match, but no registration passes all of them: drop one.";
  const why = otherStrength ? `${all}${STRENGTH}` : all;
  const bedoelde = onbekend.flatMap((u) => u.bedoelde);
  return {
    melding: `No registration in ${fileOf(reg)} matches. ${why} A product that is not in it may be spelled differently, withdrawn (withdrawn ones are removed) or newer than the file.`,
    ...(bedoelde.length ? { bedoelde } : {}),
  };
}

function shown(reg: Register, rows: readonly number[], max: number, door: ReadonlyMap<number, string[]> | undefined) {
  const list = rows.slice(0, max).map((i) => ({ ...shortRow(reg, i), ...(door ? { onduidelijkDoor: door.get(i) } : {}) }));
  const more = rows.length > list.length ? { meer: `${list.length} of ${rows.length} shown, in name order: narrow the search, use per for a breakdown, or raise max (at most 100).` } : {};
  return { totaal: rows.length, telt: door ? `UNCLEAR ones, neither shown to be with nor without: ${COUNTS}` : COUNTS, rows: list, ...more };
}

/** The rows the excipient terms leave, what to say about them, and how many were set aside. */
function excipientFilter(reg: Register, rows: readonly number[], contains: readonly Term[], avoid: readonly Term[], input: SearchInput) {
  const having = contains.length ? withAll(reg, rows, contains) : undefined;
  const left = avoid.length ? without(reg, having?.rows ?? rows, avoid) : undefined;
  const unclear = input.toonOnduidelijk ? left?.onduidelijk : undefined;
  return {
    rows: unclear?.rows ?? left?.rows ?? having?.rows ?? rows,
    door: unclear?.door,
    part: { ...(having ? { bevat: withPart(having, contains) } : {}), ...(left ? { zonder: withoutPart(left, avoid) } : {}) },
    aside: (having?.misschien.rows.length ?? 0) + (left ? left.bevatHet + left.nietIngevuld + left.onduidelijk.rows.length : 0),
  };
}

/** True when tekst names an amount and the same search without it would give rows. */
function onlyStrength(reg: Register, input: SearchInput, contains: readonly Term[], avoid: readonly Term[]): boolean {
  const asked = words(input.tekst ?? "");
  if (amounts(asked).length === 0) return false;
  const { tests } = compile(reg, { ...input, tekst: withoutAmounts(asked).join(" ") });
  return excipientFilter(reg, passing(reg, tests), contains, avoid, input).rows.length > 0;
}

function partlyNote(n: number): string {
  return `${n} more ${n === 1 ? "registration needs" : "registrations need"} a prescription for some pack sizes only: not counted here. aflevering recept with the same filters includes them; per aflevering shows each one's categories.`;
}

/** What no filter can answer: refused, since ignoring it would answer another question. */
function refused(input: SearchInput): ToolInputError | undefined {
  if (input.toonOnduidelijk && !input.zonder?.length) return inputError("toonOnduidelijk only works with zonder.", "Add zonder, or leave toonOnduidelijk out.");
  if (input.tekst !== undefined && words(input.tekst).every((w) => w === "%")) return inputError(`tekst "${input.tekst}" has no word to search for.`);
  const { sinds } = input;
  if (sinds !== undefined && !isDate(sinds)) return inputError(`sinds "${sinds}" is not a date.`, "Use YYYY or YYYY-MM-DD.");
  return undefined;
}

/** YYYY, YYYY-MM or YYYY-MM-DD that the calendar has. */
function isDate(s: string): boolean {
  const full = `${s}${"-01-01".slice(s.length - 4)}`;
  const at = new Date(`${full}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(full);
}

export const search = Effect.fn("cbg.search")(function* (input: SearchInput) {
  const wrong = refused(input);
  if (wrong) return yield* Effect.fail(wrong);
  const reg = yield* register();
  const contains = yield* terms(bevatTerms(reg, input.bevat ?? []));
  const avoid = yield* terms(zonderTerms(reg, input.zonder ?? []));
  const { aflevering, ...rest } = input;
  const { tests, onbekend } = compile(reg, rest);
  const inChannel = aflevering ? [...tests, channelTest(reg, aflevering)] : tests;
  const found = excipientFilter(reg, passing(reg, inChannel), contains, avoid, input);
  const list = shown(reg, found.rows, input.max, found.door);
  // zonder_recept leaves out what needs a prescription for some pack sizes only: say how many
  const some = aflevering === "zonder_recept" ? excipientFilter(reg, passing(reg, [...tests, partlyPrescription(reg)]), contains, avoid, input).rows.length : 0;
  const order = orderNote(input.tekst ?? "", found.rows.map((i) => reg.naam[i] as string));
  const extra = [...notes(reg, input, list.rows.map((r) => r.nummer)), ...(some ? [partlyNote(some)] : []), ...(order ? [order] : [])];
  return {
    ...list,
    ...found.part,
    ...(input.per && found.rows.length ? { verdeling: breakdown(reg, found.rows, input.per) } : {}),
    ...(found.rows.length === 0 && found.aside === 0 && some === 0 ? noMatch(reg, onbekend, onlyStrength(reg, input, contains, avoid)) : {}),
    ...(extra.length ? { notities: extra } : {}),
    ...frame(reg),
    letOp: `${frame(reg).letOp} ${AVAILABILITY}`,
  };
});
