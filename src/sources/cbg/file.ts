/**
 * The register file (metadata.csv) read line by line into compact columns. UTF-8, LF, `|`-separated; a quote is a
 * plain character, so lines are only split. `$SEMICOLON$` and `$HASHTAG$` stand for `;` and `#`; `#` itself separates
 * the values of a list. Columns are found by name. Values that repeat (holders, substances, excipients) are stored once
 * and referred to by number: 13 MB of text becomes 5.5 MB of JSON, and a filter judges each distinct name once.
 */
import { Data } from "effect";

export const SITE = "https://www.geneesmiddeleninformatiebank.nl/";
/** The file had 19 558 rows on 2026-12-09: far below that it is cut off or something else. */
export const MIN_ROWS = 15_000;

const COLUMNS = [
  "REGISTRATIENUMMER",
  "SOORT",
  "PRODUCTNAAM",
  "INSCHRIJVINGSDATUM",
  "HANDELSVERGUNNINGHOUDER",
  "AFLEVERSTATUS",
  "FARMACEUTISCHEVORM",
  "POTENTIE",
  "PROCEDURENUMMER",
  "TOEDIENINGSWEG",
  "AANVULLENDEMONITORING",
  "SMPC_FILENAAM",
  "BIJSLUITER_FILENAAM",
  "PAR_FILENAAM",
  "SPAR_FILENAAM",
  "ARMM_FILENAAM",
  "SMPC_WIJZIG_DATUM",
  "BIJSLUITER_WIJZIG_DATUM",
  "ATC",
  "WERKZAMESTOFFEN",
  "HULPSTOFFEN",
  "PRODUCTDETAIL_LINK",
  "NIEUWS_LINKS",
  "NIEUWS_LINK_DATUMS",
] as const;
type Column = (typeof COLUMNS)[number];
type Cells = Record<Column, string>;

export type Dictionary = "houder" | "aflevering" | "vorm" | "route" | "atc" | "stof" | "hulp";

/** One entry per row in every column, rows in name order. An URL under `SITE` starts with `~`. */
export interface Register {
  v: 1;
  etag: string | null;
  /** The file's Last-Modified day. */
  bestandVan: string | null;
  nummer: string[];
  /** RVG, RVH (homeopathic) or EU (central procedure: the file leaves SOORT empty). */
  soort: string[];
  naam: string[];
  ingeschreven: string[];
  houder: number[];
  aflevering: number[];
  vorm: number[];
  potentie: string[];
  procedure: string[];
  route: number[];
  monitoring: number[];
  smpc: string[];
  bijsluiter: string[];
  par: string[];
  spar: string[];
  armm: string[];
  smpcDatum: string[];
  bijsluiterDatum: string[];
  pagina: string[];
  atc: number[][];
  stof: number[][];
  /** null: the file fills in nothing, which is not "no excipients". */
  hulp: (number[] | null)[];
  /** [row, url, date]: one row had one on 2026-12-09. */
  nieuws: [number, string, string][];
  dict: Record<Dictionary, string[]>;
}

export class RegisterError extends Data.TaggedError("RegisterError")<{ message: string }> {}

function refuse(message: string): RegisterError {
  return new RegisterError({ message });
}

const MONTHS: Readonly<Record<string, string>> = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };
const DATE_FORMS: readonly (readonly [RegExp, (m: RegExpExecArray) => string])[] = [
  [/^(\d{4})\/(\d\d)\/(\d\d)$/, (m) => `${m[1]}-${m[2]}-${m[3]}`],
  // 22-OCT-26: the document dates, all of this century
  [/^(\d\d)-([A-Z]{3})-(\d\d)$/, (m) => `20${m[3]}-${MONTHS[m[2] as string] ?? "??"}-${m[1]}`],
  [/^(\d\d)\/(\d\d)\/(\d{4})$/, (m) => `${m[3]}-${m[2]}-${m[1]}`],
];

/** The file's three date forms as YYYY-MM-DD; anything else stays as written. */
function isoDate(s: string): string {
  for (const [form, iso] of DATE_FORMS) {
    const m = form.exec(s);
    if (m) return iso(m);
  }
  return s;
}

function unescape(s: string): string {
  return s.includes("$") ? s.replaceAll("$SEMICOLON$", ";").replaceAll("$HASHTAG$", "#") : s;
}

/** A `#` list: trimmed, without empty parts and repeats. Split before `$HASHTAG$` becomes a `#`. */
function list(s: string): string[] {
  const parts = new Set<string>();
  for (const part of s.split("#")) {
    const value = unescape(part.trim());
    if (value) parts.add(value);
  }
  return [...parts];
}

/** "GEEN HULPSTOFFEN" says there are none; next to other names (46 rows) only those names count. */
function excipients(s: string): string[] | null {
  const names = list(s);
  return names.length === 0 ? null : names.filter((n) => n !== "GEEN HULPSTOFFEN");
}

/** The statuses of one cell, `; ` between them. */
function statuses(s: string): string {
  return s.split("$SEMICOLON$").map((p) => p.trim()).filter(Boolean).join("; ");
}

/** A document link: one EMA link comes without a scheme. */
function link(s: string): string {
  if (s.startsWith(SITE)) return `~${s.slice(SITE.length)}`;
  return s.startsWith("www.") ? `https://${s}` : s;
}

interface Layout {
  width: number;
  at: [Column, number][];
}

function readHeader(line: string): Layout {
  const names = line.replace(/^\uFEFF/, "").split("|");
  const index = new Map(names.map((n, i) => [n.trim(), i]));
  const at = COLUMNS.map((c): [Column, number] => {
    const i = index.get(c);
    if (i === undefined) throw refuse(`no column ${c}`);
    return [c, i];
  });
  return { width: names.length, at };
}

