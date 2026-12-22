/** cbg_search: the registrations that pass every filter, counted, with the first of them in name order. */
import { Effect } from "effect";
import type { ToolInputError } from "../../core/errors.ts";
import { AVAILABILITY, fileOf, frame, numberNote, shortRow } from "./answer.ts";
import { breakdown, type Per } from "./breakdown.ts";
import type { Matched } from "./excipients.ts";
import type { Register } from "./file.ts";
import { compile, type Criteria, type Test, type Unknown } from "./filters.ts";
import { register } from "./register.ts";
import { excipientTerms, withAll, without, type UnclearRows, type Without } from "./without.ts";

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

function terms(reg: Register, asked: readonly string[] | undefined): Effect.Effect<Matched[], ToolInputError> {
  const found = excipientTerms(reg, asked ?? []);
  return Array.isArray(found) ? Effect.succeed(found) : Effect.fail(found);
}

function unclearPart(unclear: UnclearRows) {
  return { aantal: unclear.rows.length, ...(unclear.ingredienten.length ? { ingredienten: unclear.ingredienten } : {}) };
}

/** Terms outside the allergen table: the names were only searched for the text, so say so. */
function textOnly(terms: readonly Matched[]) {
  const free = terms.filter((t) => !t.known).map((t) => t.term);
  if (free.length === 0) return {};
  return { alleenOpTekst: free, waarschuwing: `${free.join(", ")}: matched on the text of the names only, not a known allergen here; other names for it are missed.` };
}

function withoutPart(w: Without, terms: readonly Matched[]) {
  const unclear = w.onduidelijk.rows.length;
  const free = textOnly(terms);
  return {
    zonderAangetoond: w.rows.length,
    bevatHet: w.bevatHet,
    onduidelijk: unclearPart(w.onduidelijk),
    hulpstoffenNietIngevuld: w.nietIngevuld,
    hulpstoffen: w.hulpstoffen,
    ...(free.alleenOpTekst ? { alleenOpTekst: free.alleenOpTekst } : {}),
    melding: [
      `Not counted as "without": ${w.bevatHet} that list it, ${unclear} with an ingredient whose origin is not named, ${w.nietIngevuld} with no excipients filled in.`,
      unclear ? "toonOnduidelijk lists the unclear ones." : "",
      free.waarschuwing ?? "",
      "Flavours, inks, mixtures and manufacturing residues (e.g. egg in vaccines) are not all named: the leaflet (bijsluiter) is decisive, ask a pharmacist.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

function withPart(found: ReturnType<typeof withAll>, terms: readonly Matched[]) {
  const free = textOnly(terms);
  const maybe = found.misschien.rows.length;
  return {
    hulpstoffen: found.hulpstoffen,
    ...(maybe ? { misschienOok: { ...unclearPart(found.misschien), melding: `${maybe} more may have it, by an ingredient whose origin is not named: not counted as "with".` } } : {}),
    ...free,
  };
}

function notes(reg: Register, input: SearchInput, numbers: readonly string[]): string[] {
  const out: string[] = [];
  if (input.atc !== undefined) out.push(`${reg.atc.filter((a) => a.length === 0).length} registrations without an ATC code (mostly homeopathic) cannot be found by atc.`);
  if (input.aflevering !== undefined || input.per === "aflevering") out.push(AVAILABILITY);
  const numbered = numberNote(numbers);
  if (numbered) out.push(numbered);
  return out;
}

function noMatch(reg: Register, onbekend: readonly Unknown[]) {
  const why = onbekend.length ? onbekend.map((u) => u.melding).join(" ") : "Each filter may match, but no registration passes all of them: drop one.";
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
function excipientFilter(reg: Register, rows: readonly number[], contains: readonly Matched[], avoid: readonly Matched[], input: SearchInput) {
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

export const search = Effect.fn("cbg.search")(function* (input: SearchInput) {
  const reg = yield* register();
  const contains = yield* terms(reg, input.bevat);
  const avoid = yield* terms(reg, input.zonder);
  const { tests, onbekend } = compile(reg, input);
  const found = excipientFilter(reg, passing(reg, tests), contains, avoid, input);
  const list = shown(reg, found.rows, input.max, found.door);
  const extra = notes(reg, input, list.rows.map((r) => r.nummer));
  return {
    ...list,
    ...found.part,
    ...(input.per && found.rows.length ? { verdeling: breakdown(reg, found.rows, input.per) } : {}),
    ...(found.rows.length === 0 && found.aside === 0 ? noMatch(reg, onbekend) : {}),
    ...(extra.length ? { notities: extra } : {}),
    ...frame(reg),
  };
});
