/**
 * Tool handlers for rechtspraak (definitions and input schemas: tools.ts). Each orchestrates: resolve the input,
 * build the query, fetch, shape the output. Output keys are Dutch, like the service's own vocabulary.
 */
import { ToolInputError } from "../../errors.ts";
import { pool } from "../../lib/concurrency.ts";
import { today } from "../../lib/dates.ts";
import { boundText, fittingRows, MAX_OUTPUT_BYTES, uniformRows } from "../../lib/output.ts";
import { normQuotes } from "../../lib/text.ts";
import { appealChain } from "./chain.ts";
import { BASE, CONCURRENCY, DOC_MAX, getXml, PAGE_MAX, REQUESTS_PER_SECOND, SCAN_MAX } from "./client.ts";
import { findDoc, normEcli, type Deel, type Doc } from "./document.ts";
import { buildFilters, withoutTextNote, type FilterInput, type Filters } from "./filters.ts";
import { groups, MAX_GROUPS, type GroupBy } from "./groups.ts";
import { isJudgeId, rechterUitspraken, resolveJudge, zoekRechters } from "./judges.ts";
import { actief, instanties, procedures, rechtsgebieden, relaties } from "./lists.ts";
import { boundRulings, eclis, rulingView, type RulingOptions } from "./ruling-view.ts";
import { count, searchMany, type Hit, type ScanResult } from "./search.ts";
import { noRegexNote, phraseRegex } from "./text.ts";

const JUDGE_SOURCE = "openrechtspraak.nl (Open State Foundation), gescrapet uit het rechtersregister van de Rechtspraak";

type Row = Hit | Record<string, unknown>;

// ---------- search ----------

export interface SearchInput extends FilterInput {
  summaryRegex?: string | undefined;
  limit: number;
  offset: number;
  scanPages?: number | undefined;
  withMetadata: boolean;
}

/** Pages to scan: scanPages, else 3 with a phrase filter (it scans client-side) and SCAN_MAX without. */
function scanOptions(input: SearchInput, re: RegExp | undefined): { from: number; re?: RegExp; pages: number } {
  return { from: input.offset, ...(re ? { re } : {}), pages: input.scanPages ?? (re ? 3 : SCAN_MAX) };
}

/** The extra metadata of withMetadata: from the document, not the feed. */
function short(d: Doc): Record<string, unknown> {
  const vind = d.vindplaatsen.filter((v) => v !== "Rechtspraak.nl");
  return {
    rechtsgebieden: d.rechtsgebieden,
    procedures: d.procedures,
    zittingsplaats: d.zittingsplaats,
    publicatiedatum: d.publicatiedatum,
    relaties: d.relaties.length ? d.relaties.map((r) => r.label) : undefined,
    vindplaatsen: vind.length ? vind : undefined,
  };
}

/** One return=META request per hit; an unknown document (404) keeps the hit as it is. */
function withMetadata(hits: Hit[]): Promise<Row[]> {
  return pool(
    hits,
    async (h) => {
      const d = await findDoc(h.ecli, true);
      return d ? { ...h, ...short(d) } : { ...h };
    },
    CONCURRENCY,
  );
}

interface ShownRows {
  rows: Row[];
  volgende?: number | undefined;
  let?: string;
}

/** The rows that fit the output cap, where the next call continues, and why this one stopped early. */
export function fitSearchRows(rows: Row[], r: ScanResult, o: { offset: number; limit: number; filtered: boolean }): ShownRows {
  const fit = fittingRows(rows, MAX_OUTPUT_BYTES);
  if (fit < rows.length) {
    // the rows are in feed order: continue right after the last one shown (with a text filter, after its position)
    const volgende = r.posities ? (r.posities[fit - 1] as number) + 1 : o.offset + fit;
    const note = `Uitvoer ingekort tot ${fit} van ${rows.length} uitspraken (~${MAX_OUTPUT_BYTES / 1000} KB): ga verder met offset ${volgende}, of verklein limit.`;
    return { rows: rows.slice(0, fit), volgende, let: note };
  }
  const shown: ShownRows = { rows, volgende: r.volgende };
  if (o.filtered && r.volgende !== undefined && rows.length < o.limit)
    shown.let = `Tekstfilter is client-side: ${r.gescand} van ${r.totaal} gescand. Verfijn met date/court/area of ga verder met offset ${r.volgende}.`;
  return shown;
}

