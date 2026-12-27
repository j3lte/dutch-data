/**
 * The parts of an old plan and the text of an article (`plannen/{id}/teksten` of Ruimtelijke plannen v4). Only the full
 * list, all pages of it, holds every level: asking for the parts under an article leaves out those below, where the
 * building rules are (4.2.1 under 4.2).
 */
import { htmlToText } from "../../lib/html-text.ts";
import { items } from "../../lib/items.ts";
import { norm } from "../../lib/text.ts";
import { addressesOf, addressKey, ITEM, MAX_SHORTER } from "./addresses.ts";
import { str } from "./json.ts";
import { usableLink } from "./links.ts";

export interface TextPart {
  id: string;
  /** Of an article or a numbered part of it; "" for a chapter or a bijlage. */
  nummer: string;
  titel: string;
  /** The heading as the plan writes it. */
  kop: string;
  /** The ids of the parts above, from the top. */
  pad: string[];
  tekst: string;
  /** A bijlage is often only a file. */
  link?: string;
}

export interface PlanText {
  delen: TextPart[];
  /** False when a page is missing: a part that is not in `delen` may still be in the plan. */
  compleet: boolean;
  /** No part of the list was taken for the rules: an empty `delen` or a missing article says nothing then. */
  geenRegels: boolean;
  /** The parts left out, such as the toelichting, counted by the title of their top part. */
  overgeslagen: Record<string, number>;
}

interface Tekst {
  id?: string;
  titel?: string;
  inhoud?: string;
  volgnummer?: number;
  kruimelpad?: unknown;
  externeReferentie?: { href?: string };
}

interface Page {
  _embedded?: { teksten?: unknown };
  _links?: { self?: { href?: string }; next?: { href?: string }; prev?: unknown };
}

const RULES = /^(regels|voorschriften|voorschriften\/regels|regels\/voorschriften)$/i;
const APPENDICES = /^bijlagen? bij (de )?(regels|voorschriften)$/i;
const EXPLANATION = /toelichting/i;
/** The first entry of the list is the plan itself. */
const ROOT = /_ROOT$/;
const ARTICLE = /^artikel\s+(\d\w*(?:[.:-]\d\w*)*)(.*)$/i;
const SUB_PART = /^(\d+(?:[.:]\d+)+)[.:]?(?:\s+(.*))?$/;
const SEPARATORS = /^[\s:.\-–]+/;
const PREFIX = /^\s*(?:artikel|art\.?)(?:\s+|(?=\d))/i;
/** Only what an answer writes before a number: a heading can start with "Art". */
const ARTICLE_WORD = /^\s*artikel\s+/i;
const END_DOTS = /\.+$/;
const LAST_NUMBER = /[.:-][^.:-]*$/;
/** "4 lid 2", "4 lid a" and "lid 4.2": the article, if given, and what the lid is called. */
const LID_FORM = /^(?:(\d\w*(?:[.:-]\d\w*)*)[\s,]*)?\blid\s+(\w+(?:[.:-]\w+)*)$/i;
/** A lid at the end of a reference, with what joins it on. */
const LID_END = /[\s,]+lid\s+\w+(?:[.:-]\w+)*\.*\s*$/i;
const NUMBERED = /^\d/;
const DOTTED = /[.:-]/;
/** Named by the start of the heading, also when something inside it is pointed at. */
const CONTAINER = /^\s*(?:hoofdstuk|bijlage|paragraaf|afdeling)\b/i;
/** `dso_zoning` gives the number as the plan's objects have it: "09" for artikel 9. */
const LEADING_ZEROS = /(^|[.:-])0+(?=\d)/g;
/** Plans write their own list numbers in a span; an <ol> would number the items a second time. */
const OWN_NUMBERS = /class="lijstnummer"/;
const ORDERED_LIST = /<(\/?)ol\b/g;

function bodyText(html: string): string {
  return htmlToText(OWN_NUMBERS.test(html) ? html.replace(ORDERED_LIST, "<$1div") : html);
}

/** Whether the next links lead from the first page through all given pages to one without a next. */
function complete(pages: readonly (Page | undefined)[]): boolean {
  const bySelf = new Map(pages.map((p) => [p?._links?.self?.href ?? p, p]));
  const seen = new Set<Page>();
  let at = pages.find((p) => !p?._links?.prev);
  while (at && !seen.has(at) && Array.isArray(at._embedded?.teksten)) {
    seen.add(at);
    const next = at._links?.next?.href;
    if (!next) return seen.size === bySelf.size;
    at = bySelf.get(next);
  }
  return false;
}

