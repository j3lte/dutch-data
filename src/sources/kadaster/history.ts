/**
 * `kadaster_history`: the orchestration of one call. Only the history of the object asked is required; any other part
 * that fails is a row in `fouten` and the rest stays. Nothing is fetched twice, and what does not depend on each other
 * runs in parallel.
 */
import { Cause, Clock, Effect } from "effect";
import { clientMessage } from "../../core/errors.ts";
import { today } from "../../lib/dates.ts";
import * as answer from "./answer.ts";
import type { Names, Timed } from "./answer.ts";
import { ALIVE, candidateDays, changesOn, type Kandidaat, type Uitkomst } from "./changes.ts";
import { addressesBy, getAddress, getObject, getPand, getStreet, lvcUrl, objectsOfAddress, type KadasterError, type KadasterServices, type Kind } from "./client.ts";
import { builtSinceRegister, MIN_PCT, standsOn, type Footprint, type FootprintRow } from "./footprint.ts";
import { houseNumber, type AddressFacts, type AddressHit, type ObjectFacts, type PandFacts, type PandHistorie, type StreetFacts } from "./model.ts";
import * as notes from "./notes.ts";
import { pickObject, resolveInput, type Gevraagd, type ObjectTarget, type OtherTarget, type Target } from "./resolve.ts";
import { rowOn, timeline, type Row } from "./timeline.ts";

const LICENCE = "BAG (Kadaster): Public Domain Mark 1.0";
const MAX_PANDEN = 3;
const MAX_ADDRESSES = 2;
const MAX_STREETS = 2;
const MAX_FOOTPRINTS = 2;
const CONCURRENCY = 3;
/** Addresses of a number that are followed to find the object of a date. */
const MAX_EARLIER = 2;
const DEMOLISHED = "Pand gesloopt";

interface Failure {
  onderdeel: string;
  fout: string;
}

/** What the parts of one call add to: the failures and the notes. */
interface Gathered {
  fouten: Failure[];
  notities: string[];
}

type History<A> = Effect.Effect<A, KadasterError, KadasterServices>;
type Part<A> = Effect.Effect<A | undefined, never, KadasterServices>;
type Step<A> = Effect.fn.Return<A, KadasterError, KadasterServices>;

/** A part that may fail: its message becomes a row, and the part is missing. */
function part<A>(gathered: Gathered, onderdeel: string, effect: History<A>): Part<A> {
  return effect.pipe(
    Effect.catch((e) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        gathered.fouten.push({ onderdeel, fout: clientMessage(Cause.fail(e), now).message });
        return undefined;
      }),
    ),
  );
}

/** The values of all versions, those of the newest first, once each. */
function newestFirst<F>(versies: readonly { facts: F; begin: string }[], values: (f: F) => readonly string[]): string[] {
  const sorted = [...versies].sort((a, b) => b.begin.localeCompare(a.begin));
  return [...new Set(sorted.flatMap((v) => values(v.facts)).filter(Boolean))];
}

function capped(gathered: Gathered, ids: string[], max: number, what: string): string[] {
  if (ids.length > max) gathered.notities.push(notes.leftOut(ids.length - max, what));
  return ids.slice(0, max);
}

interface Pand extends Timed<PandFacts> {
  historie: PandHistorie;
}

const pandPart = Effect.fn("kadaster.history.panden")(function* (gathered: Gathered, ids: readonly string[], day: string) {
  const found = yield* Effect.forEach(ids, (id) => part(gathered, `pand ${id}`, getPand(id)), { concurrency: CONCURRENCY });
  return found.flatMap((historie): Pand[] => (historie ? [{ id: historie.id, historie, rows: timeline(historie.versies, day).rows }] : []));
});

