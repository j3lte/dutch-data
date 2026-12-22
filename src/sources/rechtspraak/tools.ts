/**
 * Tool definitions for Open Data van de Rechtspraak (data.rechtspraak.nl) and Open Rechtspraak (judges): names,
 * descriptions and input schemas, which are what the model sees. The handlers are in handlers.ts.
 */
import { Schema } from "effect";
import { boolDefault, int, intDefault, oneOf, optInt, optOneOf, optStr, optStrList, str, strList } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { DOC_MAX, ORS_PAGE_MAX, PAGE_MAX, SCAN_MAX } from "./client.ts";
import { DELEN } from "./document.ts";
import { GROUP_BY } from "./groups.ts";
import { countRulings, findJudges, followChain, info, judgeRulings, LISTS, rawXml, readRulings, searchRulings, valueList } from "./handlers.ts";

// ---------- shared input fields ----------

// Court codes, groups, the 2013 merger, area quirks and paging limits are in skills/rechtspraak (SKILL.md, references/api.md).
const PAGE_OFFSET = "Pass `volgende` to continue.";
const PHRASES = "Words or phrases joined by |, no regex";

const filterFields = {
  court: optStrList("Court(s), OR: code (HR, RBAMS), name, place or group (rechtbanken, tucht).", { item: { min: 1 } }),
  area: optStrList("Legal area(s), OR; main areas include sub-areas.", { item: { min: 1 } }),
  type: optOneOf("conclusie = A-G opinion (HR becomes PHR).", ["uitspraak", "conclusie"]),
  date: optStr("Decision date: 2024, 2024-03-15, a..b or 2024.."),
  modified: optStr("Modified since (2026-12-01) or a..b."),
  ljn: optStr("Old LJN (AA1005); add includeWithoutText."),
  includeWithoutText: boolDefault("Also ECLIs without text (tuchtrecht, old).", false),
};

const eclisField = strList("ECLI(s), e.g. ECLI:NL:HR:2024:1000; max 50.", { min: 1, item: { min: 1 } });

// ---------- search ----------

const searchTool = defineTool({
  name: "rechtspraak_search",
  title: "Search Dutch court rulings",
  description:
    "Find published Dutch court rulings by court, area, date, type, modified date or LJN; newest-modified first. " +
    "No full-text, party or judge filter: narrow, then summaryRegex scans summaries. Counts: rechtspraak_count. " +
    "Places and court groups include courts abolished in 2013. " +
    "Returns totaal, volgende, filters (check them), uitspraken.",
  parameters: Schema.Struct({
    ...filterFields,
    summaryRegex: optStr(`${PHRASES}; scans summaries of scanPages x 1000 hits.`),
    limit: intDefault("Hits to return.", 20, { min: 1, max: PAGE_MAX * SCAN_MAX }),
    offset: intDefault(PAGE_OFFSET, 0, { min: 0 }),
    oldestFirst: boolDefault("Oldest-modified first.", false),
    scanPages: optInt("Pages of 1000 to scan (default 3).", { min: 1, max: SCAN_MAX }),
    withMetadata: boolDefault("Add areas, procedures, relaties (+1 request per hit).", false),
  }),
  readOnly: true,
  handler(input) {
    return searchRulings(input);
  },
});

// ---------- count ----------

const countTool = defineTool({
  name: "rechtspraak_count",
  title: "Count Dutch court rulings",
  description:
    "Count rulings for rechtspraak_search's filters, optionally per group (max 60). " +
    "A place or court group also counts courts abolished in 2013 if date reaches back or is absent. " +
    "Published rulings, not caseload; area groups overlap. Returns totaal or groepen.",
  parameters: Schema.Struct({
    ...filterFields,
    groupBy: optOneOf("year (last 10) / month (this year), within date; area/subarea/court split the given area/court.", GROUP_BY),
  }),
  readOnly: true,
  handler(input) {
    return countRulings(input);
  },
});

// ---------- ruling ----------

const rulingTool = defineTool({
  name: "rechtspraak_ruling",
  title: "Read a Dutch court ruling",
  description:
    "Read rulings by ECLI: metadata (instantie, datum, relaties, verwijzingen, url), samenvatting and text cut at chars; " +
    "part or match narrow it ('gewezen door' names the judges). Unknown ECLI: {ecli, fout}.",
  parameters: Schema.Struct({
    ecli: eclisField,
    metaOnly: boolDefault("Metadata and summary only.", false),
    chars: intDefault("Text characters; 0 = all.", 8000, { min: 0 }),
    match: optStr(`${PHRASES}: only matching paragraphs.`),
    part: optOneOf("Only this part (old rulings: often none).", DELEN),
  }),
  positional: ["ecli"],
  readOnly: true,
  handler(input) {
    return readRulings(input);
  },
});

