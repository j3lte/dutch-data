/** One organisation: its record, contact details and codes; more parts on request. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import * as api from "./client.ts";
import type { RooError, RooFn, RooServices } from "./client.ts";
import type { Org } from "./match.ts";
import { BRON, lifeOf, pageUrl, PAGES, type Life } from "./model.ts";
import { orgsFor, resolve, type Resolved } from "./resolve.ts";
import { changeRow, involves, isEmpty, newestFirst, type ChangeRow } from "./rows.ts";
import { SEED } from "./seed.ts";
import type { Detail, Identifiers } from "./shape.ts";
import { formerOn, knownStatuses, lastDay, today, unsettled, verify } from "./status.ts";

export const PARTS = ["beschrijving", "regelingen", "woo", "classificaties", "domeinen"] as const;
export type Part = (typeof PARTS)[number];

const LIST_MAX = 20;
const CHANGES_MAX = 5;

/** Several organisations answer to the input: which they are and whether they exist. */
const candidates = Effect.fn("roo.candidates")(function* (r: Resolved): RooFn<object> {
  const byCode = yield* orgsFor(r.codes);
  const shown = r.codes.slice(0, LIST_MAX);
  const statuses = yield* knownStatuses(shown);
  yield* verify(unsettled(statuses, shown), statuses, 10);
  const rows = shown.map((code) => {
    const s = statuses.get(code);
    return { code, naam: byCode.get(code)?.naam ?? code, soort: byCode.get(code)?.type ?? null, status: s?.status ?? "onbekend", tot: lastDay(s) };
  });
  const cut = r.codes.length > shown.length ? [`${shown.length} van ${r.codes.length} treffers getoond; maak de naam specifieker.`] : [];
  return { organisaties: rows, opmerkingen: [...r.notes, ...cut, "Meer organisaties passen: vraag roo_organisation met de code."], bron: PAGES, register: BRON };
});

function message(naam: string, life: Life): string | undefined {
  if (life.status === "opgeheven") return `${naam} is opgeheven (laatste dag ${life.tot}) en bestaat niet meer.`;
  if (life.status === "nog niet opgericht") return `${naam} bestaat nog niet: begint op ${life.sinds}.`;
  return life.tot === undefined ? undefined : `${naam} bestaat nog, maar houdt na ${life.tot} op te bestaan.`;
}

/** The newest changes that involve the organisation, from the seed: no request. */
function changesOf(code: string, names: ReadonlyMap<string, string>, day: string): { rows: ChangeRow[]; total: number } {
  const codes = new Set([code]);
  const events = SEED.events.filter((e) => !isEmpty(e) && involves(e, codes)).sort(newestFirst);
  return { rows: events.slice(0, CHANGES_MAX).map((e) => changeRow(e, { now: names, was: SEED.was }, day)), total: events.length };
}

interface Contacts {
  telefoon?: string;
  email?: string;
  website?: string;
  contactformulier?: string;
  bezoekadres?: string;
  postadres?: string;
}

const contactsOf = Effect.fn("roo.contacts")(function* (code: string): RooFn<Contacts> {
  const [contact, addresses] = yield* Effect.all([api.contact(code), api.addresses(code)], { concurrency: 2 });
  return { ...contact, ...addresses };
});

interface Extra {
  fields: Record<string, unknown>;
  notes: string[];
}

function cut(rows: readonly unknown[], max: number, what: string): string[] {
  return rows.length > max ? [`${max} van ${rows.length} ${what} getoond; verhoog max voor meer.`] : [];
}

