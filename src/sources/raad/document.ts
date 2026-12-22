/**
 * raad_document: one meeting, document, motion or recording, read from /api/entities. The reduced entity is cached
 * (client.ts); max, offset, zoek and perLid only choose what is shown of it.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { boundJson, textWindow, type Cut } from "../../lib/output.ts";
import { findPassages, queryWords } from "../../lib/passages.ts";
import { fetchEntity, type RaadError } from "./client.ts";
import { shapeEntity, type AgendaItem, type Meta, type Segment, type Shaped } from "./entity.ts";
import { allWordMoments, anyWordMoments, clock, segmentWindow, type Moment } from "./find.ts";
import { BRON } from "./notes.ts";

type Obj = Record<string, unknown>;

export interface DocumentInput {
  id: string;
  max: number;
  offset?: number;
  zoek?: string;
  perLid?: boolean;
}

interface Part {
  fields: Obj;
  notes: string[];
}

export const MAX_TREFFERS = 10;
export const MAX_FRAGMENTEN = 20;
export const MAX_AGENDA = 60;
export const MAX_DOCS_PER_ITEM = 10;
/** A guard on the whole answer; the text window alone is at most 50 000 characters. */
const OUTPUT_BYTES = 120_000;

const NOTE_ASR = "Transcripts are speech recognition, no speaker names: not a quote of a named member.";
/**
 * OpenBesluitvorming extracts the first 40 pages of a document (every hit with more source pages has pageCount 40;
 * checked 2026-12-21). The entity does not say how many pages the source has, so a long text gets a "may".
 */
const LONG_TEXT = 50_000;
const NOTE_CUT_TEXT = "Only about the first 40 pages of a document are extracted: a longer document continues in the pdf, and zoek does not see that part.";
const NOTE_NO_VOTES = "No per-member votes are published for this motion (withdrawn, decided without a roll call, or not registered).";
const NOTE_NO_WORDS = "zoek holds no letters or digits: nothing was searched.";
const NOTE_ZOEK_OFFSET = "zoek is not used together with offset: this is the text from offset on.";
const NOTE_ONLY_TRANSCRIPT = "agenda and moties are left out when zoek searches the transcripts: call without zoek for them.";
const NOTE_ANY_WORD = "No moment holds all words: these hold any of them.";
const NOTE_NO_MOMENT = "No moment in the transcripts holds any of these words (case and accents are ignored).";
const NOTE_VOTES = "voor/tegen only: abstention and absence are not distinguished.";

function head(m: Meta): Obj {
  return { id: m.id, soort: m.soort, titel: m.titel, organisatie: m.organisatie, orgType: m.orgType, datum: m.datum };
}

function longNotes(text: string): string[] {
  return text.length >= LONG_TEXT ? [NOTE_CUT_TEXT] : [];
}

/** The text from `offset` (default the start), with what is odd about the request. */
function windowPart(text: string, i: DocumentInput): Part {
  const offset = i.offset ?? 0;
  const notes = longNotes(text);
  if (i.zoek) notes.unshift(i.offset === undefined ? NOTE_NO_WORDS : NOTE_ZOEK_OFFSET);
  if (offset >= text.length) notes.unshift(`offset ${offset} is past the end of the text (${text.length} characters).`);
  return { fields: textWindow(text, i.max, i.offset), notes };
}

/** The text of a document or attachment: a window, or with zoek (and no offset) the passages that hold the words. */
function textPart(text: string, i: DocumentInput, none: string): Part {
  if (text === "") return { fields: {}, notes: [none] };
  const words = i.zoek && i.offset === undefined ? queryWords(i.zoek) : [];
  if (words.length === 0) return windowPart(text, i);
  const found = findPassages(text, words, MAX_TREFFERS);
  const notes = longNotes(text);
  if (found.more) notes.push(`More than ${MAX_TREFFERS} passages match: showing the first ${MAX_TREFFERS}. Narrow zoek, or read on with offset.`);
  if (found.scattered) notes.push("All words occur, but never close together in one passage: search with fewer words.");
  if (found.passages.length === 0 && !found.scattered) notes.push("No passage in the extracted text (at most about the first 40 pages) contains all words; case and accents are ignored.");
  return { fields: { tekens: text.length, treffers: found.passages }, notes };
}

function documentPart(s: Extract<Shaped, { kind: "document" }>, i: DocumentInput): Part {
  const text = textPart(s.text, i, "This document has no extracted text (perhaps a scan): the pdf link has the original.");
  return { fields: { ...head(s.meta), vergadering: s.meta.vergadering, pdf: s.pdf, bronUrl: s.meta.bronUrl, ...text.fields }, notes: text.notes };
}

function motionNotes(s: Extract<Shaped, { kind: "motion" }>, i: DocumentInput): string[] {
  if (s.stemmen.length === 0) return [NOTE_NO_VOTES];
  return i.perLid ? [NOTE_VOTES] : [NOTE_VOTES, "perLid: true lists every member's vote."];
}

function motionPart(s: Extract<Shaped, { kind: "motion" }>, i: DocumentInput): Part {
  const { stemverklaring, ...rest } = s.motie;
  const text = textPart(s.text, i, s.documentId ? "The attachment has no extracted text (perhaps a scan): the pdf link has the original." : "This motion has no attachment: the outcome and votes above are all that is published here.");
  return {
    fields: {
      ...head(s.meta),
      vergadering: s.meta.vergadering,
      motie: { ...rest, ...(stemverklaring ? { stemverklaring } : {}) },
      ...(i.perLid ? { stemmen: s.stemmen } : {}),
      documentId: s.documentId,
      pdf: s.pdf,
      bronUrl: s.meta.bronUrl,
      ...text.fields,
    },
    notes: [...motionNotes(s, i), ...text.notes],
  };
}