function numberOf(kop: string): { nummer: string; titel: string } {
  const [, nummer = "", rest = kop] = ARTICLE.exec(kop) ?? SUB_PART.exec(kop) ?? [];
  return { nummer, titel: nummer ? rest.replace(SEPARATORS, "") : rest };
}

function partOf(t: Tekst, pad: readonly { id?: string }[], appendix: boolean): TextPart {
  const kop = str(t.titel);
  const link = usableLink(t.externeReferentie?.href);
  return {
    id: str(t.id),
    ...(appendix ? { nummer: "", titel: kop } : numberOf(kop)),
    kop,
    pad: pad.map((p) => str(p.id)),
    tekst: bodyText(str(t.inhoud)),
    ...(link ? { link } : {}),
  };
}

interface Placed {
  t: Tekst;
  pad: { id?: string; titel?: string }[];
  top: string;
}

/** The entries of all pages once each, in order, with the title of their top part; the plan itself left out. */
function placed(pages: readonly (Page | undefined)[]): Placed[] {
  const all = pages.flatMap((p) => items<Tekst>(p?._embedded?.teksten)).sort((a, b) => (a.volgnummer ?? 0) - (b.volgnummer ?? 0));
  const byId = new Map(all.map((t) => [t.id ?? t, t]));
  return [...byId.values()]
    .filter((t) => !ROOT.test(str(t.id)))
    .map((t) => {
      const pad = items<{ id?: string; titel?: string }>(t.kruimelpad);
      return { t, pad, top: str((pad[0] ?? t).titel).trim() };
    });
}

/** The titles of the top parts that hold the rules: the usual ones, and any with articles that is no toelichting. */
function ruleTops(entries: readonly Placed[]): Set<string> {
  const holds = ({ t, top }: Placed): boolean => RULES.test(top) || (!EXPLANATION.test(top) && ARTICLE.test(str(t.titel)));
  return new Set(entries.filter(holds).map((e) => e.top));
}

/** `pages`: all replies of the list. */
export function reduceTexts(pages: readonly unknown[]): PlanText {
  const replies = pages as (Page | undefined)[];
  const entries = placed(replies);
  const rules = ruleTops(entries);
  const delen: TextPart[] = [];
  const overgeslagen: Record<string, number> = {};
  for (const { t, pad, top } of entries) {
    const appendix = APPENDICES.test(top);
    if (appendix || rules.has(top)) delen.push(partOf(t, pad, appendix));
    else overgeslagen[top] = (overgeslagen[top] ?? 0) + 1;
  }
  return { delen, compleet: complete(replies), geenRegels: rules.size === 0, overgeslagen };
}

function numberKey(nummer: string): string {
  return nummer.toLowerCase().replace(LEADING_ZEROS, "$1");
}

/** The number a reference means; `inside`: it asks for something inside the part with that number. */
function meant(reference: string): { nummer: string; inside?: true } {
  const plain = reference.replace(PREFIX, "").trim().replace(END_DOTS, "");
  const [, article, lid] = LID_FORM.exec(plain) ?? [];
  if (lid === undefined) return { nummer: plain };
  const whole = NUMBERED.test(lid) && DOTTED.test(lid);
  if (article === undefined) return { nummer: whole ? lid : plain };
  // plans number their leden as parts: "artikel 4 lid 2" is 4.2
  if (NUMBERED.test(lid) && !whole) return { nummer: `${article}.${lid}` };
  // a whole number of another article, or a letter, is not guessed at
  return whole && numberKey(lid).startsWith(`${numberKey(article)}.`) ? { nummer: lid } : { nummer: article, inside: true };
}

function numbered({ delen }: PlanText, wanted: string): TextPart[] {
  const key = numberKey(wanted);
  return delen.filter((d) => d.nummer !== "" && numberKey(d.nummer) === key);
}

/** The parts with that number and that heading, however the reference joins them: "art. 4.2 Bouwregels". */
function headed(text: PlanText, reference: string): TextPart[] {
  const { nummer, titel } = numberOf(`artikel ${addressKey(reference.replace(PREFIX, ""))}`);
  const key = addressKey(titel);
  return key === "" ? [] : numbered(text, nummer).filter((d) => addressKey(d.titel) === key);
}

/** Those parts with everything under them. */
function under(text: PlanText, parts: readonly TextPart[]): PlanText {
  const ids = new Set(parts.map((p) => p.id));
  return { ...text, delen: text.delen.filter((d) => ids.has(d.id) || d.pad.some((id) => ids.has(id))) };
}

