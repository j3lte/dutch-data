/** dso_text: the contents, one part or a search of the text of a document or an old plan. */
import { Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { Downloads, safeFilename, wholeDocument, type Downloadable } from "../../core/downloads.ts";
import { inputError, UpstreamError, type ToolInputError } from "../../core/errors.ts";
import { keyNeeded, keyUsable, type KeyInfo } from "../../core/keys.ts";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { findPassages, queryWords } from "../../lib/passages.ts";
import { norm } from "../../lib/text.ts";
import { ITEM, MAX_SHORTER } from "./addresses.ts";
import { NO_ADVICE, sentences } from "./answer.ts";
import { docFields, documentById, planById, planText, structureOf, twoYearsOn, uriOf, validUntil, type Doc, type DsoFn, type ReadDoc } from "./data.ts";
import { SOURCE, structureDownload, type DsoError } from "./client.ts";
import { AKN, IMRO } from "./ids.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";
import { planRow } from "./old-plans.ts";
import type { Plan } from "./plans.ts";
import { articleText, findPlanPart, headingOf, planAddresses, type PlanText } from "./plan-text.ts";
import { contents, findPart, partNames, partText, searchParts, unitTexts, type Found, type Part, type Structure } from "./structure.ts";

export interface TextInput {
  document: string;
  onderdeel?: string;
  zoek?: string;
  vanaf: number;
}

const MAX_CHARS = 8_000;
const MAX_HITS = 20;
const LICENCE = "Bron: DSO-LV (Kadaster), CC-BY 4.0";
const OFFER_HINTS = { parts: "Read one part with onderdeel or search with zoek.", cli: "The CLI and stdio server give no download link." };
const DRAFT = /^(\/akn\/nl\/bill|_akn)/;
const LID = /[\s,]+lid\s+\S+$/i;
const SUB_NUMBER = /\.[^.\s]+$/;
/** How a reference is made shorter, one step at a time, to find the part above it. */
const SHORTEN = [ITEM, LID, SUB_NUMBER];
const MAX_SKIPPED = 10;
const FROM_LIST = "Take a document or plan id from dso_documents.";
const CONTENTS_HINT = "Give an article or chapter ('artikel 4.9', 'hoofdstuk 2'), or leave onderdeel out to see the contents.";

const NOTES = {
  leden: "Which leden apply at a place is not told here: see dso_rules.",
  noHit: "No part that is searched here matched zoek; a toelichting is not searched. That does not mean the document does not cover it: try another word.",
  noHitPlan: "No part of the rules of this plan matched zoek. That does not mean it does not cover it: try another word.",
  noHitUnread: "No part of the rules on the pages that were read matched zoek: try another word.",
  noHitNoRules: "The rules of this plan were not searched: none were recognised.",
  noHitBijlagen: "No bijlage that was read matched zoek; the rules of this plan were not searched: none were recognised.",
  pdf: "This plan is only a PDF: its text can not be read here.",
  readPdf: "This plan is only a PDF: its text can not be read here. Read it at link.",
  noDocumentLink: "This document gives no usable link.",
  noPlanLink: "This plan gives no usable link.",
  development: "This plan is not in force: it is a plan in development, and what it says does not apply yet.",
  pons: "A pons can have replaced this plan at a place: dso_zoning says whether it still counts there.",
  incomplete: "Not every page of the text was read: a part that is missing here may still be in the plan.",
  noRules: "No part of the text that was read was recognised as the rules of this plan: a missing article says nothing.",
  noText: "This part has no text in the API: read the official publication.",
  noTextUnread: "No text of this part was on the pages that were read: read the official publication.",
} as const;

const above = (onderdeel: string) => `No part that was read is called ${onderdeel}: shown is the part above it.`;

/** What an answer holds beside the document itself. */
interface Body {
  fields: Record<string, unknown>;
  notes: string[];
}

/** At most MAX_CHARS from `vanaf`. `whole`: false when pages of the text are missing, so the part can be longer. */
function cut(onderdeel: string, text: string, vanaf: number, whole = true): Effect.Effect<Body, ToolInputError> {
  if (vanaf >= text.length)
    return Effect.fail(inputError(`vanaf ${vanaf} is past the end of ${onderdeel}.`, `This part is ${text.length} characters long${whole ? "" : ", as far as it was read"}.`));
  const end = vanaf + MAX_CHARS;
  const more = end < text.length;
  return Effect.succeed({
    fields: { onderdeel, tekst: text.slice(vanaf, end), ...(more ? { volgende_vanaf: end } : {}) },
    notes: more ? [`The text is cut at ${end} of ${text.length} characters${whole ? "" : " that were read"}: read on with vanaf=${end}.`] : [],
  });
}

function hitFields(hits: readonly object[], none: string = NOTES.noHit): Body {
  const left = hits.length - MAX_HITS;
  return {
    fields: hits.length ? { treffers: uniformRows(hits.slice(0, MAX_HITS)) } : {},
    notes: [...(hits.length ? [] : [none]), ...(left > 0 ? [`${left} more parts matched and are not listed: use more words.`] : [])],
  };
}

function fragment(text: string, words: readonly string[]): string {
  return findPassages(text, words, 1).passages[0]?.fragment ?? text.slice(0, 200);
}

function wordsOf(zoek: string) {
  const words = queryWords(zoek);
  return words.length ? Effect.succeed(words) : Effect.fail(inputError("zoek holds no words.", "Give one or more words."));
}

/** What the rows of one document call its parts. */
function namesOf(structure: Structure): (wId: string) => string {
  const byId = new Map([...partNames(structure)].map(([part, address]) => [part.wId, address]));
  return (wId) => byId.get(wId) ?? "";
}

function heading(structure: Structure, part: Part): string {
  const name = namesOf(structure)(part.wId);
  return part.nummer ? `${name} ${part.titel}`.trim() : name;
}

function partBody(structure: Structure, part: Part, vanaf: number, notes: string[]): Effect.Effect<Body, ToolInputError> {
  const leden = structure.delen.some((d) => d.soort === "lid" && d.ouder === part.wId);
  const own = [...notes, ...(part.vervallen ? ["This part has lapsed (vervallen)."] : []), ...(part.gereserveerd ? ["This part is reserved (gereserveerd): it holds no rule."] : []), ...(leden ? [NOTES.leden] : [])];
  return Effect.map(cut(heading(structure, part), partText(structure, part.wId), vanaf), (body) => ({ fields: body.fields, notes: [...own, ...body.notes] }));
}

function shorter(reference: string): string | undefined {
  const step = SHORTEN.find((pattern) => pattern.test(reference));
  return step && reference.replace(step, "");
}

/** The nearest part above a reference that was not found, or the choice when several parts are that near. */
function parentOf(structure: Structure, onderdeel: string): Exclude<Found, { reden: string }> | undefined {
  let wanted = shorter(onderdeel);
  for (let round = 0; wanted !== undefined && round < MAX_SHORTER; round++, wanted = shorter(wanted)) {
    const found = findPart(structure, wanted);
    if (!("reden" in found)) return found;
  }
  return undefined;
}

const BARE_NUMBER = /^\d[\w.:-]*$/;

/** A number alone means the article: say which other part has that number too. */
function sharedNumber(structure: Structure, part: Part, onderdeel: string): string[] {
  if (part.soort !== "artikel" || !BARE_NUMBER.test(onderdeel.trim())) return [];
  const name = namesOf(structure);
  const others = structure.delen.filter((d) => d.soort !== "lid" && d.soort !== "artikel" && d.nummer === part.nummer);
  return others.length ? [`${onderdeel} is read as the article. There is also ${others.map((d) => name(d.wId)).join(", ")}.`] : [];
}

const SEVERAL = (onderdeel: string) => `Several parts match ${onderdeel}: give one of the onderdeel values.`;
const SEVERAL_ABOVE = (onderdeel: string) => `No part that was read is called ${onderdeel}: these are the parts above it. Give one of the onderdeel values.`;

/** The rows to choose from when several parts match. */
function choice(structure: Structure, parts: readonly Part[], note: string): Effect.Effect<Body> {
  const name = namesOf(structure);
  return Effect.succeed({ fields: { meerdere: uniformRows(parts.map((p) => ({ onderdeel: name(p.wId), titel: p.titel }))) }, notes: [note] });
}

function onePart(structure: Structure, onderdeel: string, vanaf: number): Effect.Effect<Body, ToolInputError> {
  const found = findPart(structure, onderdeel);
  if ("deel" in found) return partBody(structure, found.deel, vanaf, sharedNumber(structure, found.deel, onderdeel));
  if ("meerdere" in found) return choice(structure, found.meerdere, SEVERAL(onderdeel));
  const parent = found.reden === "niet gevonden" || ITEM.test(onderdeel) ? parentOf(structure, onderdeel) : undefined;
  if (parent) return "deel" in parent ? partBody(structure, parent.deel, vanaf, [above(onderdeel)]) : choice(structure, parent.meerdere, SEVERAL_ABOVE(onderdeel));
  return Effect.fail(inputError(`No part that is read here is called ${onderdeel}. A toelichting is not read here.`, CONTENTS_HINT));
}

const searchDocument = Effect.fn("dso.searchDocument")(function* (structure: Structure, zoek: string) {
  const words = yield* wordsOf(zoek);
  const texts = unitTexts(structure);
  const name = namesOf(structure);
  return hitFields(searchParts(structure, zoek).delen.map((p) => ({ onderdeel: name(p.wId), titel: p.titel, fragment: fragment(texts.get(p.wId) ?? p.tekst, words) })));
});

function documentContents(structure: Structure): Body {
  const { delen, buitenHoofdstukken } = contents(structure);
  const name = namesOf(structure);
  const inhoud = delen.map((d) => ({ onderdeel: name(d.wId), titel: d.titel, artikelen: d.artikelen, ...(d.gereserveerd ? { gereserveerd: true } : {}), ...(d.vervallen ? { vervallen: true } : {}) }));
  return { fields: { inhoud: uniformRows(inhoud), ...(buitenHoofdstukken ? { artikelen_buiten_hoofdstukken: buitenHoofdstukken } : {}) }, notes: [] };
}

const needKey = Effect.fn("dso.needKey")(function* (key: KeyInfo, what: string) {
  const config = yield* AppConfig;
  if (keyUsable(config, key.name)) return;
  // without either key, name both: which one is needed depends on what is read
  const other = key === PRESENTEREN_KEY ? PLANNEN_KEY : PRESENTEREN_KEY;
  const both = `Reading a document or an old plan (a document needs ${PRESENTEREN_KEY.name}, an old plan ${PLANNEN_KEY.name})`;
  return yield* Effect.fail(keyUsable(config, other.name) ? keyNeeded(config, [key], what) : keyNeeded(config, [PRESENTEREN_KEY, PLANNEN_KEY], both));
});

/** An id the API does not have is a wrong input, not an outage. */
function known<A, R>(message: string, effect: Effect.Effect<A, DsoError, R>) {
  return effect.pipe(Effect.catch((e) => Effect.fail(e instanceof UpstreamError && e.status === 404 ? inputError(message, FROM_LIST) : e)));
}

const unknownDocument = (id: string, today: string) => `No document ${id} was found for today or for ${twoYearsOn(today)}: the id is unknown, or it applies only in between.`;

/** For a document that no answer holds in full: a temporary link to the whole of it. Never cached. */
const offerWhole = Effect.fn("dso.offerDocument")(function* ({ doc, peildag }: ReadDoc, structure: Structure) {
  const length = structure.delen.reduce((sum, d) => sum + d.tekst.length, 0);
  if (length <= MAX_CHARS) return {};
  const file: Downloadable = { request: yield* structureDownload(uriOf(doc.id), peildag), filename: safeFilename(`${doc.id}.json`), licence: LICENCE };
  const offer = yield* (yield* Downloads).offer(file);
  return { volledig_document: wholeDocument(offer, file, OFFER_HINTS) };
});

/** The document as an answer names it; one that is not in force yet has no `sinds`. */
function documentHead({ doc, peildag }: ReadDoc, today: string): { fields: object; notes: string[] } {
  const fields = docFields(doc);
  if (peildag === today) return { fields, notes: validUntil(doc) };
  const { sinds: _sinds, ...rest } = fields as typeof fields & { sinds?: string };
  const from = doc.inwerking ? `, applying from ${doc.inwerking}` : "";
  const note = `Not in force yet: shown as it will be on ${peildag}${from}; an earlier coming version is not seen.`;
  return { fields: { ...rest, ...(doc.inwerking ? { vanaf: doc.inwerking } : {}) }, notes: [note, ...validUntil(doc)] };
}

const ofDocument = Effect.fn("dso.documentText")(function* ({ document, onderdeel, zoek, vanaf }: TextInput, today: string): DsoFn<{ head: object; body: Body }> {
  yield* needKey(PRESENTEREN_KEY, "Reading this document");
  const read = yield* known(unknownDocument(document, today), documentById(document, today));
  const { doc, peildag } = read;
  const structure = yield* structureOf(doc, peildag);
  const named = documentHead(read, today);
  const head = { document: named.fields, ...(doc.link ? { link: doc.link } : {}) };
  const body = onderdeel ? yield* onePart(structure, onderdeel, vanaf) : zoek ? yield* searchDocument(structure, zoek) : documentContents(structure);
  const whole = onderdeel || zoek ? {} : yield* offerWhole(read, structure);
  const unlinked = doc.link ? [] : [NOTES.noDocumentLink];
  return { head, body: { fields: { ...body.fields, ...whole }, notes: [...named.notes, ...body.notes, ...unlinked] } };
});

/** What an answer about an old plan did not look at. */
function notRead({ overgeslagen }: PlanText): string | undefined {
  const titles = Object.keys(overgeslagen).filter(Boolean);
  if (titles.length === 0) return undefined;
  const more = titles.length - MAX_SKIPPED;
  return `Not read here: ${titles.slice(0, MAX_SKIPPED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** Nothing for a plan that binds citizens. */
function policyOf({ regelBinding = "burgerbindend" }: Plan): string[] {
  return regelBinding === "burgerbindend" ? [] : [`This plan is policy (${regelBinding}): it binds no citizen.`];
}

/** Why the rules that were read say nothing about a part that is not in them; undefined when all rules were read. */
function unread({ compleet, geenRegels }: PlanText, onderdeel: string): string | undefined {
  // unread pages first: they can also be why no rules were recognised
  if (!compleet) return `Not every page of the text of this plan was read, and ${onderdeel} was not among the rules on the pages that were: it may still be in the plan.`;
  if (geenRegels) return `No part of this plan's text in the API was recognised as its rules, and no part that was read is called ${onderdeel}. That does not mean that it does not exist.`;
  return undefined;
}

/** Why a part has no hit. Only rules that were all read can say that the input is wrong. */
function missing(text: PlanText, onderdeel: string, plan: Plan): Effect.Effect<never, ToolInputError | UpstreamError> {
  const why = unread(text, onderdeel);
  const skippedParts = notRead(text);
  if (why === undefined) return Effect.fail(inputError([`No part of the rules of this plan is called ${onderdeel}.`, skippedParts].filter(Boolean).join(" "), CONTENTS_HINT));
  const { link } = plan;
  // the link last and without a stop, so that it can be copied
  const message = [why, skippedParts, ...policyOf(plan), link ? `Read the plan: ${link}` : NOTES.noPlanLink].filter(Boolean).join(" ");
  return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "refused", message, ...(link ? { url: link } : {}) }));
}