/** Put `note` in front of the output's `let`. */
function addNote(out: Record<string, unknown>, note: string | undefined): void {
  if (note) out.let = typeof out.let === "string" ? `${note} ${out.let}` : note;
}

export async function searchRulings(input: SearchInput): Promise<Record<string, unknown>> {
  if (input.withMetadata && input.limit > DOC_MAX)
    throw new ToolInputError(`withMetadata fetches one document per hit: limit must be ≤ ${DOC_MAX}`, "Lower limit, or drop withMetadata.");
  const phrase = input.summaryRegex;
  const re = phrase ? phraseRegex(phrase, "summaryRegex") : undefined;
  const f = await buildFilters(input);
  const r = await searchMany(f.zoek, input.limit, scanOptions(input, re));
  const rows = input.withMetadata ? await withMetadata(r.hits) : r.hits;
  const shown = fitSearchRows(rows, r, { offset: input.offset, limit: input.limit, filtered: re !== undefined });
  const out: Record<string, unknown> = { totaal: r.totaal, getoond: shown.rows.length };
  if (re) {
    out.tekstfilter = phrase;
    out.gescand = r.gescand;
  }
  if (shown.volgende !== undefined) out.volgende = shown.volgende;
  out.filters = f.uitleg;
  out.uitspraken = uniformRows(shown.rows);
  Object.assign(out, await withoutTextNote(f, r.totaal));
  if (shown.let) out.let = shown.let;
  if (phrase && !shown.rows.length) addNote(out, noRegexNote(phrase, "summaryRegex"));
  return out;
}

// ---------- count ----------

export interface CountInput extends FilterInput {
  groupBy?: GroupBy | undefined;
}

interface GroupOutput {
  /** Also count the whole filter (one more request); not for court/subarea groups, which need not cover it. */
  total: boolean;
  /** Largest group first; periods stay in time order. */
  byCount: boolean;
  let?: string;
}

const AREA_NOTE = "Een uitspraak kan meerdere rechtsgebieden hebben: groepen tellen niet op tot het totaal.";

const GROUP_OUTPUT: Record<GroupBy, GroupOutput> = {
  year: { total: true, byCount: false },
  month: { total: true, byCount: false },
  type: { total: true, byCount: true },
  area: { total: true, byCount: true, let: AREA_NOTE },
  subarea: { total: false, byCount: true, let: AREA_NOTE },
  court: { total: false, byCount: true },
};

async function groupedCount(per: GroupBy, f: Filters): Promise<Record<string, unknown>> {
  const gs = await groups(per, f);
  if (gs.length > MAX_GROUPS) throw new ToolInputError(`groupBy ${per} gives more than ${MAX_GROUPS} groups`, "Narrow date, court or area.");
  const spec = GROUP_OUTPUT[per];
  const queries = gs.map((g) => g.zoek);
  if (spec.total) queries.push(f.zoek);
  const counts = await pool(queries, count, CONCURRENCY);
  const groepen = gs.map((g, i) => ({ groep: g.label, aantal: counts[i] as number }));
  if (spec.byCount) groepen.sort((a, b) => b.aantal - a.aantal);
  const out: Record<string, unknown> = { per, filters: f.uitleg };
  if (spec.total) out.totaal = counts[gs.length];
  out.groepen = groepen;
  if (spec.let) out.let = spec.let;
  return out;
}

export async function countRulings(input: CountInput): Promise<Record<string, unknown>> {
  const f = await buildFilters(input);
  if (input.groupBy) return groupedCount(input.groupBy, f);
  const totaal = await count(f.zoek);
  return { totaal, filters: f.uitleg, ...(await withoutTextNote(f, totaal)) };
}

// ---------- ruling, chain ----------

export interface RulingInput {
  ecli: string[];
  metaOnly: boolean;
  chars: number;
  match?: string | undefined;
  part?: Deel | undefined;
}

export async function readRulings(input: RulingInput): Promise<unknown> {
  const list = eclis(input.ecli);
  if (list.length > DOC_MAX) throw new ToolInputError(`max ${DOC_MAX} ECLIs per call`);
  const o: RulingOptions = {
    metaOnly: input.metaOnly,
    chars: input.chars,
    part: input.part,
    re: input.match ? phraseRegex(input.match, "match") : undefined,
    noHits: input.match ? noRegexNote(input.match, "match") : undefined,
  };
  const out = await pool(list, (e) => rulingView(e, o), CONCURRENCY);
  boundRulings(out, MAX_OUTPUT_BYTES);
  return out.length === 1 ? out[0] : out;
}

