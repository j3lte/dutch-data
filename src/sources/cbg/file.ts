/**
 * The register file (metadata.csv) read line by line into compact columns. UTF-8, LF, `|`-separated; a quote is a
 * plain character, so lines are only split. `$SEMICOLON$` and `$HASHTAG$` stand for `;` and `#`; `#` itself separates
 * the values of a list. Columns are found by name. Values that repeat (holders, substances, excipients) are stored once
 * and referred to by number: 13 MB of text becomes 5.5 MB of JSON, and a filter judges each distinct name once.
 *
 * It is built to stay small in memory: no object per row, rows go straight into the columns, and a kept value is copied
 * so that it does not hold the decoded chunk it was cut from.
 */
import { Data } from "effect";
import { collectGarbage } from "../../runtime/index.ts";

export const SITE = "https://www.geneesmiddeleninformatiebank.nl/";
/** The file had 19 558 rows on 2026-12-09: far below that it is cut off or something else. */
export const MIN_ROWS = 15_000;
/** A stray `|` or newline spoils a line; up to this share of them is skipped, more is a broken file. */
const MAX_BAD_SHARE = 0.005;
/** Longest piece decoded at once: a large chunk must not become one large string. */
const SLICE_BYTES = 256 * 1024;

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
  v: 2;
  /** Malformed lines left out. */
  overgeslagen: number;
  /** Rows read: the next file may not have far fewer. */
  rijen: number;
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
  /** 1 yes, 0 no, 2 the file says something else. */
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

/** A flat copy: a slice keeps the whole string it was cut from alive. */
function own(s: string): string {
  return s.length < 13 ? s : Buffer.from(s).toString();
}

type Interned = Record<Dictionary, Map<string, number>>;

function intern(map: Map<string, number>, value: string): number {
  let id = map.get(value);
  if (id === undefined) {
    id = map.size;
    map.set(own(value), id);
  }
  return id;
}

function emptyRegister(): Register {
  return {
    v: 2,
    overgeslagen: 0,
    rijen: 0,
    etag: null,
    bestandVan: null,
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

const MONITORING: ReadonlyMap<string, number> = new Map([["N", 0], ["Y", 1]]);

function addText(reg: Register, c: Cells): void {
  reg.nummer.push(own(c.REGISTRATIENUMMER));
  reg.soort.push(c.SOORT || "EU");
  reg.naam.push(own(c.PRODUCTNAAM));
  reg.ingeschreven.push(own(isoDate(c.INSCHRIJVINGSDATUM)));
  reg.potentie.push(own(c.POTENTIE));
  reg.procedure.push(own(c.PROCEDURENUMMER));
  reg.monitoring.push(MONITORING.get(c.AANVULLENDEMONITORING) ?? 2);
  reg.smpcDatum.push(own(isoDate(c.SMPC_WIJZIG_DATUM)));
  reg.bijsluiterDatum.push(own(isoDate(c.BIJSLUITER_WIJZIG_DATUM)));
}

function addLinks(reg: Register, c: Cells): void {
  reg.smpc.push(own(link(c.SMPC_FILENAAM)));
  reg.bijsluiter.push(own(link(c.BIJSLUITER_FILENAAM)));
  reg.par.push(own(link(c.PAR_FILENAAM)));
  reg.spar.push(own(link(c.SPAR_FILENAAM)));
  reg.armm.push(own(link(c.ARMM_FILENAAM)));
  reg.pagina.push(own(link(c.PRODUCTDETAIL_LINK)));
  if (c.NIEUWS_LINKS) reg.nieuws.push([reg.nummer.length - 1, own(c.NIEUWS_LINKS), isoDate(c.NIEUWS_LINK_DATUMS)]);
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

const ROW_COLUMNS = ["nummer", "soort", "naam", "ingeschreven", "houder", "aflevering", "vorm", "potentie", "procedure", "route", "monitoring", "smpc", "bijsluiter", "par", "spar", "armm", "smpcDatum", "bijsluiterDatum", "pagina", "atc", "stof", "hulp"] as const;

/** Put every column in name order, one column at a time. */
function sortByName(reg: Register): void {
  const collator = new Intl.Collator("nl", { numeric: true });
  const order = reg.naam.map((_, i) => i).sort((a, b) => collator.compare(reg.naam[a] as string, reg.naam[b] as string));
  const columns = reg as unknown as Record<(typeof ROW_COLUMNS)[number], unknown[]>;
  for (const column of ROW_COLUMNS) {
    const values = columns[column];
    columns[column] = order.map((i) => values[i]);
  }
  const place = new Map(order.map((from, to) => [from, to]));
  reg.nieuws = reg.nieuws.map(([row, url, date]) => [place.get(row) as number, url, date]);
}

export interface RegisterReader {
  /** The next bytes, cut anywhere. True: stop, the body is already refused. Never throws. */
  push(chunk: Uint8Array): boolean;
  /** Call once, after the last chunk. Throws RegisterError. */
  finish(meta: { etag: string | null; bestandVan: string | null }): Register;
}

export function registerReader(minRows = MIN_ROWS): RegisterReader {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const reg = emptyRegister();
  const names = Object.keys(reg.dict) as Dictionary[];
  const ids = Object.fromEntries(names.map((n) => [n, new Map<string, number>()])) as Interned;
  // one object for every row: it is read out before the next line
  const cells = {} as Cells;
  let layout: Layout | undefined;
  let rest = "";
  let lineNo = 0;
  let badLine = "";
  let failed: unknown;

  function addRow(line: string, columns: Layout): void {
    const values = line.split("|");
    if (values.length !== columns.width) {
      reg.overgeslagen++;
      badLine ||= `line ${lineNo} has ${values.length} fields, not ${columns.width}`;
      return;
    }
    for (const [column, i] of columns.at) cells[column] = (values[i] as string).trim();
    addText(reg, cells);
    addLinks(reg, cells);
    addRefs(reg, ids, cells);
  }

  function take(line: string): void {
    lineNo++;
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!layout) layout = readHeader(text);
    else if (text) addRow(text, layout);
  }

  function decode(slice: Uint8Array): void {
    const lines = (rest + decoder.decode(slice, { stream: true })).split("\n");
    rest = lines.pop() as string;
    for (const line of lines) take(line);
  }

  function complete(): void {
    // every line of the file ends in a newline: a last one without it was cut
    if (rest + decoder.decode() !== "") throw refuse(layout ? "the file is cut off inside its last line" : "no column REGISTRATIENUMMER");
    if (!layout) throw refuse("the file is empty");
    const rows = reg.nummer.length;
    if (reg.overgeslagen > (rows + reg.overgeslagen) * MAX_BAD_SHARE) throw refuse(`${reg.overgeslagen} unreadable lines, the first: ${badLine}`);
    if (rows < minRows) throw refuse(`only ${rows} rows, expected at least ${minRows}`);
  }

  return {
    push(chunk) {
      try {
        for (let at = 0; at < chunk.length && failed === undefined; at += SLICE_BYTES) decode(chunk.subarray(at, at + SLICE_BYTES));
      } catch (e) {
        failed = e;
      }
      return failed !== undefined;
    },
    finish(meta) {
      if (failed !== undefined) throw failed;
      complete();
      for (const n of names) reg.dict[n] = [...ids[n].keys()];
      sortByName(reg);
      reg.rijen = reg.nummer.length;
      // without this the reading garbage is still there while the cache turns the register into JSON and compresses it
      collectGarbage();
      return Object.assign(reg, meta);
    },
  };
}