/** The addresses and then their streets. */
const namePart = Effect.fn("kadaster.history.names")(function* (gathered: Gathered, ids: readonly string[], day: string) {
  const found = yield* Effect.forEach(ids, (id) => part(gathered, `nummeraanduiding ${id}`, getAddress(id)), { concurrency: CONCURRENCY });
  const histories = found.flatMap((h) => (h ? [h] : []));
  const straten = capped(gathered, newestFirst(histories.flatMap((h) => h.versies), (f: AddressFacts) => [f.straatId]), MAX_STREETS, "streets");
  const streets = yield* Effect.forEach(straten, (id) => part(gathered, `openbareruimte ${id}`, getStreet(id)), { concurrency: CONCURRENCY });
  return {
    adressen: new Map(histories.map((h) => [h.id, timeline(h.versies, day).rows])),
    straten: new Map(streets.flatMap((h): [string, Row<StreetFacts>[]][] => (h ? [[h.id, timeline(h.versies, day).rows]] : []))),
  } satisfies Names;
});

/** What a day without an entry means; of "nothing else" and "no such change" only when every pand was read. */
function reasonNote({ reden }: Uitkomst, { dag, meer }: Kandidaat): string | undefined {
  if (reden === "alleen") return meer ? undefined : notes.alone(dag);
  if (reden === "geen") return meer ? undefined : notes.noKind(dag);
  if (reden === "ontbreekt") return notes.missing(dag);
  return reden === "onvolledig" ? notes.incomplete(dag) : undefined;
}

const changePart = Effect.fn("kadaster.history.changes")(function* (gathered: Gathered, id: string, rows: readonly Row<ObjectFacts>[], day: string) {
  const { dagen, meer } = candidateDays(rows, day);
  if (meer) gathered.notities.push(notes.leftOut(meer, "days of change"));
  for (const k of dagen) if (k.meer) gathered.notities.push(notes.someBuildings(k.dag, k.panden.length, k.panden.length + k.meer));
  const found = yield* Effect.forEach(dagen, (k: Kandidaat) => part(gathered, `wijzigingen op ${k.dag}`, changesOn(id, k)), { concurrency: CONCURRENCY });
  const entries = [];
  for (const [i, u] of found.entries()) {
    if (!u) continue;
    if (u.entry) entries.push(u.entry);
    const text = reasonNote(u, dagen[i] as Kandidaat);
    if (text) gathered.notities.push(text);
    if (u.gepland.length) gathered.notities.push(notes.planned(u.gepland));
    if (u.ernaast.length) gathered.notities.push(notes.otherDocument(u.dag, u.ernaast));
  }
  if (entries.length) gathered.notities.push(notes.SAME_DAY);
  return entries;
});

interface Job {
  pand: Pand;
  demolished: boolean;
}

/** A demolished pand: what stands there now. One built since the register: what was demolished there. */
function jobsOf(pand: Pand): Job[] {
  const jobs: Job[] = [];
  if (pand.rows.find((r) => r.nu)?.facts.status === DEMOLISHED) jobs.push({ pand, demolished: false });
  if (builtSinceRegister(pand.rows)) jobs.push({ pand, demolished: true });
  return jobs;
}

function footprintNotes(gathered: Gathered, { pand, demolished }: Job, found: Footprint): void {
  if (found.overgeslagen) gathered.notities.push(notes.noFootprint(pand.id, found.overgeslagen));
  else if (!demolished && found.compleet && !found.rows.length) gathered.notities.push(notes.nothingNow(pand.id, MIN_PCT));
  if (!found.compleet) gathered.notities.push(notes.cutFootprint(pand.id));
  if (demolished && found.rows.length) gathered.notities.push(notes.NEVER_BUILT);
}

const footprintPart = Effect.fn("kadaster.history.footprint")(function* (gathered: Gathered, panden: readonly Pand[]) {
  const jobs = panden.map(jobsOf).filter((j) => j.length).slice(0, MAX_FOOTPRINTS).flat();
  const found = yield* Effect.forEach(
    jobs,
    (job) => part(gathered, `footprint of pand ${job.pand.id}`, standsOn(job.pand.id, job.pand.historie.geometrie, job.demolished)),
    { concurrency: CONCURRENCY },
  );
  const nu: FootprintRow[] = [];
  const eerder: FootprintRow[] = [];
  for (const [i, f] of found.entries()) {
    const job = jobs[i] as Job;
    if (!f) continue;
    footprintNotes(gathered, job, f);
    (job.demolished ? eerder : nu).push(...f.rows);
  }
  return { ...(nu.length ? { nuOpDezePlek: nu } : {}), ...(eerder.length ? { eerderOpDezePlek: eerder } : {}) };
});