function planPart(text: PlanText, onderdeel: string, vanaf: number, plan: Plan): Effect.Effect<Body, ToolInputError | UpstreamError> {
  const { hits, above: parent } = findPlanPart(text, onderdeel);
  const notes = parent ? [above(onderdeel)] : [];
  const [first, second] = hits;
  if (!first) return missing(text, onderdeel, plan);
  if (second) {
    const names = planAddresses(text);
    return Effect.succeed({ fields: { meerdere: uniformRows(hits.map((d) => ({ onderdeel: names.get(d), kop: d.kop }))) }, notes: [(parent ? SEVERAL_ABOVE : SEVERAL)(onderdeel)] });
  }
  const shown = headingOf(text, first);
  const body = articleText(text, first.id);
  if (body === undefined) return Effect.succeed({ fields: { onderdeel: shown }, notes: [...notes, text.compleet ? NOTES.noText : NOTES.noTextUnread] });
  return Effect.map(cut(shown, body, vanaf, text.compleet), (got) => ({ fields: got.fields, notes: [...notes, ...got.notes] }));
}

function noPlanHit(text: PlanText): string {
  // without rules, `delen` holds at most the bijlagen of the rules
  const unrecognised = text.delen.length ? NOTES.noHitBijlagen : NOTES.noHitNoRules;
  const said = text.geenRegels ? unrecognised : text.compleet ? NOTES.noHitPlan : NOTES.noHitUnread;
  return [said, notRead(text)].filter(Boolean).join(" ");
}

