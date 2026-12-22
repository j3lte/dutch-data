/** One organisation: its record, contact details and codes; more parts on request. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import * as api from "./client.ts";
import { extra, FAILED, type Failed, type RooError, type RooFn, type RooServices } from "./client.ts";
import type { Org } from "./match.ts";
import { BRON, pageUrl, PAGES, segmentOf, type Life } from "./model.ts";
import { orgsFor, resolve, type Resolved } from "./resolve.ts";
import { changeRow, droppedNote, involves, isEmpty, newestFirst, type ChangeRow } from "./rows.ts";
import { RooSeed } from "./seed.ts";
import type { ChangeEvent } from "./events.ts";
import type { Owner } from "./personal.ts";
import type { Addresses, Contact, Detail, Identifiers } from "./shape.ts";
import { facts, formerOn, knownStatuses, lastDay, lifeFrom, NO_CLASSES, today, unsettled, verify, type Status } from "./status.ts";
import { timeline, touched, versions, type Timeline } from "./timeline.ts";

export const PARTS = ["beschrijving", "regelingen", "woo", "classificaties", "domeinen"] as const;
export type Part = (typeof PARTS)[number];

const LIST_MAX = 20;
const CHANGES_MAX = 5;

/** Why statuses in a candidate list may be old. */
function uncheckedNote(statuses: ReadonlyMap<string, Status>, codes: readonly string[], checkedOn: string): string[] {
  const n = codes.filter((c) => statuses.get(c)?.seed === true).length;
  return n === 0 ? [] : [`Van ${n} organisaties (geen gemeente, provincie, waterschap of ministerie) is het bestaan gecontroleerd op ${checkedOn}, niet nu; roo_organisation controleert er een.`];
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
const changesOf = Effect.fn("roo.changesOf")(function* (code: string, line: Timeline, names: ReadonlyMap<string, string>, day: string): RooFn<{ rows: ChangeRow[]; total: number; notes: string[] }> {
  const codes = new Set([code]);
  const events = line.events.filter((e) => !isEmpty(e) && involves(e, codes)).sort(newestFirst);
  const shown = events.slice(0, CHANGES_MAX);
  const { was, failed, notes } = yield* versions(line.events, shown);
  return { rows: shown.map((e) => changeRow(e, { now: names, was, failed }, day)), total: events.length, notes };
});

interface Contacts {
  contact: Contact | undefined | Failed;
  addresses: Addresses | undefined | Failed;
}

const contactsOf = Effect.fn("roo.contacts")(function* (code: string, owner: Owner): RooFn<Contacts> {
  const [contact, addresses] = yield* Effect.all([extra(api.contact(code, owner)), extra(api.addresses(code))], { concurrency: 2 });
  return { contact, addresses };
});

const WITHHELD: readonly [keyof Contact, string][] = [
  ["achtergehouden", "Een e-mailadres is weggelaten omdat het van een persoon kan zijn."],
  ["mobielWeggelaten", "Een mobiel nummer is weggelaten omdat het van een persoon kan zijn."],
];

/** The contact fields as shown, with what has to be said about them. */
function contactPart(c: Contacts): Extra {
  const contact: Contact = c.contact === FAILED ? {} : (c.contact ?? {});
  const { achtergehouden: _mail, mobielWeggelaten: _mobile, ...shown } = contact;
  const fields = { ...shown, ...(c.addresses === FAILED ? {} : c.addresses) };
  const failed = [
    ...(c.contact === FAILED ? ["De contactgegevens (telefoon, e-mail, website) zijn niet opgehaald (storing)."] : []),
    ...(c.addresses === FAILED ? ["Het adres is niet opgehaald (storing)."] : []),
  ];
  const withheld = WITHHELD.flatMap(([key, note]) => (contact[key] ? [note] : []));
  const reach = ["telefoon", "email", "bezoekadres", "postadres"].some((k) => k in fields);
  const none = reach || failed.length + withheld.length > 0 ? [] : ["Het register heeft geen contactgegevens (adres, telefoon of e-mail) voor deze organisatie."];
  return { fields, notes: [...failed, ...withheld, ...none] };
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
const lifeOfRecord = Effect.fn("roo.lifeOfRecord")(function* (d: Detail, line: Timeline, day: string): RooFn<{ life: Life; notes: string[] }> {
  const seed = yield* RooSeed;
  const announced = line.announced.some((e) => touched(e).includes(d.code));
  const active = announced ? yield* extra(api.activeClasses()) : new Map<string, string[]>();
  return { life: lifeFrom(d.code, d, facts(seed, line, day, active)), notes: active === FAILED ? [NO_CLASSES] : [] };
});

function nameOf(orgs: ReadonlyMap<string, Org>, code: string | undefined): string | undefined {
  return code === undefined ? undefined : `${orgs.get(code)?.naam ?? code} (${code})`;
}

/** The bodies that took over from `code`, by the change events. */
function successors(code: string, events: readonly ChangeEvent[]): string[] {
  return [...new Set(events.filter((e) => e.opgeheven.includes(code)).flatMap((e) => [...e.nieuw, ...e.blijft]))];
}

/** The register can still name an abolished ministry as the responsible one. */
const ministryNotes = Effect.fn("roo.ministryNotes")(function* (code: string | undefined, line: Timeline, day: string): RooFn<string[]> {
  const ended = formerOn(yield* RooSeed, day, line.events);
  if (code === undefined || !ended.has(code)) return [];
  const next = successors(code, line.events);
  const orgs = yield* orgsFor([code, ...next]);
  const last = ended.get(code) || "datum niet in het register";
  const into = next.length === 0 ? "" : `; overgegaan in ${next.map((c) => nameOf(orgs, c)).join(", ")}`;
  return [`Het verantwoordelijke ministerie in het register, ${nameOf(orgs, code)}, is opgeheven (laatste dag ${last})${into}.`];
});

interface Found {
  record: Detail;
  life: Life;
  ids: Identifiers | undefined | Failed;
  orgs: ReadonlyMap<string, Org>;
  line: Timeline;
  notes: string[];
}

/** The record, its life, its codes and the names it refers to. Only the record itself can fail the call. */
const lookUp = Effect.fn("roo.lookUp")(function* (code: string, r: Resolved, day: string): Effect.fn.Return<Found, RooError | ToolInputError, RooServices> {
  const record = yield* api.detail(code);
  if (record === undefined) return yield* inputError(`No organisation with code ${code} in the Register van Overheidsorganisaties`, "Give a name, or find the code with roo_search.");
  const line = yield* timeline([segmentOf(code)], new Set([code]));
  const [lived, ids, orgs, ministry] = yield* Effect.all(
    [
      lifeOfRecord(record, line, day),
      r.ids === undefined ? extra(api.identifiers(code)) : Effect.succeed<Identifiers | undefined>(r.ids),
      orgsFor([code, ...(record.ministerie === undefined ? [] : [record.ministerie])]),
      ministryNotes(record.ministerie, line, day),
    ],
    { concurrency: 4 },
  );
  return { record, life: lived.life, ids, orgs, line, notes: [...lived.notes, ...ministry] };
});

/** The codes and the page link; without them it is said why there is none. */
function identity(ids: Identifiers | undefined | Failed, naam: string): { codes: Omit<Identifiers, "naam">; bron: string; notes: string[] } {
  if (ids === FAILED) return { codes: {}, bron: PAGES, notes: ["De nummers (KvK, OIN, RSIN) en de paginalink zijn niet opgehaald (storing)."] };
  const { naam: pageName, ...codes } = ids ?? {};
  if (codes.systeemId === undefined) return { codes, bron: PAGES, notes: ["Het register geeft voor deze organisatie geen systeemId, dus geen directe paginalink."] };
  return { codes, bron: pageUrl(codes.systeemId, pageName ?? naam), notes: [] };
}

const partOf = Effect.fn("roo.part")(function* (part: Part, code: string, max: number, day: string): Effect.fn.Return<Extra, never, RooServices> {
  const got = yield* extra(PART[part](code, max, day));
  return got === FAILED ? { fields: {}, notes: [`Onderdeel ${part} is niet opgehaald (storing).`] } : got;
});

const one = Effect.fn("roo.one")(function* (code: string, parts: readonly Part[], max: number, r: Resolved): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const day = yield* today;
  const { record: d, life, ids, orgs, line, notes } = yield* lookUp(code, r, day);
  // a former body's address and number are history: not shown, not asked
  const current = life.status !== "opgeheven";
  const [contacts, extras] = yield* Effect.all(
    [
      current ? Effect.map(contactsOf(code, d), contactPart) : Effect.succeed<Extra>({ fields: {}, notes: [] }),
      current ? Effect.forEach(parts, (p) => partOf(p, code, max, day), { concurrency: 4 }) : Effect.succeed<Extra[]>([]),
    ],
    { concurrency: 2 },
  );
  const { codes, bron, notes: noPage } = identity(ids, d.naam);
  const names = new Map([...orgs.values()].map((o) => [o.code, o.naam]));
  const changes = yield* changesOf(code, line, names, day);
  const cutChanges = changes.total > changes.rows.length ? [`${changes.rows.length} van ${changes.total} wijzigingen getoond; alle: roo_changes.`] : [];
  const all = [...r.notes, ...droppedNotes(code, line, names), ...line.notes, ...notes, ...changes.notes, ...cutChanges, ...contacts.notes, ...extras.flatMap((x) => x.notes), ...noPage];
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
    bron,
    register: BRON,
  };
});

export const organisation = Effect.fn("roo.organisation")(function* (input: { organisatie: string; onderdelen?: readonly Part[]; max: number }): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const r = yield* resolve(input.organisatie);
  const [code, ...more] = r.codes;
  if (code === undefined || more.length > 0) return yield* candidates(r);
  return yield* one(code, [...new Set(input.onderdelen)], input.max, r);
});
