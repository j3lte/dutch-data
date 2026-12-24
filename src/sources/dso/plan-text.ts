/**
 * The parts of an old plan and the text of an article (`plannen/{id}/teksten` of Ruimtelijke plannen v4). Only the full
 * list, all pages of it, holds every level: asking for the parts under an article leaves out those below, where the
 * building rules are (4.2.1 under 4.2).
 */
import { htmlToText } from "../../lib/html-text.ts";
import { items } from "../../lib/items.ts";
import { str } from "./json.ts";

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
  _links?: { next?: unknown; prev?: unknown };
}

const RULES = /^(regels|voorschriften|voorschriften\/regels|regels\/voorschriften)$/i;
const APPENDICES = /^bijlagen? bij (de )?(regels|voorschriften)$/i;
/** The first entry of the list is the plan itself. */
const ROOT = /_ROOT$/;
const ARTICLE = /^artikel\s+(\d\w*(?:[.:-]\d\w*)*)(.*)$/i;
const SUB_PART = /^(\d+(?:[.:]\d+)+)[.:]?(?:\s+(.*))?$/;
const SEPARATORS = /^[\s:.\-–]+/;
const PREFIX = /^\s*artikel\s+/i;
const END_DOTS = /\.+$/;
const LAST_NUMBER = /[.:-][^.:-]*$/;
/** Plans write their own list numbers in a span; an <ol> would number the items a second time. */
const OWN_NUMBERS = /class="lijstnummer"/;
const ORDERED_LIST = /<(\/?)ol\b/g;

function bodyText(html: string): string {
  return htmlToText(OWN_NUMBERS.test(html) ? html.replace(ORDERED_LIST, "<$1div") : html);
}

function complete(pages: readonly (Page | undefined)[]): boolean {
  const last = pages.length - 1;
  return last >= 0 && !pages[0]?._links?.prev && pages.every((p, i) => Array.isArray(p?._embedded?.teksten) && Boolean(p?._links?.next) === i < last);
}

function numberOf(kop: string): { nummer: string; titel: string } {
  const [, nummer = "", rest = kop] = ARTICLE.exec(kop) ?? SUB_PART.exec(kop) ?? [];
  return { nummer, titel: nummer ? rest.replace(SEPARATORS, "") : rest };
}

function partOf(t: Tekst, pad: readonly { id?: string }[], appendix: boolean): TextPart {
  const kop = str(t.titel);
  const link = str(t.externeReferentie?.href);
  return {
    id: str(t.id),
    ...(appendix ? { nummer: "", titel: kop } : numberOf(kop)),
    kop,
    pad: pad.map((p) => str(p.id)),
    tekst: bodyText(str(t.inhoud)),
    ...(link ? { link } : {}),
  };
}

/** `pages`: the replies of the list in page order, to the last one. */
export function reduceTexts(pages: readonly unknown[]): PlanText {
  const replies = pages as (Page | undefined)[];
  const all = replies.flatMap((p) => items<Tekst>(p?._embedded?.teksten)).sort((a, b) => (a.volgnummer ?? 0) - (b.volgnummer ?? 0));
  const delen: TextPart[] = [];
  const overgeslagen: Record<string, number> = {};
  for (const t of all) {
    if (ROOT.test(str(t.id))) continue;
    const pad = items<{ id?: string; titel?: string }>(t.kruimelpad);
    const top = str((pad[0] ?? t).titel).trim();
    const appendix = APPENDICES.test(top);
    if (appendix || RULES.test(top)) delen.push(partOf(t, pad, appendix));
    else overgeslagen[top] = (overgeslagen[top] ?? 0) + 1;
  }
  return { delen, compleet: complete(replies), overgeslagen };
}

/**
 * All parts with that number: a plan can repeat one. When there is none, `bovenliggend` holds the nearest part above it
 * that there is, whose text then has what is asked for, if the plan has it at all.
 */
export function findArticle({ delen }: PlanText, nummer: string): { gevonden: TextPart[]; bovenliggend?: TextPart[] } {
  let wanted = nummer.replace(PREFIX, "").trim().replace(END_DOTS, "").toLowerCase();
  const numbered = (): TextPart[] => delen.filter((d) => d.nummer !== "" && d.nummer.toLowerCase() === wanted);
  const gevonden = numbered();
  if (gevonden.length > 0) return { gevonden };
  while (LAST_NUMBER.test(wanted)) {
    wanted = wanted.replace(LAST_NUMBER, "");
    const bovenliggend = numbered();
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