function readRow(line: string, layout: Layout, lineNo: number): Cells {
  const values = line.split("|");
  if (values.length !== layout.width) throw refuse(`line ${lineNo} has ${values.length} fields, not ${layout.width}`);
  const cells = {} as Cells;
  for (const [column, i] of layout.at) cells[column] = (values[i] as string).trim();
  return cells;
}

type Interned = Record<Dictionary, Map<string, number>>;

function intern(map: Map<string, number>, value: string): number {
  let id = map.get(value);
  if (id === undefined) {
    id = map.size;
    map.set(value, id);
  }
  return id;
}

function emptyRegister(meta: { etag: string | null; bestandVan: string | null }): Register {
  return {
    v: 1,
    ...meta,
    nummer: [],
    soort: [],
    naam: [],
    ingeschreven: [],
    houder: [],
    aflevering: [],
    vorm: [],
    potentie: [],
    procedure: [],
    route: [],
    monitoring: [],
    smpc: [],
    bijsluiter: [],
    par: [],
    spar: [],
    armm: [],
    smpcDatum: [],
    bijsluiterDatum: [],
    pagina: [],
    atc: [],
    stof: [],
    hulp: [],
    nieuws: [],
    dict: { houder: [], aflevering: [], vorm: [], route: [], atc: [], stof: [], hulp: [] },
  };
}

function addText(reg: Register, c: Cells): void {
  reg.nummer.push(c.REGISTRATIENUMMER);
  reg.soort.push(c.SOORT || "EU");
  reg.naam.push(c.PRODUCTNAAM);
  reg.ingeschreven.push(isoDate(c.INSCHRIJVINGSDATUM));
  reg.potentie.push(c.POTENTIE);
  reg.procedure.push(c.PROCEDURENUMMER);
  reg.monitoring.push(c.AANVULLENDEMONITORING === "Y" ? 1 : 0);
  reg.smpcDatum.push(isoDate(c.SMPC_WIJZIG_DATUM));
  reg.bijsluiterDatum.push(isoDate(c.BIJSLUITER_WIJZIG_DATUM));
}

function addLinks(reg: Register, c: Cells): void {
  reg.smpc.push(link(c.SMPC_FILENAAM));
  reg.bijsluiter.push(link(c.BIJSLUITER_FILENAAM));
  reg.par.push(link(c.PAR_FILENAAM));
  reg.spar.push(link(c.SPAR_FILENAAM));
  reg.armm.push(link(c.ARMM_FILENAAM));
  reg.pagina.push(link(c.PRODUCTDETAIL_LINK));
  if (c.NIEUWS_LINKS) reg.nieuws.push([reg.nummer.length - 1, c.NIEUWS_LINKS, isoDate(c.NIEUWS_LINK_DATUMS)]);
}

function addRefs(reg: Register, ids: Interned, c: Cells): void {
  reg.houder.push(intern(ids.houder, c.HANDELSVERGUNNINGHOUDER));
  reg.aflevering.push(intern(ids.aflevering, statuses(c.AFLEVERSTATUS)));
  reg.vorm.push(intern(ids.vorm, c.FARMACEUTISCHEVORM));
  reg.route.push(intern(ids.route, c.TOEDIENINGSWEG));
  reg.atc.push(list(c.ATC).map((v) => intern(ids.atc, v)));
  reg.stof.push(list(c.WERKZAMESTOFFEN).map((v) => intern(ids.stof, v)));
  reg.hulp.push(excipients(c.HULPSTOFFEN)?.map((v) => intern(ids.hulp, v)) ?? null);
}

function build(rows: Cells[], meta: { etag: string | null; bestandVan: string | null }): Register {
  const collator = new Intl.Collator("nl", { numeric: true });
  rows.sort((a, b) => collator.compare(a.PRODUCTNAAM, b.PRODUCTNAAM));
  const reg = emptyRegister(meta);
  const names = Object.keys(reg.dict) as Dictionary[];
  const ids = Object.fromEntries(names.map((n) => [n, new Map<string, number>()])) as Interned;
  for (const cells of rows) {
    addText(reg, cells);
    addLinks(reg, cells);
    addRefs(reg, ids, cells);
  }
  for (const n of names) reg.dict[n] = [...ids[n].keys()];
  return reg;
}

export interface RegisterReader {
  /** The next bytes, cut anywhere. True: stop, the body is already refused. Never throws. */
  push(chunk: Uint8Array): boolean;
  /** Call once, after the last chunk. Throws RegisterError. */
  finish(meta: { etag: string | null; bestandVan: string | null }): Register;
}

export function registerReader(minRows = MIN_ROWS): RegisterReader {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const rows: Cells[] = [];
  let layout: Layout | undefined;
  let rest = "";
  let lineNo = 0;
  let failed: unknown;

  function take(line: string): void {
    lineNo++;
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!layout) layout = readHeader(text);
    else if (text) rows.push(readRow(text, layout, lineNo));
  }

  return {
    push(chunk) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() as string;
      try {
        for (const line of lines) take(line);
      } catch (e) {
        failed = e;
      }
      return failed !== undefined;
    },
    finish(meta) {
      if (failed !== undefined) throw failed;
      // every line of the file ends in a newline: a last one without it was cut
      if (rest + decoder.decode() !== "") throw refuse(layout ? "the file is cut off inside its last line" : "no column REGISTRATIENUMMER");
      if (!layout) throw refuse("the file is empty");
      if (rows.length < minRows) throw refuse(`only ${rows.length} rows, expected at least ${minRows}`);
      return build(rows, meta);
    },
  };
}