// ---------- chain ----------

const chainTool = defineTool({
  name: "rechtspraak_chain",
  title: "Follow a ruling's appeal chain",
  description:
    "Follow a ruling's appeal relations (hoger beroep, A-G conclusie, cassatie; both ways): " +
    "each linked ruling's metadata, oldest first, 1 request each. Many rulings have none.",
  parameters: Schema.Struct({
    ecli: str("Starting ECLI.", { min: 1 }),
    max: intDefault("Rulings to fetch.", 15, { min: 1, max: DOC_MAX }),
  }),
  positional: ["ecli"],
  readOnly: true,
  handler(input) {
    return followChain(input);
  },
});

// ---------- judges ----------

const judgesTool = defineTool({
  name: "rechtspraak_judges",
  title: "Find Dutch judges",
  description:
    "Find judges by name in Open Rechtspraak (third party, lags months): functies, nevenfuncties, vertrokken. " +
    "Public by law: report factually. Rulings: rechtspraak_judge_rulings.",
  parameters: Schema.Struct({
    name: str("Name, initials help ('V. van den Brink'); % = wildcard. Not 'Brink, V.'.", { min: 1 }),
    includeFormer: boolDefault("Also former judges.", false),
    limit: intDefault("Judges to return.", 20, { min: 1, max: ORS_PAGE_MAX }),
    offset: intDefault(PAGE_OFFSET, 0, { min: 0 }),
  }),
  positional: ["name"],
  readOnly: true,
  handler(input) {
    return findJudges(input);
  },
});

const judgeRulingsTool = defineTool({
  name: "rechtspraak_judge_rulings",
  title: "Rulings linked to a judge",
  description:
    "Rulings Open Rechtspraak links to one judge, newest registered first, not strictly by datum. " +
    "Links lag months, totaal is not caseload: confirm in the text (rechtspraak_ruling match 'gewezen door') before attributing.",
  parameters: Schema.Struct({
    judge: str("Name of one judge, or its id.", { min: 1 }),
    limit: intDefault("Rulings to return.", 20, { min: 1, max: ORS_PAGE_MAX * SCAN_MAX }),
    offset: intDefault(PAGE_OFFSET, 0, { min: 0 }),
  }),
  positional: ["judge"],
  readOnly: true,
  handler(input) {
    return judgeRulings(input);
  },
});

// ---------- value lists, info, raw ----------

const valuesTool = defineTool({
  name: "rechtspraak_values",
  title: "Rechtspraak value lists",
  description:
    "Value lists: courts (afkorting = ECLI code), areas (4 main + 28 sub), procedures (not a filter), relation types. " +
    "For a court code or exact area name.",
  parameters: Schema.Struct({
    list: oneOf("Which list.", LISTS),
    filter: optStr("Substring on any field."),
    includeHistorical: boolDefault("courts: also abolished ones.", false),
  }),
  positional: ["list", "filter"],
  readOnly: true,
  handler(input) {
    return valueList(input);
  },
});

const infoTool = defineTool({
  name: "rechtspraak_info",
  title: "Rechtspraak open data: totals and limits",
  description:
    "Live totals, filters, gaps and usage limits of the Rechtspraak open data (no bulk downloads).",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler() {
    return info();
  },
});

const rawTool = defineTool({
  name: "rechtspraak_raw",
  raw: true,
  title: "Raw XML from data.rechtspraak.nl",
  description:
    "Raw data.rechtspraak.nl XML for fields the other tools don't expose (skill: schema reference). Returns {url, tekens, xml}.",
  parameters: Schema.Struct({
    path: str("Path + query on data.rechtspraak.nl, e.g. 'uitspraken/content?id=<ECLI>&return=META'. Set max= on searches.", { min: 1 }),
    chars: intDefault("Characters; 0 = all (~250 KB cap).", 20_000, { min: 0 }),
  }),
  positional: ["path"],
  readOnly: true,
  // `path` keeps the 2 000 default on purpose: data.rechtspraak.nl answered a 2 060-character URL and 404s at 2 260
  // (probed 2026-12), so a higher cap would buy nothing
  handler(input) {
    return rawXml(input);
  },
});

export const tools: readonly ToolDef[] = [searchTool, countTool, rulingTool, chainTool, judgesTool, judgeRulingsTool, valuesTool, infoTool, rawTool];