/**
 * The parts with that number and heading; else all parts with that number: a plan can repeat one. A lid may follow
 * either; after a heading it is only looked for in the parts with that heading. When there is none, `bovenliggend`
 * holds the nearest part above it that there is, whose text then has what is asked for, if the plan has it at all.
 */
export function findArticle(text: PlanText, nummer: string): { gevonden: TextPart[]; bovenliggend?: TextPart[] } {
  const own = headed(text, nummer);
  if (own.length > 0) return { gevonden: own };
  const lid = LID_END.exec(nummer)?.[0] ?? "";
  const articles = lid ? headed(text, nummer.slice(0, -lid.length)) : [];
  const [article] = articles;
  const full = meant(article ? `${article.nummer}${lid}` : nummer);
  // another article can have the same number: its leden are not the ones asked for
  const within = article ? under(text, articles) : text;
  const gevonden = numbered(within, full.nummer);
  if (gevonden.length > 0) return full.inside ? { gevonden: [], bovenliggend: gevonden } : { gevonden };
  let wanted = full.nummer;
  for (let round = 0; round < MAX_SHORTER && LAST_NUMBER.test(wanted); round++) {
    wanted = wanted.replace(LAST_NUMBER, "");
    const bovenliggend = numbered(within, wanted);
    if (bovenliggend.length > 0) return { gevonden, bovenliggend };
  }
  return { gevonden };
}

/** A part with everything under it, in order; undefined when none of it has text or a file. */
export function articleText({ delen }: PlanText, id: string): string | undefined {
  const parts = delen.filter((d) => d.id === id || d.pad.includes(id));
  if (!parts.some((p) => p.tekst !== "" || p.link)) return undefined;
  return parts.map((p) => [p.kop, p.tekst, p.link ?? ""].filter((x) => x !== "").join("\n")).join("\n\n");
}

/** What each part is called in an answer. */
export function planAddresses({ delen }: PlanText): Map<TextPart, string> {
  return addressesOf(delen, (d) => (d.nummer ? `artikel ${d.nummer}` : d.kop || "deel"));
}

/** A chapter or bijlage, which has no number: by the start of its heading. */
function byHeading({ delen }: PlanText, onderdeel: string): TextPart[] {
  const wanted = norm(onderdeel);
  return delen.filter((d) => `${norm(d.kop)} `.startsWith(`${wanted} `));
}

/** The part an answer named: by its name, or an article by its number alone. */
function addressed(text: PlanText, onderdeel: string): TextPart[] {
  const wanted = addressKey(onderdeel);
  for (const [part, address] of planAddresses(text)) if (addressKey(address) === wanted || addressKey(address.replace(ARTICLE_WORD, "")) === wanted) return [part];
  return [];
}

/** The parts that a reference names itself; `byStart`: also by the start of a heading. */
function lookup(text: PlanText, reference: string, byStart: boolean): TextPart[] {
  const exact = addressed(text, reference);
  if (exact.length) return exact;
  const key = addressKey(reference);
  const headings = text.delen.filter((d) => addressKey(d.kop) === key);
  const asWritten = numbered(text, reference.replace(ARTICLE_WORD, "").trim().replace(END_DOTS, ""));
  // a heading that starts so goes before what the reference can also mean: "lid 4.2" as 4.2
  const found = [headings, asWritten, byStart ? byHeading(text, reference) : []].find((list) => list.length);
  return found ?? findArticle(text, reference).gevonden;
}

/**
 * `above`: none of the hits is `onderdeel` itself, they are the part above it: `onderdeel` points inside that part, or
 * no part has its number.
 */
export function findPlanPart(text: PlanText, onderdeel: string): { hits: TextPart[]; above: boolean } {
  const exact = lookup(text, onderdeel, true);
  if (exact.length) return { hits: exact, above: false };
  const outer = onderdeel.replace(ITEM, "");
  if (outer !== onderdeel) {
    const hits = lookup(text, outer, CONTAINER.test(outer));
    if (hits.length) return { hits, above: true };
  }
  const { bovenliggend = [] } = findArticle(text, outer);
  return { hits: bovenliggend, above: bovenliggend.length > 0 };
}

/** The heading of a part, or its name where another part has the same heading: what an answer says it shows. */
export function headingOf(text: PlanText, part: TextPart): string {
  const { hits } = findPlanPart(text, part.kop);
  return hits.length === 1 && hits[0] === part ? part.kop : (planAddresses(text).get(part) ?? part.kop);
}