function isThere(row: Row<ObjectFacts> | undefined, nummeraanduiding: string): boolean {
  return row !== undefined && ALIVE.has(row.facts.status) && row.facts.hoofdadres === nummeraanduiding;
}

/** How to search the asked address on another day; of a nummeraanduiding id it comes from its own history. */
function searchOf(gevraagd: Gevraagd, names: Names): { zoek: NonNullable<Gevraagd["zoek"]>; huisnummer: number; nummer: string } | undefined {
  if (gevraagd.zoek && gevraagd.nummer !== undefined) return { zoek: gevraagd.zoek, huisnummer: gevraagd.huisnummer ?? Number.parseInt(gevraagd.nummer, 10), nummer: gevraagd.nummer };
  const facts = names.adressen.get(gevraagd.nummeraanduiding)?.at(-1)?.facts;
  if (!facts?.postcode) return undefined;
  return { zoek: { postcode: facts.postcode }, huisnummer: Number.parseInt(facts.nummer, 10), nummer: facts.nummer };
}

/** Another nummeraanduiding first: the asked one is most likely of the object itself. */
function earlierFirst(hits: readonly AddressHit[], asked: string): AddressHit[] {
  return [...hits].sort((a, b) => Number(a.id === asked) - Number(b.id === asked) || b.begin.localeCompare(a.begin)).slice(0, MAX_EARLIER);
}

/** The other object that had the asked address on `datum`, such as the home before a split. */
const earlierObject = Effect.fn("kadaster.history.earlier")(function* (gathered: Gathered, { target, names, datum }: OnDate, gevraagd: Gevraagd): Step<object | undefined> {
  const search = searchOf(gevraagd, names);
  if (!search) return undefined;
  const { adressen, meer } = yield* addressesBy(search.zoek, search.huisnummer, datum);
  if (meer) gathered.notities.push(notes.MORE_ADDRESSES);
  const same = adressen.filter((h) => houseNumber(h.huisnummer, h.huisletter, h.toevoeging) === search.nummer);
  for (const hit of earlierFirst(same, gevraagd.nummeraanduiding)) {
    const { objecten } = yield* objectsOfAddress(hit.id, datum);
    const found = pickObject(objecten.filter((o) => o.id !== target.id));
    if (!found || !ALIVE.has(found.facts.status)) continue;
    // no period: the search gives one version, whose days are not those of the state
    const { status, oppervlakteM2, gebruiksdoelen } = found.facts;
    return { identificatie: found.id, status, oppervlakteM2, gebruiksdoelen: gebruiksdoelen.join(", ") };
  }
  return undefined;
});

interface OnDate {
  datum: string;
  target: ObjectTarget;
  rows: readonly Row<ObjectFacts>[];
  panden: readonly Pand[];
  names: Names;
}

/** What makes an address the same one. Not the postcode: it can change while street and number stay. */
type Written = Partial<Pick<AddressFacts, "straatId" | "nummer">>;

/** The asked address: what was typed or found, and the history of its nummeraanduiding when that was read. */
function askedAddress(gevraagd: Gevraagd, names: Names): Written {
  const known = names.adressen.get(gevraagd.nummeraanduiding)?.at(-1)?.facts;
  return { straatId: known?.straatId, nummer: gevraagd.nummer ?? known?.nummer };
}

/** One street, or two with one name: a street can get a new id and keep its name. Undefined when one of the two was not read. */
function sameStreet(names: Names, a: string, b: string | undefined): boolean | undefined {
  if (a === b) return true;
  const [first, second] = [names.straten.get(a), names.straten.get(b ?? "")];
  if (!first || !second) return undefined;
  const named = new Set(first.map((r) => r.facts.naam));
  return second.some((r) => named.has(r.facts.naam));
}

/** Undefined when it cannot be told: the street of a second address of an object is not read. */
function sameAddress(names: Names, asked: Written, then: Written): boolean | undefined {
  if (asked.nummer && asked.nummer !== then.nummer) return false;
  return asked.nummer && asked.straatId ? sameStreet(names, asked.straatId, then.straatId) : undefined;
}