const searchPlan = Effect.fn("dso.searchPlan")(function* (text: PlanText, zoek: string) {
  const { delen } = text;
  const names = planAddresses(text);
  const words = yield* wordsOf(zoek);
  const hits = delen.filter((d) => words.every((w) => norm(`${d.kop} ${d.tekst}`).includes(w)));
  return hitFields(hits.map((d) => ({ onderdeel: names.get(d), kop: d.kop, fragment: fragment(d.tekst || d.kop, words) })), noPlanHit(text));
});

function planContents(text: PlanText): Body {
  const names = planAddresses(text);
  const rows = text.delen.filter((d) => d.pad.length <= 1 || /^\d+$/.test(d.nummer)).map((d) => ({ onderdeel: names.get(d), titel: d.nummer ? d.titel : "", ...(d.link ? { link: d.link } : {}) }));
  return { fields: rows.length ? { inhoud: uniformRows(rows) } : {}, notes: [] };
}

function textNotes(text: PlanText): string[] {
  return [...(text.compleet ? [] : [NOTES.incomplete]), ...(text.geenRegels ? [NOTES.noRules] : [])];
}

function skipped({ overgeslagen }: PlanText): { overgeslagen?: string } {
  const counts = Object.entries(overgeslagen).map(([title, n]) => `${title} ${n}`);
  return counts.length ? { overgeslagen: counts.join(", ") } : {};
}

