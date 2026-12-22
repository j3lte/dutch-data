/** One organisation: its record, contact details and codes; more parts on request. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import * as api from "./client.ts";
import type { RooError, RooFn, RooServices } from "./client.ts";
import type { Org } from "./match.ts";
import { BRON, pageUrl, PAGES, segmentOf, type Life } from "./model.ts";
import { orgsFor, resolve, type Resolved } from "./resolve.ts";
import { changeRow, droppedNote, involves, isEmpty, newestFirst, type ChangeRow } from "./rows.ts";
import { RooSeed } from "./seed.ts";
import type { Owner } from "./personal.ts";
import type { Addresses, Contact, Detail, Identifiers } from "./shape.ts";
import { facts, knownStatuses, lastDay, lifeFrom, today, unsettled, verify, type Status } from "./status.ts";
import { timeline, touched, versions, type Timeline } from "./timeline.ts";

export const PARTS = ["beschrijving", "regelingen", "woo", "classificaties", "domeinen"] as const;
export type Part = (typeof PARTS)[number];

const LIST_MAX = 20;
const CHANGES_MAX = 5;

/** Why statuses in a candidate list may be old. */
function uncheckedNote(statuses: ReadonlyMap<string, Status>, codes: readonly string[], checkedOn: string): string[] {
  const n = codes.filter((c) => statuses.get(c)?.seed === true).length;
  return n === 0 ? [] : [`Van ${n} organisaties zonder classificatie is het bestaan gecontroleerd op ${checkedOn}, niet nu; roo_organisation controleert er een.`];
}

/** Several organisations answer to the input: which they are and whether they exist. */
const candidates = Effect.fn("roo.candidates")(function* (r: Resolved): RooFn<object> {
  const byCode = yield* orgsFor(r.codes);
  const shown = r.codes.slice(0, LIST_MAX);
  const { statuses, facts: f, line } = yield* knownStatuses(shown);
  yield* verify(unsettled(statuses, shown), statuses, f, 10);
  const rows = shown.map((code) => {
    const s = statuses.get(code);
    return { code, naam: byCode.get(code)?.naam ?? code, soort: byCode.get(code)?.type ?? null, status: s?.status ?? "onbekend", tot: lastDay(s) };
  });
  const cut = r.codes.length > shown.length ? [`${shown.length} van ${r.codes.length} treffers getoond; maak de naam specifieker.`] : [];
  const unchecked = uncheckedNote(statuses, shown, (yield* RooSeed).gecontroleerd);
  return { organisaties: rows, opmerkingen: [...r.notes, ...cut, ...unchecked, ...line.notes, "Meer organisaties passen: vraag roo_organisation met de code."], bron: PAGES, register: BRON };
});

function message(naam: string, life: Life): string | undefined {
  if (life.status === "opgeheven") return `${naam} is opgeheven (laatste dag ${life.tot}) en bestaat niet meer.`;
  if (life.status === "nog niet opgericht") return `${naam} bestaat nog niet: begint op ${life.sinds}.`;
  return life.tot === undefined ? undefined : `${naam} bestaat nog, maar houdt na ${life.tot} op te bestaan.`;
}

/** An announced change of this organisation that the register dropped. */
function droppedNotes(code: string, line: Timeline, names: ReadonlyMap<string, string>): string[] {
  return line.dropped.filter((e) => touched(e).includes(code)).map((e) => droppedNote(e, names));
}

/** The newest changes that involve the organisation: the same events as roo_changes. */
const changesOf = Effect.fn("roo.changesOf")(function* (code: string, line: Timeline, names: ReadonlyMap<string, string>, day: string): RooFn<{ rows: ChangeRow[]; total: number }> {
  const codes = new Set([code]);
  const events = line.events.filter((e) => !isEmpty(e) && involves(e, codes)).sort(newestFirst);
  const shown = events.slice(0, CHANGES_MAX);
  const was = yield* versions(shown);
  return { rows: shown.map((e) => changeRow(e, { now: names, was }, day)), total: events.length };
});

type Contacts = Contact & Addresses;

const contactsOf = Effect.fn("roo.contacts")(function* (code: string, owner: Owner): RooFn<Contacts> {
  const [contact, addresses] = yield* Effect.all([api.contact(code, owner), api.addresses(code)], { concurrency: 2 });
  return { ...contact, ...addresses };
});

/** The contact fields as shown, with what has to be said about them. */
function contactPart(c: Contacts): Extra {
  const { achtergehouden, ...fields } = c;
  const withheld = achtergehouden ? ["Een e-mailadres is weggelaten omdat het van een persoon kan zijn."] : [];
  const reach = [fields.telefoon, fields.email, fields.bezoekadres, fields.postadres].some((x) => x !== undefined);
  return { fields, notes: [...withheld, ...(reach ? [] : ["Het register heeft geen contactgegevens (adres, telefoon of e-mail) voor deze organisatie."])] };
}

interface Extra {
  fields: Record<string, unknown>;
  notes: string[];
}

function cut(rows: readonly unknown[], max: number, what: string): string[] {
  return rows.length > max ? [`${max} van ${rows.length} ${what} getoond; verhoog max voor meer.`] : [];
}