/**
 * For an asked address: a note when the object of the answer had another one on that day. The same nummeraanduiding
 * with the same number is the asked address, also when its street or postcode changed.
 */
function addressNote({ datum, target, names }: OnDate, row: Row<ObjectFacts> | undefined): string | undefined {
  const { gevraagd } = target;
  const id = row?.facts.hoofdadres;
  if (!gevraagd || !id) return undefined;
  const asked = askedAddress(gevraagd, names);
  const then = rowOn(names.adressen.get(id) ?? [], datum)?.facts;
  if (id === gevraagd.nummeraanduiding && (!then || !asked.nummer || then.nummer === asked.nummer)) return undefined;
  const same = then && sameAddress(names, asked, then);
  if (same) return notes.otherNumber(datum, id);
  // with a BAG id of a nummeraanduiding no address was typed
  return notes.otherAddress(datum, answer.addressOn(names, id, datum) ?? `nummeraanduiding ${id}`, same === false && gevraagd.nummer !== undefined);
}

const objectOnDate = Effect.fn("kadaster.history.onDate")(function* (gathered: Gathered, asked: OnDate) {
  const { datum, target, rows, panden, names } = asked;
  const row = rowOn(rows, datum);
  const { gevraagd } = target;
  const other = gevraagd && !isThere(row, gevraagd.nummeraanduiding) ? yield* part(gathered, `address on ${datum}`, earlierObject(gathered, asked, gevraagd)) : undefined;
  gathered.notities.push(...answer.dateNotes(rows, datum));
  const moved = addressNote(asked, row);
  if (moved) gathered.notities.push(moved);
  if (other) gathered.notities.push(notes.otherObject(datum));
  const theirs = new Set(row?.facts.panden);
  return {
    datum,
    object: answer.objectOn(target.id, rows, datum),
    panden: answer.pandsOn(panden.filter((p) => theirs.has(p.id)), datum),
    adres: row ? answer.addressOn(names, row.facts.hoofdadres, datum) : null,
    ...(other ? { eerderObject: other } : {}),
  };
});

/** The end of every answer: failures, notes once each, and the sources that were read. */
function closing(gathered: Gathered, read: readonly (readonly [Kind, string])[]) {
  const notities = [...new Set(gathered.notities)];
  return {
    ...(gathered.fouten.length ? { fouten: gathered.fouten } : {}),
    ...(notities.length ? { notities } : {}),
    licentie: LICENCE,
    bron: read.map(([kind, id]) => lvcUrl(kind, id)),
  };
}

function withAdmin(text: string | undefined) {
  return text ? { administratief: text } : {};
}

function read(kind: Kind, things: Iterable<string>): [Kind, string][] {
  return [...things].map((id) => [kind, id]);
}

const objectAnswer = Effect.fn("kadaster.history.object")(function* (target: ObjectTarget, datum: string | undefined, day: string) {
  const { id, soort } = target;
  const historie = yield* getObject(soort, id);
  const lijn = timeline(historie.versies, day);
  const { rows } = lijn;
  const gathered: Gathered = { fouten: [], notities: [...target.notities] };
  const pandIds = capped(gathered, newestFirst(historie.versies, (f) => f.panden), MAX_PANDEN, "panden");
  const addressIds = capped(gathered, newestFirst(historie.versies, (f) => [f.hoofdadres]), MAX_ADDRESSES, "addresses");
  const [panden, names] = yield* Effect.all([pandPart(gathered, pandIds, day), namePart(gathered, addressIds, day)], { concurrency: 2 });
  const [wijzigingen, footprint] = yield* Effect.all([changePart(gathered, id, rows, day), footprintPart(gathered, panden)], { concurrency: 2 });
  const opDatum = datum ? yield* objectOnDate(gathered, { datum, target, rows, panden, names }) : undefined;
  const days = datum ? [day, datum] : [day];
  gathered.notities.push(
    ...answer.registerNotes(rows),
    ...answer.areaNotes(soort, rows),
    ...answer.yearNotes(panden),
    ...answer.stateNotes(soort, { id, rows }, days),
    ...panden.flatMap((p) => answer.stateNotes("pand", p, days)),
  );
  const current = (rows.find((r) => r.nu) ?? rows.at(-1))?.facts.hoofdadres ?? "";
  const adressen = answer.addressRows(names.adressen);
  const straten = answer.streetRows(names.straten);
  return {
    object: { soort, identificatie: id, adres: target.naam ?? answer.addressName(names, current, day), ...(target.benadering ? { benadering: true as const } : {}) },
    ...(opDatum ? { opDatum } : {}),
    tijdlijn: answer.objectRows(rows),
    panden: answer.pandRows(panden),
    ...(wijzigingen.length ? { wijzigingen } : {}),
    ...footprint,
    ...(adressen.length > 1 ? { adressen } : {}),
    ...(straten.length > 1 ? { straten } : {}),
    ...withAdmin(answer.administratief(lijn.administratief)),
    ...closing(gathered, [[soort, id], ...read("pand", panden.map((p) => p.id)), ...read("nummeraanduiding", names.adressen.keys()), ...read("openbareruimte", names.straten.keys())]),
  };
});