/** Whether and for whom the plan counts, which its text does not say. */
function standing(plan: Plan): string[] {
  const policy = policyOf(plan);
  if (plan.regelStatus === "in ontwikkeling") return [NOTES.development, ...policy];
  if (policy.length) return policy;
  return plan.tam ? [] : [NOTES.pons];
}

function linkNotes(plan: Plan): string[] {
  if (plan.alleenPdf) return plan.link ? [NOTES.readPdf] : [NOTES.pdf, NOTES.noPlanLink];
  return plan.link ? [] : [NOTES.noPlanLink];
}

const ofPlan = Effect.fn("dso.planText")(function* ({ document, onderdeel, zoek, vanaf }: TextInput): DsoFn<{ head: object; body: Body }> {
  yield* needKey(PLANNEN_KEY, "Reading this plan");
  const plan = yield* known(`No document or plan ${document} exists.`, planById(document));
  const { alleen_pdf, ...row } = { alleen_pdf: undefined, ...planRow(plan) };
  const binding = plan.regelBinding && plan.regelBinding !== "burgerbindend" ? { regel_binding: plan.regelBinding } : {};
  const head = { document: { ...row, ...binding }, ...(plan.link ? { link: plan.link } : {}) };
  const about = [...standing(plan), ...linkNotes(plan)];
  if (alleen_pdf) return { head, body: { fields: {}, notes: about } };
  const text = yield* planText(document);
  const got = onderdeel ? yield* planPart(text, onderdeel, vanaf, plan) : zoek ? yield* searchPlan(text, zoek) : planContents(text);
  return { head, body: { fields: { ...got.fields, ...skipped(text) }, notes: [...about, ...textNotes(text), ...got.notes] } };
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
  const datum = dayAt(yield* Clock.currentTimeMillis);
  const { head, body } = yield* input.document.startsWith("/") ? ofDocument(input, datum) : ofPlan(input);
  return { ...head, datum, ...body.fields, let_op: sentences([...body.notes, NO_ADVICE]) };
});
