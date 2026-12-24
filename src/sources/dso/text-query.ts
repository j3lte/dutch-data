/** dso_text: the contents, one part or a search of the text of a document or an old plan. */
import { Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { inputError, UpstreamError, type ToolInputError } from "../../core/errors.ts";
import { keyNeeded, keyUsable, type KeyInfo } from "../../core/keys.ts";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { findPassages, queryWords } from "../../lib/passages.ts";
import { norm } from "../../lib/text.ts";
import { NO_ADVICE } from "./answer.ts";
import { documentById, planById, planText, structureOf, type DsoFn } from "./data.ts";
import type { DsoError } from "./client.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";
import { planRow } from "./old-plans.ts";
import { articleText, findArticle, type PlanText, type TextPart } from "./plan-text.ts";
import { contents, findPart, partText, searchParts, unitTexts, type Part, type Structure } from "./structure.ts";

export interface TextInput {
  document: string;
  onderdeel?: string;
  zoek?: string;
  vanaf: number;
}

const MAX_CHARS = 8_000;
const MAX_HITS = 20;
const AKN = /^\/akn\/nl\/act\/(?!.*\.\.)[\w./@-]+$/;
const IMRO = /^NL\.IMRO\.(?!.*\.\.)[\w.-]+$/;
const DRAFT = /^(\/akn\/nl\/bill|_akn)/;
const LID = /\s+lid\s+\S+$/i;
const SUB_NUMBER = /\.[^.\s]+$/;
const FROM_LIST = "Take a document or plan id from dso_documents.";
const CONTENTS_HINT = "Give an article or chapter ('artikel 4.9', 'hoofdstuk 2'), or leave onderdeel out to see the contents.";

const NOTES = {
  leden: "Which leden apply at a place is not told here: see dso_rules.",
  noHit: "No part of this document matched zoek. That does not mean it does not cover it: try another word.",
  pdf: "This plan is only a PDF: its text can not be read here. Read it at link.",
  incomplete: "Not every page of the text was read: a part that is missing here may still be in the plan.",
  noRules: "No part of this plan could be recognised as its rules: a missing article says nothing.",
  noText: "This part has no text in the API: read the official publication.",
} as const;

const above = (onderdeel: string) => `${onderdeel} is not in this document: shown is the part above it.`;

/** What an answer holds beside the document itself. */
interface Body {
  fields: Record<string, unknown>;
  notes: string[];
}

/** At most MAX_CHARS from `vanaf`. */
function cut(onderdeel: string, text: string, vanaf: number): Effect.Effect<Body, ToolInputError> {
  if (vanaf >= text.length) return Effect.fail(inputError(`vanaf ${vanaf} is past the end of ${onderdeel}.`, `This part is ${text.length} characters long.`));
  const end = vanaf + MAX_CHARS;
  const more = end < text.length;
  return Effect.succeed({
    fields: { onderdeel, tekst: text.slice(vanaf, end), ...(more ? { volgende_vanaf: end } : {}) },
    notes: more ? [`The text is cut at ${end} of ${text.length} characters: read on with vanaf=${end}.`] : [],
  });
}

function hitFields(hits: readonly object[]): Body {
  const left = hits.length - MAX_HITS;
  return {
    fields: hits.length ? { treffers: uniformRows(hits.slice(0, MAX_HITS)) } : {},
    notes: [...(hits.length ? [] : [NOTES.noHit]), ...(left > 0 ? [`${left} more parts matched and are not listed: use more words.`] : [])],
  };
}

function fragment(text: string, words: readonly string[]): string {
  return findPassages(text, words, 1).passages[0]?.fragment ?? text.slice(0, 200);
}

function wordsOf(zoek: string) {
  const words = queryWords(zoek);
  return words.length ? Effect.succeed(words) : Effect.fail(inputError("zoek holds no words.", "Give one or more words."));
}

function label({ soort, nummer }: Pick<Part, "soort" | "nummer">): string {
  return `${soort} ${nummer}`.trim();
}

function heading(part: Part): string {
  return `${label(part)} ${part.titel}`.trim();
}

function partBody(structure: Structure, part: Part, vanaf: number, notes: string[]): Effect.Effect<Body, ToolInputError> {
  const leden = structure.delen.some((d) => d.soort === "lid" && d.ouder === part.wId);
  const own = [...notes, ...(part.vervallen ? ["This part has lapsed (vervallen)."] : []), ...(part.gereserveerd ? ["This part is reserved (gereserveerd): it holds no rule."] : []), ...(leden ? [NOTES.leden] : [])];
  return Effect.map(cut(heading(part), partText(structure, part.wId), vanaf), (body) => ({ fields: body.fields, notes: [...own, ...body.notes] }));
}

/** The nearest part above a reference that was not found. */
function parentOf(structure: Structure, onderdeel: string): Part | undefined {
  let wanted = onderdeel;
  for (let shorter = wanted.replace(LID, ""); ; shorter = wanted.replace(SUB_NUMBER, "")) {
    if (shorter !== wanted) {
      wanted = shorter;
      const found = findPart(structure, wanted);
      if ("deel" in found) return found.deel;
    } else if (!SUB_NUMBER.test(wanted)) return undefined;
  }
}

function onePart(structure: Structure, onderdeel: string, vanaf: number): Effect.Effect<Body, ToolInputError> {
  const found = findPart(structure, onderdeel);
  if ("deel" in found) return partBody(structure, found.deel, vanaf, []);
  if ("meerdere" in found)
    return Effect.succeed({ fields: { meerdere: uniformRows(found.meerdere.map((p) => ({ onderdeel: label(p), titel: p.titel }))) }, notes: [`${onderdeel} is the number of several parts: name the kind ('artikel ...', 'afdeling ...').`] });
  const parent = found.reden === "niet gevonden" ? parentOf(structure, onderdeel) : undefined;
  if (parent) return partBody(structure, parent, vanaf, [above(onderdeel)]);
  return Effect.fail(inputError(`${onderdeel} was not found in this document.`, CONTENTS_HINT));
}

const searchDocument = Effect.fn("dso.searchDocument")(function* (structure: Structure, zoek: string) {
  const words = yield* wordsOf(zoek);
  const texts = unitTexts(structure);
  return hitFields(searchParts(structure, zoek).delen.map((p) => ({ onderdeel: label(p), titel: p.titel, fragment: fragment(texts.get(p.wId) ?? p.tekst, words) })));
});

function documentContents(structure: Structure): Body {
  const { delen, buitenHoofdstukken } = contents(structure);
  const inhoud = delen.map((d) => ({ onderdeel: label(d), titel: d.titel, artikelen: d.artikelen, ...(d.gereserveerd ? { gereserveerd: true } : {}), ...(d.vervallen ? { vervallen: true } : {}) }));
  return { fields: { inhoud: uniformRows(inhoud), ...(buitenHoofdstukken ? { artikelen_buiten_hoofdstukken: buitenHoofdstukken } : {}) }, notes: [] };
}

const needKey = Effect.fn("dso.needKey")(function* (key: KeyInfo, what: string) {
  const config = yield* AppConfig;
  if (!keyUsable(config, key.name)) return yield* Effect.fail(keyNeeded(config, [key], what));
});

/** An id the API does not have is a wrong input, not an outage. */
function known<A, R>(id: string, effect: Effect.Effect<A, DsoError, R>) {
  return effect.pipe(Effect.catch((e) => Effect.fail(e instanceof UpstreamError && e.status === 404 ? inputError(`No document or plan ${id} exists.`, FROM_LIST) : e)));
}

const ofDocument = Effect.fn("dso.documentText")(function* ({ document, onderdeel, zoek, vanaf }: TextInput): DsoFn<{ head: object; body: Body }> {
  yield* needKey(PRESENTEREN_KEY, "Reading this document");
  const doc = yield* known(document, documentById(document));
  const structure = yield* structureOf(doc);
  const head = { document: { id: doc.id, soort: doc.soort, titel: doc.titel, ...(doc.versie === undefined ? {} : { versie: doc.versie }), ...(doc.sinds ? { sinds: doc.sinds } : {}) }, ...(doc.link ? { link: doc.link } : {}) };
  if (onderdeel) return { head, body: yield* onePart(structure, onderdeel, vanaf) };
  return { head, body: zoek ? yield* searchDocument(structure, zoek) : documentContents(structure) };
});

function planLabel(d: TextPart): string {
  return d.nummer ? `artikel ${d.nummer}` : d.kop;
}

/** A chapter or bijlage, which has no number: by the start of its heading. */
function byHeading({ delen }: PlanText, onderdeel: string): TextPart[] {
  const wanted = norm(onderdeel);
  return delen.filter((d) => `${norm(d.kop)} `.startsWith(`${wanted} `));
}

function planParts(text: PlanText, onderdeel: string): { hits: TextPart[]; notes: string[] } {
  const { gevonden, bovenliggend } = findArticle(text, onderdeel);
  if (gevonden.length) return { hits: gevonden, notes: [] };
  const headed = byHeading(text, onderdeel);
  if (headed.length) return { hits: headed, notes: [] };
  return { hits: bovenliggend ?? [], notes: bovenliggend ? [above(onderdeel)] : [] };
}

function planPart(text: PlanText, onderdeel: string, vanaf: number): Effect.Effect<Body, ToolInputError> {
  const { hits, notes } = planParts(text, onderdeel);
  const [first, second] = hits;
  if (!first) return Effect.fail(inputError(`${onderdeel} was not found in this plan.`, CONTENTS_HINT));
  if (second) return Effect.succeed({ fields: { meerdere: uniformRows(hits.map((d) => ({ onderdeel: planLabel(d), kop: d.kop }))) }, notes: [`The plan has ${onderdeel} more than once: use zoek to pick one.`] });
  const body = articleText(text, first.id);
  if (body === undefined) return Effect.succeed({ fields: { onderdeel: first.kop }, notes: [...notes, NOTES.noText] });
  return Effect.map(cut(first.kop, body, vanaf), (got) => ({ fields: got.fields, notes: [...notes, ...got.notes] }));
}

const searchPlan = Effect.fn("dso.searchPlan")(function* ({ delen }: PlanText, zoek: string) {
  const words = yield* wordsOf(zoek);
  const hits = delen.filter((d) => words.every((w) => norm(`${d.kop} ${d.tekst}`).includes(w)));
  return hitFields(hits.map((d) => ({ onderdeel: planLabel(d), kop: d.kop, fragment: fragment(d.tekst || d.kop, words) })));
});

function planContents({ delen }: PlanText): Body {
  const rows = delen.filter((d) => d.pad.length <= 1 || /^\d+$/.test(d.nummer)).map((d) => ({ onderdeel: planLabel(d), titel: d.nummer ? d.titel : "", ...(d.link ? { link: d.link } : {}) }));
  return { fields: rows.length ? { inhoud: uniformRows(rows) } : {}, notes: [] };
}

function textNotes(text: PlanText): string[] {
  return [...(text.compleet ? [] : [NOTES.incomplete]), ...(text.geenRegels ? [NOTES.noRules] : [])];
}

function skipped({ overgeslagen }: PlanText): { overgeslagen?: string } {
  const counts = Object.entries(overgeslagen).map(([title, n]) => `${title} ${n}`);
  return counts.length ? { overgeslagen: counts.join(", ") } : {};
}

const ofPlan = Effect.fn("dso.planText")(function* ({ document, onderdeel, zoek, vanaf }: TextInput): DsoFn<{ head: object; body: Body }> {
  yield* needKey(PLANNEN_KEY, "Reading this plan");
  const plan = yield* known(document, planById(document));
  const { alleen_pdf, ...row } = { alleen_pdf: undefined, ...planRow(plan) };
  const head = { document: row, ...(plan.link ? { link: plan.link } : {}) };
  if (alleen_pdf) return { head, body: { fields: {}, notes: [NOTES.pdf] } };
  const text = yield* planText(document);
  const got = onderdeel ? yield* planPart(text, onderdeel, vanaf) : zoek ? yield* searchPlan(text, zoek) : planContents(text);
  return { head, body: { fields: { ...got.fields, ...skipped(text) }, notes: [...textNotes(text), ...got.notes] } };
});

function check({ document, onderdeel, zoek }: TextInput): Effect.Effect<void, ToolInputError> {
  if (DRAFT.test(document))
    return Effect.fail(inputError("This is a draft (ontwerp): the text of drafts is not read here.", "Read it in the official publication (the publicatie link of dso_documents soort=ontwerp)."));
  if (!AKN.test(document) && !IMRO.test(document)) return Effect.fail(inputError(`${document} is no document or plan id.`, FROM_LIST));
  if (onderdeel && zoek) return Effect.fail(inputError("Give onderdeel or zoek, not both.", CONTENTS_HINT));
  return Effect.void;
}

export const dsoText = Effect.fn("dso.text")(function* (input: TextInput): DsoFn<object> {
  yield* check(input);
  const { head, body } = yield* input.document.startsWith("/") ? ofDocument(input) : ofPlan(input);
  const datum = dayAt(yield* Clock.currentTimeMillis);
  return { ...head, datum, ...body.fields, let_op: [...body.notes, NO_ADVICE] };
});
