/**
 * BWB toestand XML (one version of one regeling) → artikelen. Pure and synchronous.
 *
 * Linear: `elements` walks the document with a forward cursor, and every artikel's inner XML is scanned once for
 * its leden. Same-name nesting in real toestanden: never for `<artikel>` or `<lid>`, but `<lijst>`/`<li>` nest two
 * deep (a lijst inside a li), so list items are NOT read with `elements`: a lid is flattened to lines by a fixed
 * number of regex passes, which does not care about nesting.
 *
 * A bijlage can hold its content outside any `<artikel>` (the lists of the Opiumwet), so every bijlage is a unit of its
 * own too, numbered by its label, after the artikelen: its own text, with a line for each artikel in it.
 */
import { pushTo } from "../../lib/multimap.ts";
import { attr, ENTITY_CASE, elements, firstElement, firstText, text } from "../../lib/xml-scan.ts";
import { closedElements, decode, replaceClosed, replaceElements, type ElementPattern } from "../../lib/xml.ts";
import { BIJLAGE_REF, parseArtikelRef, type ArtikelRef } from "./refs.ts";

export type ArtikelStatus = "geldend" | "vervallen" | "nog niet in werking";

export interface Artikel {
  /** Artikel number as written in the kop: "3:4", "1a". */
  nr: string;
  /** "Artikel 3:4" (the repository's own label when present). */
  label: string;
  kop?: string;
  /** Structure above the artikel: "Hoofdstuk 1 › Titeldeel 1.1". Empty for an artikel at the top level. */
  pad: string;
  /** An artikel of a bijlage can share its number with one in the body ("Artikel 1"). */
  inBijlage: boolean;
  /** ISO date this version of the artikel took effect. */
  inWerking?: string;
  bron?: string;
  status: ArtikelStatus;
  leden: { nr: string; tekst: string }[];
  /** Full text, lid boundaries kept ("1. …\n\n2. …"). */
  tekst: string;
}

export interface Toestand {
  citeertitel?: string;
  artikelen: Artikel[];
}

const TOESTAND_ROOT = /<toestand[\s>]/;
const LIDNR: ElementPattern = { start: /<lidnr\b/g, close: /<\/lidnr>/g };
// bron publications and dates (`<meta-data><brondata>…`) inside citeertitel, artikel and lid: never part of the text
const META = /<meta-data\b[\s\S]*?<\/meta-data>/g;
const META_END = "</meta-data>";
// entry/row/br separate too: bare `<entry>a</entry><entry>b</entry>` must not read "ab"
const BLOCK_OPEN = /<(?:li|al|lijst|entry|row|br)(?=[\s>/])[^>]*>/g;
const BLOCK_CLOSE = /<\/(?:al|li|lijst|entry|row|kop)>/g;
// the li number and the al after it stay on one line: "a. text"
const LI_NR_END = /<\/li\.nr>\s*(?:<al(?=[\s>])[^>]*>)?/g;
const TAG = /<[^>]+>/g;
const ROW: ElementPattern = { start: /<row(?=[\s>])/g, close: /<\/row>/g };
const ENTRY: ElementPattern = { start: /<entry(?=[\s>/])/g, close: /<\/entry>/g, selfClosing: true };
const TGROUP: ElementPattern = { start: /<tgroup(?=[\s>])/g, close: /<\/tgroup>/g };
const COLSPEC = /<colspec(?=[\s/>])[^>]*>/g;
const WS = /\s+/g;
const NEWLINES = /\r?\n/;
const SEGMENT = /^([A-Za-z]+?)(\d.*)$/;
const MARKER = /^([a-z0-9]+)(?:°\.?|[.)])(?:\s|$)/i;
const VERVALLEN_TEXT = /^\[?\s*(?:door vernummering )?vervallen\.?\s*\]?\.?$/i;
const NUMERIC = /^\d+$/;
const NR_SPLIT = /^(\d+)([a-z]*)$/i;
const NR_SEPARATOR = /[.:](?=[^.:]*$)/;
// an artikel never nests in an artikel
const ARTIKEL_ELEMENT: ElementPattern = { start: /<artikel(?=[\s>/])/g, close: /<\/artikel>/g, selfClosing: true };
/** A bijlage's own kop is its first element; a kop further down heads a part of it. */
const OWN_KOP = /^\s*<kop(?=[\s>])[^>]*>[\s\S]*?<\/kop>/;
const KOP_ELEMENT: ElementPattern = { start: /<kop(?=[\s>])/g, close: /<\/kop>/g };
const PICTURE = /<(?:plaatje|illustratie)(?=[\s>/])/;
const ONLY_PICTURES = "(alleen afbeeldingen: zie de link)";
const NO_TEXT = "(geen tekst in deze versie)";
const UNNUMBERED = /^Bijlage(?: \(\d+\))?$/;
const NUMBERED_PAD = /^Bijlage \S/;
const BIJLAGE_NR = /^bijlage\s+(\S+)$/i;
export const BIJLAGE_PAD = "bijlage";
const ROOT_CLOSE = "</toestand>";

