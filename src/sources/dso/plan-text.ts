/** The article list and article text of an old plan (`plannen/{id}/teksten` of Ruimtelijke plannen v4). */
import { htmlToText } from "../../lib/html-text.ts";
import { items } from "../../lib/items.ts";
import { str } from "./json.ts";

export interface ArticleEntry {
  id: string;
  nummer: string;
  titel: string;
  hoofdstuk?: string;
}

interface Tekst {
  id?: string;
  titel?: string;
  inhoud?: string;
  volgnummer?: number;
  kruimelpad?: unknown;
}

const ARTICLE = /^artikel\s+(\d[\w.:-]*)\s*(.*)$/i;
const PREFIX = /^\s*artikel\s+/i;
/** Plans write their own list numbers in a span; an <ol> would number the items a second time. */
const OWN_NUMBERS = /class="lijstnummer"/;
const ORDERED_LIST = /<(\/?)ol\b/g;

function teksten(json: unknown): Tekst[] {
  return items<Tekst>((json as { _embedded?: { teksten?: unknown } } | undefined)?._embedded?.teksten);
}

/** The articles of the rules; the toelichting and the bijlagen are in the same list. */
export function articleList(json: unknown): ArticleEntry[] {
  return teksten(json).flatMap((t) => {
    const [top, chapter] = items<{ titel?: string }>(t.kruimelpad);
    const match = ARTICLE.exec(str(t.titel));
    if (top?.titel !== "Regels" || !match) return [];
    const hoofdstuk = str(chapter?.titel);
    return [{ id: str(t.id), nummer: match[1] ?? "", titel: match[2] ?? "", ...(hoofdstuk ? { hoofdstuk } : {}) }];
  });
}

/** All articles with that number: a plan can repeat one, and none is not "no rule". */
export function findArticle(list: readonly ArticleEntry[], nummer: string): ArticleEntry[] {
  const wanted = nummer.replace(PREFIX, "").trim().toLowerCase();
  return list.filter((a) => a.nummer.toLowerCase() === wanted);
}

function bodyText(html: string): string {
  return htmlToText(OWN_NUMBERS.test(html) ? html.replace(ORDERED_LIST, "<$1div") : html);
}

/** The parts of an article in order; undefined when the reply holds no text at all. */
export function articleText(json: unknown): string | undefined {
  const parts = teksten(json)
    .sort((a, b) => (a.volgnummer ?? 0) - (b.volgnummer ?? 0))
    .map((t) => ({ titel: str(t.titel), tekst: bodyText(str(t.inhoud)) }));
  if (!parts.some((p) => p.tekst !== "")) return undefined;
  return parts.map((p) => [p.titel, p.tekst].filter((x) => x !== "").join("\n")).join("\n\n");
}