/** One `onderdelen` value: its request and how it enters the answer. */
const PART: Readonly<Record<Part, (code: string, max: number) => Effect.Effect<Extra, RooError, RooServices>>> = {
  beschrijving: (code) => Effect.map(api.description(code), (text) => (text ? { fields: { beschrijving: text }, notes: [] } : { fields: {}, notes: ["Het register heeft geen beschrijving van deze organisatie."] })),
  regelingen: (code, max) => Effect.map(api.arrangements(code), (rows = []) => ({ fields: { regelingen: rows.slice(0, max) }, notes: cut(rows, max, "regelingen") })),
  woo: (code) => Effect.map(api.wooIndex(code), (woo) => (woo === undefined ? { fields: { woo: null }, notes: ["Het register heeft geen Woo-informatie voor deze organisatie."] } : { fields: { woo }, notes: [] })),
  classificaties: (code) => Effect.map(api.classifications(code), (rows = []) => ({ fields: { classificaties: rows }, notes: [] })),
  domeinen: (code, max) => Effect.map(api.domains(code), (rows = []) => ({ fields: { domeinen: rows.slice(0, max) }, notes: cut(rows, max, "domeinen") })),
};

function provinceName(orgs: ReadonlyMap<string, Org>, code: string | undefined): string | undefined {
  return code === undefined ? undefined : orgs.get(code)?.naam.replace(/^provincie /, "");
}

/** Some records lack the end date that the change events give. */
function lifeFrom(d: Detail, day: string): Life {
  const ended = formerOn(day).get(d.code);
  return lifeOf(ended && d.einddatum === undefined ? { ...d, einddatum: ended } : d, day);
}

/** The fields that are there: nothing is written as null or empty. */
function present(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined));
}

const one = Effect.fn("roo.one")(function* (code: string, parts: readonly Part[], max: number, r: Resolved): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const d: Detail | undefined = yield* api.detail(code);
  if (d === undefined) return yield* inputError(`No organisation with code ${code} in the Register van Overheidsorganisaties`, "Give a name, or find the code with roo_search.");
  const day = yield* today;
  const life = lifeFrom(d, day);
  // a former body's address and number are history: not shown, not asked
  const current = life.status !== "opgeheven";
  const [ids, orgs, contacts, extras] = yield* Effect.all(
    [
      r.ids === undefined ? api.identifiers(code) : Effect.succeed<Identifiers | undefined>(r.ids),
      orgsFor([code]),
      current ? contactsOf(code) : Effect.succeed<Contacts>({}),
      current ? Effect.forEach(parts, (p) => PART[p](code, max), { concurrency: 4 }) : Effect.succeed<Extra[]>([]),
    ],
    { concurrency: 4 },
  );
  const { naam: pageName, ...codes } = ids ?? {};
  const changes = changesOf(code, new Map([...orgs.values()].map((o) => [o.code, o.naam])), day);
  const melding = message(d.naam, life);
  const provincie = provinceName(orgs, d.provincie);
  const all = [...r.notes, ...(changes.total > changes.rows.length ? [`${changes.rows.length} van ${changes.total} wijzigingen getoond; alle: roo_changes.`] : []), ...extras.flatMap((x) => x.notes)];
  if (codes.systeemId === undefined) all.push("Het register geeft voor deze organisatie geen systeemId, dus geen directe paginalink.");
  return {
    naam: d.naam,
    soort: d.soort,
    status: life.status,
    ...present({ sinds: life.sinds, tot: life.tot, melding, afkorting: d.afkorting, provincie }),
    codes: { code, ...codes },
    ...contacts,
    ...Object.assign({}, ...extras.map((x) => x.fields)),
    ...(changes.rows.length === 0 ? {} : { wijzigingen: changes.rows }),
    ...(all.length === 0 ? {} : { opmerkingen: all }),
    bron: codes.systeemId === undefined ? PAGES : pageUrl(codes.systeemId, pageName ?? d.naam),
    register: BRON,
  };
});

export const organisation = Effect.fn("roo.organisation")(function* (input: { organisatie: string; onderdelen?: readonly Part[]; max: number }): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const r = yield* resolve(input.organisatie);
  const [code, ...more] = r.codes;
  if (code === undefined || more.length > 0) return yield* candidates(r);
  return yield* one(code, [...new Set(input.onderdelen)], input.max, r);
});