/** The closing tag must end the document: a body cut off mid-way is not a toestand and must never be cached. */
export function isToestand(xml: string): boolean {
  if (!TOESTAND_ROOT.test(xml) || !(xml.includes("<artikel") || xml.includes("<regeling"))) return false;
  const close = xml.lastIndexOf(ROOT_CLOSE);
  return close >= 0 && xml.slice(close + ROOT_CLOSE.length).trim() === "";
}

export function parseToestand(xml: string, peildatum: string): Toestand {
  const bijlagen = elements(xml, "bijlage");
  const units = uniqueLabels(bijlagen.map((e) => parseBijlage(e.open, e.inner, peildatum)));
  const owners = ownersOf(bijlagen, units);
  const artikelen = elements(xml, "artikel").map((e) => inUnit(parseArtikel(e.open, e.inner, peildatum), owners.get(e.open + e.inner)?.shift()));
  for (const unit of units) artikelen.push(unit);
  const citeEl = firstElement(xml, "citeertitel");
  const citeertitel = citeEl ? text(withoutMeta(citeEl.inner)) : undefined;
  return citeertitel ? { citeertitel, artikelen } : { artikelen };
}

function withoutMeta(xml: string): string {
  return replaceClosed(xml, META_END, META, "");
}

/** Which bijlage each artikel element stands in: the label of its unit, in document order for equal elements. */
function ownersOf(bijlagen: readonly { inner: string }[], units: readonly Artikel[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  bijlagen.forEach((b, i) => {
    for (const e of elements(b.inner, "artikel")) {
      const key = e.open + e.inner;
      pushTo(out, key, units[i]?.label ?? "");
    }
  });
  return out;
}

/** An artikel of a bijlage starts its path with that bijlage's label: it is shown and asked by it. */
function inUnit(a: Artikel, label: string | undefined): Artikel {
  // a bijlage without a number of its own leaves the one its artikelen carry ("/Bijlage2/…")
  if (!label || (UNNUMBERED.test(label) && NUMBERED_PAD.test(a.pad))) return a;
  const below = a.pad.split(" › ").slice(a.inBijlage ? 1 : 0);
  return { ...a, inBijlage: true, pad: [label, ...below].filter(Boolean).join(" › ") };
}

function parseArtikel(open: string, inner: string, peildatum: string): Artikel {
  const variabel = attr(open, "bwb-ng-variabel-deel") ?? "";
  const kopEl = firstElement(inner, "kop");
  const nr = kopEl ? (firstText(kopEl.inner, "nr") ?? "") : "";
  const kop = kopEl ? firstText(kopEl.inner, "titel") : undefined;
  const afterKop = kopEl ? inner.slice(inner.indexOf("</kop>") + "</kop>".length) : inner;
  const leden = elements(afterKop, "lid").map((l) => ({
    nr: firstText(l.inner, "lidnr") ?? "",
    tekst: flatten(l.inner).join("\n"),
  }));
  const tekst = leden.length > 0 ? joinLeden(leden) : flatten(afterKop).join("\n");
  const inWerking = attr(open, "inwerking");
  const artikelNr = nr || lastSegment(variabel).replace(/^Artikel/, "");
  const a: Artikel = {
    nr: artikelNr,
    label: attr(open, "label") ?? `Artikel ${artikelNr}`,
    pad: padOf(variabel),
    inBijlage: variabel.startsWith("/Bijlage"),
    status: statusOf(attr(open, "status"), tekst, inWerking, peildatum),
    leden,
    tekst,
  };
  if (kop) a.kop = kop;
  return withSource(a, open);
}

function withSource(a: Artikel, open: string): Artikel {
  const inWerking = attr(open, "inwerking");
  const bron = attr(open, "bron");
  if (inWerking) a.inWerking = inWerking;
  if (bron) a.bron = bron;
  return a;
}

/** "Artikel 5 Termijn" in place of the artikel: its text is read on its own. */
function artikelLine(element: string): string {
  const open = element.slice(0, element.indexOf(">") + 1);
  const kopXml = firstElement(element, "kop")?.inner ?? "";
  const label = attr(open, "label") ?? `Artikel ${firstText(kopXml, "nr") ?? ""}`;
  return `<al>${label} ${firstText(kopXml, "titel") ?? ""}</al>`;
}

/** The lines of a bijlage below its own kop; headings on one line each. */
function bijlageText(body: string): string {
  const listed = replaceElements(replaceElements(body, ARTIKEL_ELEMENT, (e) => artikelLine(e.outer)), KOP_ELEMENT, (e) => e.outer.replace(WS, " "));
  const tekst = flatten(listed).join("\n");
  if (tekst) return tekst;
  return PICTURE.test(body) ? ONLY_PICTURES : NO_TEXT;
}

function parseBijlage(open: string, inner: string, peildatum: string): Artikel {
  const own = withoutMeta(inner);
  const kopXml = OWN_KOP.exec(own)?.[0] ?? "";
  const kopNr = firstText(kopXml, "nr");
  const label = attr(open, "label") ?? (kopNr ? `Bijlage ${kopNr}` : "Bijlage");
  const tekst = bijlageText(own.slice(kopXml.length));
  const a: Artikel = {
    nr: label,
    label,
    pad: BIJLAGE_PAD,
    inBijlage: true,
    status: statusOf(attr(open, "status"), tekst, attr(open, "inwerking"), peildatum),
    leden: [],
    tekst,
  };
  const kop = firstText(kopXml, "titel");
  if (kop) a.kop = kop;
  return withSource(a, open);
}

/** Bijlagen that share a label (several without a number) are told apart: "Bijlage (1)", "Bijlage (2)". */
function uniqueLabels(units: readonly Artikel[]): Artikel[] {
  const total = new Map<string, number>();
  for (const u of units) total.set(u.label, (total.get(u.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return units.map((u) => {
    if (total.get(u.label) === 1) return u;
    const n = (seen.get(u.label) ?? 0) + 1;
    seen.set(u.label, n);
    const label = `${u.label} (${n})`;
    return { ...u, nr: label, label };
  });
}

function joinLeden(leden: { nr: string; tekst: string }[]): string {
  return leden.map((l) => (l.nr ? `${l.nr}. ${l.tekst}` : l.tekst)).join("\n\n");
}

/**
 * The status of an artikel on `peildatum`. The stored `status` only decides "vervallen" (the repository's own mark or
 * the text); "nog niet in werking" is never taken from storage, because it depends on the date of the read: an artikel
 * stored before its `inwerking` is in force after it.
 */
export function statusAt(a: Pick<Artikel, "status" | "inWerking">, peildatum: string): ArtikelStatus {
  if (a.status === "vervallen") return "vervallen";
  return a.inWerking && a.inWerking > peildatum ? "nog niet in werking" : "geldend";
}

function statusOf(status: string | undefined, tekst: string, inWerking: string | undefined, peildatum: string): ArtikelStatus {
  return statusAt({ status: status === "vervallen" || VERVALLEN_TEXT.test(tekst) ? "vervallen" : "geldend", inWerking }, peildatum);
}

function lastSegment(variabel: string): string {
  return variabel.slice(variabel.lastIndexOf("/") + 1);
}

/** `/Hoofdstuk1/Titeldeel1.1/Artikel1:1` → "Hoofdstuk 1 › Titeldeel 1.1" (the artikel itself is the last segment). */
function padOf(variabel: string): string {
  const segments = variabel.split("/").filter(Boolean).slice(0, -1);
  return segments.map(spaceSegment).join(" › ");
}

function spaceSegment(seg: string): string {
  const m = SEGMENT.exec(seg);
  return m?.[1] && m[2] ? `${m[1]} ${m[2]}` : seg;
}

/** Columns that a table keeps in place. The widest table in a sample of large laws (2026-12) has 44. */
const MAX_TABLE_COLUMNS = 256;

/**
 * Where each named column of a table stands, from 0. Real laws repeat a `colnum` for different columns (1, 2, 2): one
 * that does not go up is ignored for the next column, and so is one above the maximum.
 */
function columnsOf(tgroup: string): Map<string, number> {
  const columns = new Map<string, number>();
  let next = 0;
  for (const [spec] of tgroup.matchAll(COLSPEC)) {
    const colnum = Number(attr(spec, "colnum") ?? 0);
    const at = Math.min(MAX_TABLE_COLUMNS - 1, Math.max(next, colnum <= MAX_TABLE_COLUMNS ? colnum - 1 : 0));
    const name = attr(spec, "colname");
    if (name) columns.set(name, at);
    next = at + 1;
  }
  return columns;
}

interface Table {
  columns: ReadonlyMap<string, number>;
  /** Per column, up to the maximum: how many more rows a cell from above covers. */
  held: number[];
}

function cellText(inner: string): string {
  return replaceClosed(inner, ">", BLOCK_OPEN, " ").replace(BLOCK_CLOSE, " ").replace(WS, " ").trim();
}

/**
 * The columns a cell covers: the ones it names, else the first from `next` that no cell from above covers. A named
 * column that this row already filled counts as unnamed: a cell never replaces another.
 */
function spanOf(attrs: string, table: Table, next: number): [number, number] {
  const column = table.columns.get(attr(attrs, "namest") ?? attr(attrs, "colname") ?? "");
  const named = column !== undefined && column >= next;
  let start = named ? column : next;
  if (!named) while (table.held[start]) start++;
  return [start, Math.max(start, table.columns.get(attr(attrs, "nameend") ?? "") ?? start)];
}

/** One table row as one line, empty and covered columns kept, so a value stays in its column. */
function rowLine(cells: string, table: Table): string {
  const line: string[] = [];
  const below: [number, number][] = [];
  let next = 0;
  for (const { attrs, inner } of closedElements(cells, ENTRY)) {
    const [start, end] = spanOf(attrs, table, next);
    line[start] = cellText(inner);
    const rows = Number(attr(attrs, "morerows") ?? 0);
    if (rows > 0) for (let c = start; c <= Math.min(end, MAX_TABLE_COLUMNS - 1); c++) below.push([c, rows]);
    next = end + 1;
  }
  table.held.forEach((rows, c) => {
    if (rows > 0) table.held[c] = rows - 1;
  });
  for (const [c, rows] of below) table.held[c] = rows;
  return line.some(Boolean) ? `\n${Array.from(line, (v) => v ?? "").join(" | ")}\n` : "";
}

function tableLines(xml: string, columns: ReadonlyMap<string, number>): string {
  const table: Table = { columns, held: [] };
  return replaceElements(xml, ROW, (row) => rowLine(row.inner, table));
}

/** Inner XML of a lid or artikel → one line per `<al>`/`<li>`, a li's number kept in front ("a. text"). */
function flatten(inner: string): string[] {
  const own = replaceElements(withoutMeta(inner), LIDNR, () => "").replace(LI_NR_END, " ");
  const tables = replaceElements(own, TGROUP, (tgroup) => tableLines(tgroup.outer, columnsOf(tgroup.outer)));
  // rows that stand in no tgroup
  const rows = replaceElements(tables, ROW, (row) => rowLine(row.inner, { columns: new Map(), held: [] }));
  const flat = replaceClosed(replaceClosed(rows, ">", BLOCK_OPEN, "\n").replace(BLOCK_CLOSE, "\n"), ">", TAG, "");
  const lines: string[] = [];
  for (const raw of decode(flat, ENTITY_CASE).split(NEWLINES)) {
    const line = raw.replace(WS, " ").trim();
    if (line) lines.push(line);
  }
  return lines;
}

/** `buiten`: the bijlage an artikel was found in when the law itself has no such number. */
export type Selection = { artikel: Artikel; tekst: string; buiten?: string } | { suggestions: string[] };

const SPACE = /\s+/g;
/** What stands between a bijlage's label and the number of its artikel. */
const THEN_ARTIKEL = /^\s+(?:artikel|art\.?)\s+(.+)$/i;

/** The label of the bijlage an artikel stands in; undefined for the law's own artikelen and the bijlage units. */
export function bijlageOf(a: Artikel): string | undefined {
  if (!a.inBijlage || a.pad === BIJLAGE_PAD) return undefined;
  return a.pad.split(" › ")[0] || "Bijlage";
}

/** How an artikel is asked for: "Lijst I artikel 9" for one of a bijlage. */
export function refOf(a: Artikel): string {
  const bijlage = bijlageOf(a);
  return bijlage ? `${bijlage} artikel ${a.nr}` : a.nr;
}

/** What a link to it names: the law's own number, a bijlage, or an artikel of one. */
export function targetOf(a: Artikel): string | { bijlage: string; artikel?: string } {
  if (a.pad === BIJLAGE_PAD) return { bijlage: a.nr };
  const bijlage = bijlageOf(a);
  return bijlage ? { bijlage, artikel: a.nr } : a.nr;
}

const plain = (label: string) => label.replace(SPACE, "").toLowerCase();

/** The artikelen of the bijlage named; "Bijlage I" also names the one whose label ends on that number ("Lijst I"). */
function artikelenOf(t: Toestand, bijlage: string): Artikel[] {
  const named = t.artikelen.filter((a) => plain(bijlageOf(a) ?? "") === plain(bijlage));
  const num = BIJLAGE_NR.exec(bijlage)?.[1]?.toLowerCase();
  if (named.length > 0 || !num) return named;
  const label = t.artikelen.map(bijlageOf).find((l) => l?.toLowerCase().endsWith(` ${num}`));
  return label ? t.artikelen.filter((a) => bijlageOf(a) === label) : [];
}

/**
 * A reference read against the law's own labels, which may be anything: a bijlage called "Bijlage bij artikel 3" is
 * that bijlage, not artikel 3 of one; "Model K 1 artikel 3" is artikel 3 of "Model K 1".
 */
function labelled(t: Toestand, ref: ArtikelRef): ArtikelRef {
  if (ref.bijlage !== undefined) {
    const whole = `${ref.bijlage} artikel ${ref.artikel}`;
    const { bijlage: _, ...rest } = ref;
    return t.artikelen.some((a) => a.pad === BIJLAGE_PAD && plain(a.nr) === plain(whole)) ? { ...rest, artikel: whole } : ref;
  }
  return findArtikel(t, ref.artikel) ? ref : (splitLabel(t, ref.artikel) ?? ref);
}

/** Whether the reference is read as an artikel of a bijlage this law has. */
export function namesBijlage(t: Toestand, ref: ArtikelRef): boolean {
  return labelled(t, ref).bijlage !== undefined;
}

function splitLabel(t: Toestand, asked: string): ArtikelRef | undefined {
  for (const label of new Set(t.artikelen.map(bijlageOf))) {
    if (!label || !asked.toLowerCase().startsWith(label.toLowerCase())) continue;
    const nr = THEN_ARTIKEL.exec(asked.slice(label.length))?.[1];
    if (!nr) continue;
    const parsed = parseArtikelRef(nr);
    return { ...("ref" in parsed ? parsed.ref : { artikel: nr }), bijlage: label };
  }
  return undefined;
}

/** The main text before a bijlage; "bijlage I" also names the bijlage whose label ends on that number ("Lijst I"). */
function findArtikel(t: Toestand, nr: string): Artikel | undefined {
  const want = nr.toLowerCase();
  const matches = t.artikelen.filter((a) => a.nr.toLowerCase() === want);
  const exact = matches.find((a) => !a.inBijlage) ?? matches[0];
  const num = BIJLAGE_NR.exec(nr)?.[1]?.toLowerCase();
  if (exact || !num) return exact;
  return t.artikelen.find((a) => a.pad === BIJLAGE_PAD && a.nr.toLowerCase().endsWith(` ${num}`));
}

export function selectArtikel(t: Toestand, ref: ArtikelRef): Selection {
  const target = labelled(t, ref);
  if (target.bijlage !== undefined) return withinBijlage(t, target, target.bijlage);
  const found = select(t, target);
  const buiten = "artikel" in found ? bijlageOf(found.artikel) : undefined;
  return buiten ? { ...found, buiten } : found;
}

function withinBijlage(t: Toestand, ref: ArtikelRef, bijlage: string): Selection {
  const own = artikelenOf(t, bijlage).map((a) => ({ ...a, inBijlage: false }));
  const { bijlage: _, ...rest } = ref;
  const found = select({ artikelen: own }, rest);
  if ("artikel" in found) return { ...found, artikel: { ...found.artikel, inBijlage: true } };
  return { suggestions: found.suggestions.map((nr) => `${own[0] ? refOf({ ...own[0], inBijlage: true, nr }) : nr}`) };
}

function select(t: Toestand, ref: ArtikelRef): Selection {
  const artikel = findArtikel(t, ref.artikel);
  if (!artikel) return { suggestions: nearestNumbers(t.artikelen, ref.artikel) };
  if (ref.lid === undefined) return ref.onderdeel === undefined ? { artikel, tekst: artikel.tekst } : withoutLid(artikel, ref.onderdeel);
  const lid = artikel.leden.find((l) => l.nr.toLowerCase() === ref.lid?.toLowerCase());
  if (!lid) return { suggestions: artikel.leden.map((l) => `${artikel.nr} lid ${l.nr}`) };
  if (ref.onderdeel === undefined) return { artikel, tekst: lid.tekst };
  return onderdeelOf(artikel, lid.tekst, ref.onderdeel, `${artikel.nr} lid ${lid.nr}`);
}

function onderdeelOf(artikel: Artikel, tekst: string, onderdeel: string, at: string): Selection {
  const lines = tekst.split("\n");
  const found = selectOnderdeel(lines, onderdeel);
  return found ? { artikel, tekst: found } : { suggestions: markersOf(lines).map((m) => `${at} sub ${m}`) };
}

/** "2 sub b": the artikel's own list; with leden the lid is needed, so name the leden that have that onderdeel. */
function withoutLid(artikel: Artikel, onderdeel: string): Selection {
  if (artikel.leden.length === 0) return onderdeelOf(artikel, artikel.tekst, onderdeel, artikel.nr);
  const want = onderdeel.toLowerCase();
  const having = artikel.leden.filter((l) => markersOf(l.tekst.split("\n")).includes(want));
  return { suggestions: having.map((l) => `${artikel.nr} lid ${l.nr} sub ${want}`) };
}

function markerOf(line: string): string | undefined {
  return MARKER.exec(line)?.[1]?.toLowerCase();
}

function markersOf(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = markerOf(line);
    if (m) out.push(m);
  }
  return out;
}

/** The lines of one onderdeel: from its marker to the next marker of the same kind (letters vs digits). */
function selectOnderdeel(lines: string[], onderdeel: string): string | undefined {
  const want = onderdeel.toLowerCase();
  const numeric = NUMERIC.test(want);
  const start = lines.findIndex((l) => markerOf(l) === want);
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const m = line === undefined ? undefined : markerOf(line);
    if (m && NUMERIC.test(m) === numeric) break;
    end++;
  }
  return lines.slice(start, end).join("\n");
}

/**
 * "3:4" → prefix "3", 4; "2.13a" → prefix "2", 13 + suffix "a"; "6.1.5" → prefix "6.1", 5. The last separator
 * (`.` or `:`) splits off the running number; everything before it must match for two artikelen to be neighbours.
 */
function numberParts(nr: string): { prefix: string; n: number; suffix: string } | undefined {
  const sep = NR_SEPARATOR.exec(nr);
  const prefix = sep ? nr.slice(0, sep.index).toLowerCase() : "";
  const m = NR_SPLIT.exec(sep ? nr.slice(sep.index + 1) : nr);
  return m?.[1] ? { prefix, n: Number(m[1]), suffix: (m[2] ?? "").toLowerCase() } : undefined;
}

/** Artikel numbers with the same prefix ("3:", "2.") closest in number to the one asked for, at most five. */
function nearestNumbers(artikelen: Artikel[], nr: string): string[] {
  const want = numberParts(nr);
  if (BIJLAGE_REF.test(nr)) return artikelen.filter((a) => a.pad === BIJLAGE_PAD).slice(0, 10).map((a) => a.nr);
  if (!want) return [];
  const scored: { nr: string; d: number }[] = [];
  for (const a of artikelen) {
    const p = a.inBijlage ? undefined : numberParts(a.nr);
    if (p && p.prefix === want.prefix) scored.push({ nr: a.nr, d: Math.abs(p.n - want.n) + (p.suffix === want.suffix ? 0 : 0.5) });
  }
  scored.sort((x, y) => x.d - y.d);
  return scored.slice(0, 5).map((s) => s.nr);
}

