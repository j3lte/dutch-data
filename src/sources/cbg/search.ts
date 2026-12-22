/** cbg_search: the registrations that pass every filter, counted, with the first of them in name order. */
import { Effect } from "effect";
import type { ToolInputError } from "../../core/errors.ts";
import { AVAILABILITY, fileOf, frame, shortRow } from "./answer.ts";
import { breakdown, type Per } from "./breakdown.ts";
import type { Matched } from "./excipients.ts";
import type { Register } from "./file.ts";
import { compile, containsAll, excipientTerms, without, type Criteria, type Test, type Unknown, type Without } from "./filters.ts";
import { register } from "./register.ts";

export interface SearchInput extends Criteria {
  per?: Per;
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

function withoutPart(w: Without) {
  return {
    hulpstoffen: w.hulpstoffen,
    bevatHet: w.bevatHet,
    hulpstoffenNietIngevuld: w.nietIngevuld,
    ...(w.onduidelijk.aantal ? { onduidelijk: w.onduidelijk } : {}),
    melding:
      `Left out: ${w.bevatHet} that list it and ${w.nietIngevuld} with no excipients filled in (unknown, not "without"). ` +
      (w.onduidelijk.aantal ? `${w.onduidelijk.aantal} of the matches list a name that does not say its origin (onduidelijk). ` : "") +
      "Flavours, inks and other mixtures are named, not their contents: the leaflet (bijsluiter) is decisive, ask a pharmacist.",
  };
}

function notes(reg: Register, input: SearchInput): string[] {
  const out: string[] = [];
  if (input.atc !== undefined) out.push(`${reg.atc.filter((a) => a.length === 0).length} registrations without an ATC code (mostly homeopathic) cannot be found by atc.`);
  if (input.aflevering !== undefined || input.per === "aflevering") out.push(AVAILABILITY);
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

function shown(reg: Register, rows: readonly number[], max: number) {
  const list = rows.slice(0, max).map((i) => shortRow(reg, i));
  const more = rows.length > list.length ? { meer: `${list.length} of ${rows.length} shown, in name order: narrow the search, use per for a breakdown, or raise max (at most 100).` } : {};
  return { totaal: rows.length, telt: COUNTS, rows: list, ...more };
}

export const search = Effect.fn("cbg.search")(function* (input: SearchInput) {
  const reg = yield* register();
  const contains = yield* terms(reg, input.bevat);
  const avoid = yield* terms(reg, input.zonder);
  const { tests, onbekend } = compile(reg, input);
  const base = passing(reg, [...tests, ...containsAll(reg, contains)]);
  const left = avoid.length ? without(reg, base, avoid) : undefined;
  const rows = left ? left.rows : base;
  const extra = notes(reg, input);
  return {
    ...shown(reg, rows, input.max),
    ...(left ? { zonder: withoutPart(left) } : {}),
    ...(input.per && rows.length ? { verdeling: breakdown(reg, rows, input.per) } : {}),
    ...(rows.length === 0 && !left?.bevatHet && !left?.nietIngevuld ? noMatch(reg, onbekend) : {}),
    ...(extra.length ? { notities: extra } : {}),
    ...frame(reg),
  };
});