/** Running registrations first; how many ended ones are among them is said. */
function running<A extends { tot?: string }>(rows: readonly A[], day: string, what: string): { rows: A[]; notes: string[] } {
  const ended = (r: A) => r.tot !== undefined && r.tot < day;
  const n = rows.filter(ended).length;
  return { rows: rows.toSorted((a, b) => Number(ended(a)) - Number(ended(b))), notes: n === 0 ? [] : [`${n} van de ${what} zijn beëindigd (zie tot).`] };
}

/** One `onderdelen` value: its request and how it enters the answer. */
const PART: Readonly<Record<Part, (code: string, max: number, day: string) => Effect.Effect<Extra, RooError, RooServices>>> = {
  beschrijving: (code) => Effect.map(api.description(code), (text) => (text ? { fields: { beschrijving: text }, notes: [] } : { fields: {}, notes: ["Het register heeft geen beschrijving van deze organisatie."] })),
  regelingen: (code, max) => Effect.map(api.arrangements(code), (rows = []) => ({ fields: { regelingen: rows.slice(0, max) }, notes: cut(rows, max, "regelingen") })),
  woo: (code) => Effect.map(api.wooIndex(code), (woo) => (woo === undefined ? { fields: { woo: null }, notes: ["Het register heeft geen Woo-informatie voor deze organisatie."] } : { fields: { woo }, notes: [] })),
  classificaties: (code, _max, day) =>
    Effect.map(api.classifications(code), (all = []) => {
      const { rows, notes } = running(all, day, "classificaties");
      return { fields: { classificaties: rows }, notes };
    }),
  domeinen: (code, max, day) =>
    Effect.map(api.domains(code), (all = []) => {
      const { rows, notes } = running(all, day, "domeinen");
      return { fields: { domeinen: rows.slice(0, max) }, notes: [...notes, ...cut(rows, max, "domeinen")] };
    }),
};

/** The fields that are there: nothing is written as null or empty. */
function present(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined));
}

/** Life by the record, the events and, after an announced change, the classifications. */
const lifeOfRecord = Effect.fn("roo.lifeOfRecord")(function* (d: Detail, line: Timeline, day: string): RooFn<Life> {
  const seed = yield* RooSeed;
  const announced = line.announced.some((e) => touched(e).includes(d.code));
  return lifeFrom(d.code, d, facts(seed, line, day, announced ? yield* api.activeClasses() : new Map()));
});

function nameOf(orgs: ReadonlyMap<string, Org>, code: string | undefined): string | undefined {
  return code === undefined ? undefined : `${orgs.get(code)?.naam ?? code} (${code})`;
}

interface Found {
  record: Detail;
  life: Life;
  ids: Identifiers | undefined;
  orgs: ReadonlyMap<string, Org>;
  line: Timeline;
}

/** The record, its life, its codes and the names it refers to. */
const lookUp = Effect.fn("roo.lookUp")(function* (code: string, r: Resolved, day: string): Effect.fn.Return<Found, RooError | ToolInputError, RooServices> {
  const record = yield* api.detail(code);
  if (record === undefined) return yield* inputError(`No organisation with code ${code} in the Register van Overheidsorganisaties`, "Give a name, or find the code with roo_search.");
  const line = yield* timeline([segmentOf(code)]);
  const [life, ids, orgs] = yield* Effect.all(
    [lifeOfRecord(record, line, day), r.ids === undefined ? api.identifiers(code) : Effect.succeed<Identifiers | undefined>(r.ids), orgsFor([code, ...(record.ministerie === undefined ? [] : [record.ministerie])])],
    { concurrency: 3 },
  );
  return { record, life, ids, orgs, line };
});

const one = Effect.fn("roo.one")(function* (code: string, parts: readonly Part[], max: number, r: Resolved): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const day = yield* today;
  const { record: d, life, ids, orgs, line } = yield* lookUp(code, r, day);
  // a former body's address and number are history: not shown, not asked
  const current = life.status !== "opgeheven";
  const [contacts, extras] = yield* Effect.all(
    [
      current ? Effect.map(contactsOf(code, d), contactPart) : Effect.succeed<Extra>({ fields: {}, notes: [] }),
      current ? Effect.forEach(parts, (p) => PART[p](code, max, day), { concurrency: 4 }) : Effect.succeed<Extra[]>([]),
    ],
    { concurrency: 2 },
  );
  const { naam: pageName, ...codes } = ids ?? {};
  const names = new Map([...orgs.values()].map((o) => [o.code, o.naam]));
  const changes = yield* changesOf(code, line, names, day);
  const cutChanges = changes.total > changes.rows.length ? [`${changes.rows.length} van ${changes.total} wijzigingen getoond; alle: roo_changes.`] : [];
  const noPage = codes.systeemId === undefined ? ["Het register geeft voor deze organisatie geen systeemId, dus geen directe paginalink."] : [];
  const all = [...r.notes, ...droppedNotes(code, line, names), ...line.notes, ...cutChanges, ...contacts.notes, ...extras.flatMap((x) => x.notes), ...noPage];
  const provincie = d.provincie === undefined ? undefined : orgs.get(d.provincie)?.naam.replace(/^provincie /, "");
  return {
    naam: d.naam,
    soort: d.soort,
    status: life.status,
    ...present({ sinds: life.sinds, tot: life.tot, melding: message(d.naam, life), afkorting: d.afkorting, provincie, ministerie: nameOf(orgs, d.ministerie), kaderwetZbo: d.kaderwetZbo }),
    codes: { code, ...codes },
    ...contacts.fields,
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
