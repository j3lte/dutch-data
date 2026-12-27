/**
 * The notice HTML of /publicaties/{id}/html → plain text, and (eForms notices only) amounts and winners. Pure, linear:
 * one forward pass per helper, no regex that backtracks over the whole document.
 *
 * Two layouts: eForms (2023+) is a `<table>` of `span.label` / `span.value[aria-label]` rows; older notices are
 * `<dl><dt><dd>` prose. Amounts and winners are read from the eForms rows only; old prose is never parsed for them.
 *
 * Privacy: notices name contact persons. The values of contact rows (Contactpunt, Contactpersoon, Ter attentie van,
 * E-mail, Telefoon, Fax, Internetadres van contactpersoon) are replaced, and e-mail addresses and phone numbers that
 * still turn up elsewhere are masked. Organisation names stay.
 */
import { fold } from "../../lib/closest.ts";
import { closedPart, decode } from "../../lib/xml.ts";
import { attr, elements, text as plain } from "../../lib/xml-scan.ts";

export interface Amount {
  label: string;
  bedrag: number;
  valuta: string;
  perceel: string | null;
}

export interface Winner {
  naam: string;
  perceel: string | null;
}

export interface Notice {
  /** An eForms notice: amounts and winners are read. */
  eforms: boolean;
  bedragen: Amount[];
  winnaars: Winner[];
}

const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g;
const WS = /[^\S\n]+/g;
const SOURCE_BREAKS = /[\r\n]+/g;
const LABEL = /^([^:]{1,60}):\s*(.*)$/;
const PHONE_INTL = /(?<![\w.])(?:\+|00)[1-9][\d ()./-]{6,}\d/g;
const PHONE_NL = /(?<![\d/])0\d{1,2}[ -]?\d{7,8}(?!\d)/g;
const HEADER = /class="header(\d)"/;
const CURRENCY = /^[A-Z]{3}$/;
const TRAILING_COLON = /:\s*$/;
const SPACES = /[\s\u00a0]/g;
const NUMBER = /^\d[\d.,]*$/;
const SEPARATORS = /[.,]/g;

/** Labels whose values are personal contact details (folded). */
const CONTACT_LABELS: ReadonlySet<string> = new Set(["contactpunt", "contactpersoon", "terattentievan", "email", "telefoon", "fax", "internetadresvancontactpersoon"].map(fold));
const EMPTY_VALUES: ReadonlySet<string> = new Set(["", "-", "–"]);
const BREAK_OPEN: ReadonlySet<string> = new Set(["tr", "br", "p", "h1", "h2", "h3", "h4", "h5", "h6", "div", "li", "dl", "ul", "table"]);
const BREAK_CLOSE: ReadonlySet<string> = new Set(["tr", "p", "h1", "h2", "h3", "h4", "h5", "h6", "dd", "li", "div", "dl", "ul"]);
const SPACE_CLOSE: ReadonlySet<string> = new Set(["td", "th", "dt"]);
const CURRENCIES: ReadonlyMap<string, string> = new Map([["euro", "EUR"], ["eur", "EUR"], ["€", "EUR"]]);

/** `html` without the contents of `<script>` and `<style>` elements, by indexOf. */
function dropBlocks(html: string): string {
  let out = html;
  for (const tag of ["script", "style"]) {
    const parts: string[] = [];
    let pos = 0;
    for (;;) {
      const start = out.indexOf(`<${tag}`, pos);
      const end = start < 0 ? -1 : out.indexOf(`</${tag}>`, start);
      if (end < 0) break;
      parts.push(out.slice(pos, start));
      pos = end + tag.length + 3;
    }
    if (parts.length) out = parts.join("") + out.slice(pos);
  }
  return out;
}

/** Tags → line breaks and spaces, other tags dropped; entities decoded afterwards. Only tags break lines: the source's own newlines are layout. */
function flatten(source: string): string {
  const html = source.replace(SOURCE_BREAKS, " ");
  const parts: string[] = [];
  let pos = 0;
  for (const m of closedPart(html, ">").matchAll(TAG)) {
    parts.push(html.slice(pos, m.index));
    pos = m.index + m[0].length;
    const name = (m[2] ?? "").toLowerCase();
    if (m[1] ? BREAK_CLOSE.has(name) : BREAK_OPEN.has(name)) parts.push("\n");
    else if (m[1] && SPACE_CLOSE.has(name)) parts.push(" ");
  }
  parts.push(html.slice(pos));
  return decode(parts.join(""), { ignoreCase: true });
}

/** Mask e-mail addresses (any token with an @) and phone numbers in one line. */
export function maskContact(line: string): string {
  const tokens = line.split(" ");
  for (let i = 0; i < tokens.length; i++) if ((tokens[i] as string).includes("@")) tokens[i] = "[e-mail]";
  return tokens.join(" ").replace(PHONE_INTL, "[telefoon]").replace(PHONE_NL, "[telefoon]");
}

