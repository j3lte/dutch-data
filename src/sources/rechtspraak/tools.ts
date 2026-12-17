/**
 * Tool definitions for Open Data van de Rechtspraak (data.rechtspraak.nl) and Open Rechtspraak (judges): names,
 * descriptions and input schemas, which are what the model sees. The handlers are in handlers.ts.
 */
import { z } from "zod";
import { defineTool } from "../types.ts";
import { DOC_MAX, ORS_PAGE_MAX, PAGE_MAX, SCAN_MAX } from "./client.ts";
import { DELEN } from "./document.ts";
import { GROUP_BY } from "./groups.ts";
import { countRulings, findJudges, followChain, info, judgeRulings, LISTS, rawXml, readRulings, searchRulings, valueList } from "./handlers.ts";

// ---------- shared input fields ----------

// Court codes, groups, the 2013 merger, area quirks and paging limits are in skills/rechtspraak (SKILL.md, references/api.md).
const PAGE_OFFSET = "Pass `volgende` to continue.";
const PHRASES = "Words or phrases joined by |, no regex";

const filterFields = {
  court: z
    .array(z.string().min(1))
    .optional()
    .describe("Court(s), OR: code (HR, RBAMS), name, place or group (rechtbanken, tucht)."),
  area: z
    .array(z.string().min(1))
    .optional()
    .describe("Legal area(s), OR; main areas include sub-areas."),
  type: z
    .enum(["uitspraak", "conclusie"])
    .optional()
    .describe("conclusie = A-G opinion (HR becomes PHR)."),
  date: z
    .string()
    .optional()
    .describe("Decision date: 2024, 2024-03-15, a..b or 2024.."),
  modified: z
    .string()
    .optional()
    .describe("Modified since (2026-12-01) or a..b."),
  ljn: z.string().optional().describe("Old LJN (AA1005); add includeWithoutText."),
  includeWithoutText: z
    .boolean()
    .default(false)
    .describe("Also ECLIs without text (tuchtrecht, old)."),
};

const eclisField = z
  .array(z.string().min(1))
  .min(1)
  .describe("ECLI(s), e.g. ECLI:NL:HR:2024:1000; max 50.");

// ---------- search ----------

const searchTool = defineTool({
  name: "rechtspraak_search",
  title: "Search Dutch court rulings",
  description:
    "Find published Dutch court rulings by court, area, date, type, modified date or LJN; newest-modified first. " +
    "No full-text, party or judge filter: narrow, then summaryRegex scans summaries. Counts: rechtspraak_count. " +
    "Returns totaal, volgende, filters (check them), uitspraken.",
  inputSchema: z.object({
    ...filterFields,
    summaryRegex: z
      .string()
      .optional()
      .describe(`${PHRASES}; scans summaries of scanPages x 1000 hits.`),
    limit: z
      .number()
      .int()
      .min(1)
      .max(PAGE_MAX * SCAN_MAX)
      .default(20)
      .describe("Hits to return."),
    offset: z.number().int().min(0).default(0).describe(PAGE_OFFSET),
    oldestFirst: z.boolean().default(false).describe("Oldest-modified first."),
    scanPages: z.number().int().min(1).max(SCAN_MAX).optional().describe("Pages of 1000 to scan (default 3)."),
    withMetadata: z
      .boolean()
      .default(false)
      .describe("Add areas, procedures, relaties (+1 request per hit)."),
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
    "Count rulings for rechtspraak_search's filters, optionally per group (1 request each, max 60). " +
    "Published rulings, not caseload; area groups overlap. Returns totaal or groepen.",
  inputSchema: z.object({
    ...filterFields,
    groupBy: z
      .enum(GROUP_BY)
      .optional()
      .describe("year (last 10) / month (this year), within date; area/subarea/court split the given area/court."),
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
  inputSchema: z.object({
    ecli: eclisField,
    metaOnly: z.boolean().default(false).describe("Metadata and summary only."),
    chars: z
      .number()
      .int()
      .min(0)
      .default(8000)
      .describe("Text characters; 0 = all."),
    match: z
      .string()
      .optional()
      .describe(`${PHRASES}: only matching paragraphs.`),
    part: z
      .enum(DELEN)
      .optional()
      .describe("Only this part (old rulings: often none)."),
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
  inputSchema: z.object({
    ecli: z.string().min(1).describe("Starting ECLI."),
    max: z.number().int().min(1).max(DOC_MAX).default(15).describe("Rulings to fetch."),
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
  inputSchema: z.object({
    name: z
      .string()
      .min(1)
      .describe("Name, initials help ('V. van den Brink'); % = wildcard. Not 'Brink, V.'."),
    includeFormer: z.boolean().default(false).describe("Also former judges."),
    limit: z.number().int().min(1).max(ORS_PAGE_MAX).default(20).describe("Judges to return."),
    offset: z.number().int().min(0).default(0).describe(PAGE_OFFSET),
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
  inputSchema: z.object({
    judge: z
      .string()
      .min(1)
      .describe("Name of one judge, or its id."),
    limit: z.number().int().min(1).max(ORS_PAGE_MAX * SCAN_MAX).default(20).describe("Rulings to return."),
    offset: z.number().int().min(0).default(0).describe(PAGE_OFFSET),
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
  inputSchema: z.object({
    list: z.enum(LISTS).describe("Which list."),
    filter: z.string().optional().describe("Substring on any field."),
    includeHistorical: z.boolean().default(false).describe("courts: also abolished ones."),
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
  inputSchema: z.object({}),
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
  inputSchema: z.object({
    path: z
      .string()
      .min(1)
      .describe("Path + query on data.rechtspraak.nl, e.g. 'uitspraken/content?id=<ECLI>&return=META'. Set max= on searches."),
    chars: z
      .number()
      .int()
      .min(0)
      .default(20_000)
      .describe("Characters; 0 = all (~250 KB cap)."),
  }),
  positional: ["path"],
  readOnly: true,
  handler(input) {
    return rawXml(input);
  },
});

export const tools = [searchTool, countTool, rulingTool, chainTool, judgesTool, judgeRulingsTool, valuesTool, infoTool, rawTool];