const pandAnswer = Effect.fn("kadaster.history.pand")(function* (id: string, notities: readonly string[], datum: string | undefined, day: string) {
  const historie = yield* getPand(id);
  const lijn = timeline(historie.versies, day);
  const pand: Pand = { id, historie, rows: lijn.rows };
  const gathered: Gathered = { fouten: [], notities: [...notities] };
  const footprint = yield* footprintPart(gathered, [pand]);
  gathered.notities.push(...answer.registerNotes(pand.rows), ...answer.yearNotes([pand]), ...answer.stateNotes("pand", pand, datum ? [day, datum] : [day]));
  if (datum) gathered.notities.push(...answer.dateNotes(pand.rows, datum));
  const row = datum ? rowOn(pand.rows, datum) : undefined;
  return {
    object: { soort: "pand" as const, identificatie: id, adres: null },
    ...(datum ? { opDatum: { datum, object: row ? { identificatie: id, vanaf: row.vanaf, tot: row.tot, status: row.facts.status, bouwjaar: row.facts.bouwjaar } : null, panden: [], adres: null } } : {}),
    panden: answer.pandRows([pand]),
    ...footprint,
    ...withAdmin(answer.administratief(lijn.administratief)),
    ...closing(gathered, [["pand", id]]),
  };
});

const streetAnswer = Effect.fn("kadaster.history.street")(function* ({ id, naam, notities }: OtherTarget, datum: string | undefined, day: string) {
  const historie = yield* getStreet(id);
  const lijn = timeline(historie.versies, day);
  const { rows } = lijn;
  const gathered: Gathered = { fouten: [], notities: [...notities] };
  gathered.notities.push(...answer.registerNotes(rows), ...answer.stateNotes("openbareruimte", { id, rows }, datum ? [day, datum] : [day]));
  if (datum) gathered.notities.push(...answer.dateNotes(rows, datum));
  const row = datum ? rowOn(rows, datum) : undefined;
  const name = (rows.find((r) => r.nu) ?? rows.at(-1))?.facts.naam ?? null;
  return {
    object: { soort: "openbareruimte" as const, identificatie: id, adres: naam ?? name },
    ...(datum ? { opDatum: { datum, object: row ? { identificatie: id, vanaf: row.vanaf, tot: row.tot, status: row.facts.status, naam: row.facts.naam } : null, panden: [], adres: null } } : {}),
    straten: answer.streetRows(new Map([[id, rows]])),
    ...withAdmin(answer.administratief(lijn.administratief)),
    ...closing(gathered, [["openbareruimte", id]]),
  };
});

function answerFor(target: Target, datum: string | undefined, day: string) {
  if (target.soort === "pand") return pandAnswer(target.id, target.notities, datum, day);
  if (target.soort === "openbareruimte") return streetAnswer(target, datum, day);
  return objectAnswer(target, datum, day);
}

export const kadasterHistory = Effect.fn("kadaster.history")(function* (input: { adres: string; datum?: string }) {
  const target = yield* resolveInput(input.adres, input.datum);
  return yield* answerFor(target, input.datum, today());
});