export async function followChain(input: { ecli: string; max: number }): Promise<Record<string, unknown>> {
  const start = normEcli(input.ecli);
  const { documenten, gestopt } = await appealChain(start, input.max);
  return { start, documenten, ...(gestopt ? { let: `gestopt na ${input.max} documenten (max)` } : {}) };
}

// ---------- judges ----------

export interface JudgesInput {
  name: string;
  includeFormer: boolean;
  limit: number;
  offset: number;
}

export async function findJudges(input: JudgesInput): Promise<Record<string, unknown>> {
  const q = input.name.trim();
  if (isJudgeId(q)) throw new ToolInputError("rechtspraak_judges searches by name", "Pass an id to rechtspraak_judge_rulings instead.");
  const r = await zoekRechters(q, { alle: input.includeFormer, max: input.limit, vanaf: input.offset });
  const next = input.offset + r.rechters.length;
  return {
    totaal: r.totaal,
    getoond: r.rechters.length,
    ...(next < r.totaal ? { volgende: next } : {}),
    filters: { naam: q, ookVertrokken: input.includeFormer },
    bron: JUDGE_SOURCE,
    rechters: r.rechters,
  };
}

export interface JudgeRulingsInput {
  judge: string;
  limit: number;
  offset: number;
}

export async function judgeRulings(input: JudgeRulingsInput): Promise<Record<string, unknown>> {
  const j = await resolveJudge(input.judge);
  const u = await rechterUitspraken(j.id, { max: input.limit, vanaf: input.offset });
  let rows = u.uitspraken;
  let volgende = u.volgende;
  let note = "";
  const fit = fittingRows(rows, MAX_OUTPUT_BYTES);
  if (fit < rows.length) {
    volgende = input.offset + fit;
    note = ` Uitvoer ingekort tot ${fit} van ${rows.length} uitspraken (~${MAX_OUTPUT_BYTES / 1000} KB): ga verder met offset ${volgende}.`;
    rows = rows.slice(0, fit);
  }
  return {
    ...(j.naam ? { rechter: j.naam } : {}),
    id: j.id,
    totaal: u.totaal,
    getoond: rows.length,
    ...(volgende !== undefined ? { volgende } : {}),
    bron: JUDGE_SOURCE,
    let: `Koppeling rechter↔uitspraak komt van Open Rechtspraak, niet van de Rechtspraak, en loopt achter: controleer recente uitspraken via rechtspraak_search en rechtspraak_ruling (match: <naam>).${note}`,
    uitspraken: rows,
  };
}

// ---------- value lists, info, raw ----------

export const LISTS = ["courts", "areas", "procedures", "relations"] as const;

export interface ValuesInput {
  list: (typeof LISTS)[number];
  filter?: string | undefined;
  includeHistorical: boolean;
}

/** Case- and accent-insensitive substring test on all fields of a list row; no filter keeps every row. */
export function rowFilter(filter: string | undefined): (row: object) => boolean {
  const q = normQuotes(filter ?? "");
  return function has(row: object): boolean {
    if (!q) return true;
    const parts: string[] = [];
    for (const v of Object.values(row)) if (v !== null && v !== undefined) parts.push(String(v));
    return normQuotes(parts.join(" ")).includes(q);
  };
}

async function courtList(input: ValuesInput, has: (row: object) => boolean): Promise<Record<string, unknown>> {
  const now = today();
  const l = (await instanties()).filter((i) => (input.includeHistorical || actief(i, now)) && has(i));
  return { aantal: l.length, ...(input.includeHistorical ? {} : { let: "alleen huidige instanties; includeHistorical: true voor historische" }), instanties: l };
}

export async function valueList(input: ValuesInput): Promise<unknown> {
  const has = rowFilter(input.filter);
  switch (input.list) {
    case "courts":
      return courtList(input, has);
    case "areas":
      return (await rechtsgebieden()).filter(has);
    case "procedures":
      return (await procedures()).filter(has);
    case "relations":
      return (await relaties()).filter(has);
  }
}

