/**
 * tenderned_tender: one publication in full. Four requests in parallel: the detail (must succeed; 404 = unknown id),
 * documents, related notices and the notice HTML (amounts and winners of eForms notices, optionally the text). A part
 * that fails is null with a line in `fout`; the rest stays valid. A newer related notice (a rectification, a
 * termination) is one more request: it is the current state of the procedure.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { absolute, DAY_S, PERSON_S, tnGet, type TnError } from "./client.ts";
import { noticeFacts, noticeText, type Notice } from "./notice.ts";
import { currentState, detail, documentRow, newerRelated, relatedRow } from "./shape.ts";

type Obj = Record<string, unknown>;

export interface TenderInput {
  publicatieId: string;
  tekst: boolean;
  chars: number;
  offset: number;
}

/** Documents listed per publication (a tender can have hundreds); the total and the zip link say the rest. */
export const MAX_DOCUMENTS = 50;
const ID = /^\d{1,12}$/;
const URL_ID = /\/aankondigingen\/overzicht\/(\d{1,12})(?:[/?#]|$)/;
const OLD_NOTE = "oudere aankondiging: bedragen en winnaars staan alleen in de tekst (tekst=true)";
const OLD_NOTE_TEXT = "oudere aankondiging: bedragen en winnaars staan in de tekst hieronder";
const PRIVACY_NOTE = "persoonlijke contactgegevens verwijderd";

/** The publication id from an id or a tenderned.nl publication URL. */
export function publicationId(input: string): string {
  const s = input.trim();
  const id = ID.test(s) ? s : URL_ID.exec(s)?.[1];
  if (!id) throw inputError(`"${input}" is not a TenderNed publication id`, "Use the publicatieId from tenderned_search, or the page URL https://www.tenderned.nl/aankondigingen/overzicht/<id>.");
  return id;
}

function unknownId(id: string): () => ToolInputError {
  return () => inputError(`No TenderNed publication ${id}`, "Use a publicatieId from tenderned_search.");
}

type Part<A> = { ok: true; value: A } | { ok: false; fout: string };

/** A request whose failure is a `fout` line, not the tool's failure. */
function part<A>(name: string, eff: Effect.Effect<A, TnError, Upstream | Cache>): Effect.Effect<Part<A>, never, Upstream | Cache> {
  return eff.pipe(
    Effect.map((value): Part<A> => ({ ok: true, value })),
    Effect.catch((e) => Effect.succeed<Part<A>>({ ok: false, fout: `${name}: ${e._tag === "SourceUnavailable" ? "TenderNed is temporarily unavailable" : e.message}` })),
  );
}

interface Docs {
  documenten?: Obj[];
  links?: { downloadZip?: { href?: string } };
}

function documents(p: Part<Docs>): Obj {
  if (!p.ok) return { documenten: null, documentenTotaal: null, documentenZip: null };
  const all = p.value.documenten;
  // whether TenderNed leaves the list out of a notice without documents was never seen: null says "not known"
  return { documenten: all?.slice(0, MAX_DOCUMENTS).map(documentRow) ?? null, documentenTotaal: all?.length ?? null, documentenZip: absolute(p.value.links?.downloadZip?.href) };
}

function textPart(full: string, i: TenderInput): Obj {
  const end = i.offset + i.chars;
  const more = full.length > end ? { notes: [`more text: offset ${end} of ${full.length} characters`] } : {};
  return { tekst: full.slice(i.offset, end), tekstTotaal: full.length, ...more };
}

/** What is kept of a notice: the facts and the redacted text, never the HTML with its contact persons. */
interface StoredNotice extends Notice {
  tekst: string;
}

function storedNotice(body: unknown): StoredNotice {
  const html = (body as { html?: string }).html ?? "";
  return { ...noticeFacts(html), tekst: noticeText(html) };
}

function noticePart(p: Part<StoredNotice>, i: TenderInput): { fields: Obj; notes: string[] } {
  if (!p.ok) return { fields: { bedragen: null, winnaars: null, ...(i.tekst ? { tekst: null } : {}) }, notes: [] };
  const facts = p.value;
  const text = i.tekst ? textPart(facts.tekst, i) : {};
  const notes = [...(i.tekst ? [PRIVACY_NOTE] : []), ...(facts.eforms ? [] : [i.tekst ? OLD_NOTE_TEXT : OLD_NOTE])];
  const { notes: more, ...rest } = text as { notes?: string[] } & Obj;
  return { fields: { bedragen: facts.bedragen, winnaars: facts.winnaars, ...rest }, notes: [...notes, ...(more ?? [])] };
}

interface Current {
  fields: Obj;
  notes: string[];
  fout: string[];
}

const ENDED = "The procedure was terminated early: not open for bids.";
const AWARDED = "The procedure was awarded: not open for bids.";

function isTermination(d: Obj): boolean {
  return d.isVroegtijdigBeeindigd === true || (d.aankondigingCode as Obj | undefined)?.code === "VBE";
}

/** Both set up a dynamic purchasing system, which takes new candidates and mini-competitions until its closing date. */
const PURCHASING_SYSTEM: ReadonlySet<unknown> = new Set(["IDA", "IDY"]);

function isPurchasingSystem(d: Obj): boolean {
  return PURCHASING_SYSTEM.has((d.opdrachtAardCode as Obj | undefined)?.code);
}

interface State {
  /** A purchasing system (on either notice): only its closing date ends it. */
  system: boolean;
  now: number;
}

function passed(date: unknown, state: State): boolean {
  return typeof date === "string" && Date.parse(date) < state.now;
}

/** isGegund is already true on the notice that opens a purchasing system, and one award can be for one lot. */
function awarded(date: unknown, before: unknown, latest: Obj, state: State): string {
  if (passed(date, state) || (!state.system && latest.afgerondeAanbesteding === true)) return ` ${AWARDED}`;
  const ahead = date === before ? `the closing date is still ${date}` : `the closing date is ${date}`;
  const closes = date ? ahead : "no closing date is given";
  return ` An award was published; ${closes}, and an award can be for one lot or mini-competition.`;
}

/** What a newer notice changes for somebody who wants to bid. */
function change(now: Obj, latest: Obj, before: unknown, state: State): string {
  if (latest.isGegund === true || now.typeCode === "AGO") return awarded(now.sluitingsDatum ?? before, before, latest, state);
  const date = now.sluitingsDatum;
  if (!date || date === before) return "";
  return before ? ` Its closing date ${date} replaces ${before}.` : ` Its closing date: ${date}.`;
}

/**
 * The newest notice after this one, read so that a moved closing date, an award or a termination is not missed. A
 * termination ends the whole procedure, a purchasing system too, whatever closing date it repeats. One read itself
 * stays one: a later rectification need not repeat it, and may not be readable.
 */
const current = Effect.fn("tenderned.current")(function* (main: Obj, related: readonly Obj[], closes: unknown): Effect.fn.Return<Current, never, Upstream | Cache> {
  const own = isTermination(main) ? [ENDED] : [];
  const id = newerRelated(main, related);
  if (id === undefined) return { fields: {}, notes: own, fout: [] };
  const read = yield* part(`nieuwste (${id})`, tnGet<Obj>(`/publicaties/${id}`, [], { ttlSeconds: PERSON_S, staleSeconds: PERSON_S }));
  if (!read.ok) return { fields: {}, notes: [...own, `${id} is a newer notice of this procedure, not read: check it with tenderned_tender.`], fout: [read.fout] };
  const now = currentState(read.value);
  const what = `${id} (${now.type}, ${now.publicatieDatum}) is a newer notice of this procedure: see actueel.`;
  const state = { system: isPurchasingSystem(main) || isPurchasingSystem(read.value), now: yield* Clock.currentTimeMillis };
  const says = own.length || isTermination(read.value) ? ` ${ENDED}` : change(now, read.value, closes, state);
  return { fields: { actueel: now }, notes: [`${what}${says}`], fout: [] };
});

export const tnTender = Effect.fn("tenderned.tender")(function* (input: TenderInput): Effect.fn.Return<unknown, TnError, Upstream | Cache> {
  const id = yield* fromPure(() => publicationId(input.publicatieId));
  const base = `/publicaties/${id}`;
  const [main, docs, related, read] = yield* Effect.all(
    [
      tnGet<Obj>(base, [], { ttlSeconds: PERSON_S, staleSeconds: PERSON_S, notFound: unknownId(id) }),
      part("documenten", tnGet<Docs>(`${base}/documenten`, [], { ttlSeconds: DAY_S })),
      // an hour: a rectification of today must show
      part("gerelateerd", tnGet<Obj[]>(`${base}/gerelateerd`, [], { ttlSeconds: PERSON_S })),
      part("tekst", tnGet<StoredNotice>(`${base}/html`, [], { ttlSeconds: PERSON_S, staleSeconds: PERSON_S, stored: { prefix: "notice:v1", shape: storedNotice } })),
    ],
    { concurrency: 4 },
  );
  const notice = noticePart(read, input);
  const shaped = detail(main);
  const latest = yield* current(main, related.ok ? related.value : [], shaped.sluitingsDatum);
  const fout = [...[docs, related, read].flatMap((p) => (p.ok ? [] : [p.fout])), ...latest.fout];
  const notes = [...latest.notes, ...notice.notes];
  return {
    ...shaped,
    ...latest.fields,
    gerelateerd: related.ok ? related.value.map(relatedRow) : null,
    ...documents(docs),
    ...notice.fields,
    ...(notes.length ? { notes } : {}),
    ...(fout.length ? { fout } : {}),
  };
});