function agendaOut(agenda: readonly AgendaItem[], notes: string[]): Obj[] {
  if (agenda.length > MAX_AGENDA) notes.push(`Agenda cut to the first ${MAX_AGENDA} of ${agenda.length} items.`);
  const long = agenda.slice(0, MAX_AGENDA).filter((a) => a.documenten.length > MAX_DOCS_PER_ITEM).length;
  if (long > 0) notes.push(`${long} agenda item(s) hold more than ${MAX_DOCS_PER_ITEM} documents: the first ${MAX_DOCS_PER_ITEM} are listed.`);
  return agenda.slice(0, MAX_AGENDA).map((a) => ({ nr: a.nr, titel: a.titel, documenten: a.documenten.slice(0, MAX_DOCS_PER_ITEM) }));
}

/** The moments with all words; without one, those with any word. */
function momentsFor(segments: readonly Segment[], words: readonly string[], notes: string[]): (Moment<Segment> & { word: string })[] {
  const all = allWordMoments(segments, words).map((m) => ({ ...m, word: words[0] as string }));
  if (all.length > 0) return all;
  const any = anyWordMoments(segments, words);
  notes.push(any.length > 0 ? NOTE_ANY_WORD : NOTE_NO_MOMENT);
  return any;
}

/** Moments in the transcripts that hold the words, each as a window around a match. */
function fragmenten(s: Extract<Shaped, { kind: "meeting" }>, zoek: string, notes: string[]): Obj {
  const words = queryWords(zoek);
  if (s.opnames.length === 0) {
    notes.push("This meeting has no recordings: there is no transcript to search.");
    return {};
  }
  if (s.segments.length === 0 || words.length === 0) {
    notes.push(s.segments.length === 0 ? "The recordings of this meeting have no transcript." : NOTE_NO_WORDS);
    return {};
  }
  const hits = momentsFor(s.segments, words, notes);
  if (hits.length > MAX_FRAGMENTEN) notes.push(`${hits.length} moments match: showing the first ${MAX_FRAGMENTEN}. Narrow zoek.`);
  notes.push(NOTE_ASR);
  return { fragmenten: hits.slice(0, MAX_FRAGMENTEN).map(({ first: g, text, word }) => ({ opname: g.opname, start: clock(g.s), seconden: Math.floor(g.s), tekst: segmentWindow(text, word) })) };
}

function meetingPart(s: Extract<Shaped, { kind: "meeting" }>, i: DocumentInput): Part {
  const notes: string[] = [];
  const found = i.zoek ? fragmenten(s, i.zoek, notes) : {};
  // a transcript search answers with the moments only: the agenda of a long meeting would crowd them out
  const searched = "fragmenten" in found;
  if (searched) notes.push(NOTE_ONLY_TRANSCRIPT);
  const rest = searched ? {} : { agenda: agendaOut(s.agenda, notes), moties: s.moties };
  if (!i.zoek && s.segments.length > 0) notes.push("raad_document with zoek finds the moment a word was said in the transcripts.");
  return {
    fields: { ...head(s.meta), bronUrl: s.meta.bronUrl, ...rest, opnames: s.opnames, ...found },
    notes,
  };
}

type Presenter = (s: never, i: DocumentInput) => Part;

/** One presenter per kind of entity. */
const PRESENTERS: ReadonlyMap<string, Presenter> = new Map<string, Presenter>([
  ["document", documentPart as Presenter],
  ["motion", motionPart as Presenter],
  ["meeting", meetingPart as Presenter],
]);

function present(s: Shaped, i: DocumentInput, extra: readonly string[]): Obj {
  const presenter = PRESENTERS.get(s.kind);
  if (!presenter) throw inputError(`${s.meta.id} is a ${s.meta.soort}, which raad_document does not read`, "Use a meeting, document or motion id from raad_search.");
  const part = presenter(s as never, i);
  const notes = [...extra, ...part.notes];
  const cuts: Cut[] = [];
  const out = boundJson({ ...part.fields, bron: BRON }, OUTPUT_BYTES, cuts) as Obj;
  if (cuts.length > 0) notes.push(`The answer was too large and was cut at ${cuts.map((c) => `${c.pad} (${c.getoond} of ${c.totaal})`).join(", ")}: use a smaller max, or read the items by their own id.`);
  return notes.length > 0 ? { ...out, notes } : out;
}

type DocFn<A> = Effect.fn.Return<A, RaadError, Upstream | Cache>;

/** A recording is read as its meeting: one more request. */
const followRecording = Effect.fn("raad.followRecording")(function* (rec: Shaped): DocFn<{ shaped: Shaped; note: string }> {
  const meetingId = rec.meta.vergadering;
  if (!meetingId) return yield* Effect.fail(inputError(`recording ${rec.meta.id} names no meeting`, "Find the meeting with raad_search (soort vergadering) and read that."));
  const meeting = yield* fetchEntity(meetingId, shapeEntity);
  return { shaped: meeting, note: `${rec.meta.id} is a recording; this is its meeting ${meetingId}.` };
});

export const documentRun = Effect.fn("raad.document")(function* (i: DocumentInput): DocFn<Obj> {
  const first = yield* fetchEntity(i.id, shapeEntity);
  const { shaped, note } = first.kind === "recording" ? yield* followRecording(first) : { shaped: first, note: undefined };
  return yield* fromPure(() => present(shaped, i, note ? [note] : []));
});