export async function info(): Promise<Record<string, unknown>> {
  const [all, doc, conc] = await Promise.all([count({}), count({ alleenDoc: true }), count({ type: "Conclusie", alleenDoc: true })]);
  return {
    bron: BASE,
    eclis_totaal: all,
    met_tekst: doc,
    conclusies_met_tekst: conc,
    zoekfilters: {
      court: "creator — naam, afkorting/ECLI-code (HR, RBAMS), plaats, of groep (rechtbanken, gerechtshoven, tucht); meerdere = OF",
      area: "subject — hoofdgebied (incl. subgebieden) of subgebied; meerdere = OF",
      type: "uitspraak | conclusie",
      date: "uitspraakdatum: 2024, 2024-03, 2024-03-15, a..b",
      modified: "laatst gewijzigd sinds (of a..b) — voor bijwerken",
      ljn: "oud LJN-nummer → ECLI",
      includeWithoutText: "ook ECLI's zonder tekst op rechtspraak.nl (standaard alleen met tekst)",
      summaryRegex: "woorden of zinnen gescheiden door | (geen regex) op zaaknummer + inhoudsindicatie (client-side, max 3 pagina's van 1000; scanPages tot 5)",
    },
    velden_zoekresultaat: ["ecli", "instantie", "datum", "zaaknummer", "samenvatting (inhoudsindicatie)", "gewijzigd", "url"],
    velden_document: [
      "type",
      "instantie",
      "datum",
      "publicatiedatum",
      "zaaknummers",
      "procedures",
      "rechtsgebieden",
      "zittingsplaats",
      "alias",
      "relaties (eerdere/latere aanleg, conclusie)",
      "vindplaatsen",
      "vervangt/vervangenDoor",
      "verwijzingen (wet: Juriconnect + wetten.overheid.nl-link)",
      "samenvatting",
      "delen (procesverloop/overwegingen/beslissing)",
      "afbeeldingen",
      "tekst",
    ],
    niet_doorzoekbaar: ["volledige tekst", "rechter/raadsheer (wel via rechtspraak_judge_rulings, Open Rechtspraak)", "procedure", "partijen", "wetsartikel"],
    limieten: {
      per_request: `${PAGE_MAX} ECLI's (max), paging met offset`,
      per_aanroep: `${SCAN_MAX} pagina's (${SCAN_MAX * PAGE_MAX} ECLI's) en ${DOC_MAX} documenten — geen bulkdownloads`,
      snelheid: `${REQUESTS_PER_SECOND} requests/s (dienst: max 10/s)`,
      tellen: "rechtspraak_count = 1 request per groep (max=0), geen documenten",
    },
  };
}

const LEADING_SLASHES = /^\/+/;
const RAW_CUT_HINT = "verklein met max= (zoeken), return=META (alleen metadata) of een specifiekere path";

/** The raw XML cut to `chars` (0 = all) and never past MAX_OUTPUT_BYTES, with a note when either cut it. */
function rawText(xml: string, chars: number): { ingekort?: string; xml: string } {
  const byChars = chars > 0 && chars <= MAX_OUTPUT_BYTES;
  const b = boundText(xml, byChars ? chars : MAX_OUTPUT_BYTES);
  if (!b.truncated) return { xml };
  const ingekort = byChars
    ? `eerste ${chars} van ${xml.length} tekens (chars: 0 voor alles)`
    : `eerste ${MAX_OUTPUT_BYTES} van ${xml.length} tekens (uitvoer max ~${MAX_OUTPUT_BYTES / 1000} KB): ${RAW_CUT_HINT}`;
  return { ingekort, xml: b.text };
}

/** A path under data.rechtspraak.nl (leading slashes dropped, so `//host` stays on it); anything else is refused. */
function rawUrl(path: string): URL {
  let url: URL;
  try {
    url = new URL(path.trim().replace(LEADING_SLASHES, ""), `${BASE}/`);
  } catch {
    throw new ToolInputError(`not a valid path: "${path}"`);
  }
  if (url.origin !== BASE) throw new ToolInputError("only paths on data.rechtspraak.nl are allowed", "Pass a relative path like 'uitspraken/zoeken?max=1'.");
  return url;
}

export async function rawXml(input: { path: string; chars: number }): Promise<Record<string, unknown>> {
  const url = rawUrl(input.path);
  const xml = await getXml(url.toString());
  return { url: url.toString(), tekens: xml.length, ...rawText(xml, input.chars) };
}