/** A `Label: value` line of a contact row gets its value replaced; anything else is masked. */
function redactLine(line: string): string {
  const m = LABEL.exec(line);
  if (m && CONTACT_LABELS.has(fold(m[1] as string))) return EMPTY_VALUES.has((m[2] as string).trim()) ? line : `${(m[1] as string).trim()}: [verwijderd]`;
  return maskContact(line);
}

/** The notice as plain text lines (`Label: value`), contact details removed. */
export function noticeText(html: string): string {
  const lines: string[] = [];
  for (const raw of flatten(dropBlocks(html)).split("\n")) {
    const line = raw.replace(WS, " ").trim();
    if (line !== "") lines.push(redactLine(line));
  }
  return lines.join("\n");
}

/** "124 500", "124500.00", "1.234,56" → number; null when it is not one. */
export function parseAmount(raw: string): number | null {
  const s = raw.replace(SPACES, "");
  if (!NUMBER.test(s)) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  const decimalAt = Math.max(lastDot, lastComma);
  const tail = s.length - decimalAt - 1;
  // a lone separator followed by 1-2 digits is a decimal point; three digits make it a thousands separator
  const decimal = decimalAt >= 0 && (tail <= 2 || (lastDot >= 0 && lastComma >= 0));
  const n = decimal ? Number(`${s.slice(0, decimalAt).replace(SEPARATORS, "")}.${s.slice(decimalAt + 1)}`) : Number(s.replace(SEPARATORS, ""));
  return Number.isFinite(n) ? n : null;
}

function currencyOf(rest: string): string | null {
  const word = rest.trim();
  return CURRENCIES.get(word.toLowerCase()) ?? (CURRENCY.test(word) ? word : null);
}

/** The amount of an eForms value cell ("124 500 Euro" with the number in `span.value[aria-label~waarde]`). */
function amountOf(valueCell: string, perceel: string | null): Amount | null {
  for (const span of elements(valueCell, "span")) {
    const label = attr(span.open, "aria-label");
    if (!label || !/waarde/i.test(label) || /gunningscriterium/i.test(label)) continue;
    const num = plain(span.inner);
    const bedrag = parseAmount(num);
    const full = plain(valueCell);
    const valuta = full.startsWith(num) ? currencyOf(full.slice(num.length)) : null;
    return bedrag === null || valuta === null ? null : { label, bedrag, valuta, perceel };
  }
  return null;
}

/** The lot id of a `<tr class="header2">` row like "6.1 ID resultaat perceel: LOT-0000", else undefined. */
function lotOf(row: string): string | undefined {
  const th = elements(row, "th")[0];
  if (!th || !/perceel/i.test(plain(th.inner))) return undefined;
  const v = elements(th.inner, "span").find((s) => attr(s.open, "class") === "value");
  return v ? plain(v.inner) || undefined : undefined;
}

function cleanLabel(s: string): string {
  return s.replace(TRAILING_COLON, "").trim();
}

interface Scan {
  perceel: string | null;
  winnerNext: boolean;
  amounts: Map<string, Amount>;
  winners: Winner[];
}

function scanHeader(row: string, level: string, st: Scan): void {
  st.winnerNext = false;
  if (level === "1") st.perceel = null;
  if (level === "2") st.perceel = lotOf(row) ?? st.perceel;
}

function scanRow(row: string, st: Scan): void {
  const header = HEADER.exec(row)?.[1];
  if (header) return scanHeader(row, header, st);
  const cells = elements(row, "td");
  const first = cells[0];
  if (!first) return;
  const label = fold(cleanLabel(plain(first.inner)));
  const value = cells[1];
  if (!value) {
    st.winnerNext = label === "winnaar";
    return;
  }
  if (st.winnerNext && label === "officielenaam") {
    st.winnerNext = false;
    const naam = plain(value.inner);
    if (naam) st.winners.push({ naam, perceel: st.perceel });
    return;
  }
  const a = amountOf(value.inner, st.perceel);
  if (a) st.amounts.set(`${a.label}|${a.bedrag}|${a.perceel ?? ""}`, a);
}

/** Amounts and winners of an eForms notice; empty (`eforms: false`) for the old layout. */
export function noticeFacts(html: string): Notice {
  if (!html.includes('class="value"')) return { eforms: false, bedragen: [], winnaars: [] };
  const st: Scan = { perceel: null, winnerNext: false, amounts: new Map(), winners: [] };
  for (const row of html.split("</tr>")) scanRow(row, st);
  return { eforms: true, bedragen: [...st.amounts.values()], winnaars: st.winners };
}
