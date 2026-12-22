/** Tool definitions for officiële bekendmakingen: names, descriptions and input schemas (what the model sees). Caveats live in the bekendmakingen skill. */
import { Schema } from "effect";
import { intDefault, optBool, optInt, optOneOf, optStr, str, type StrOptions } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { isDay } from "../../lib/dates.ts";
import { BLAD_VALUES, GROUP_VALUES, ORGANISATIETYPES } from "./cql.ts";
import { MAX_TOP, searchRun } from "./search.ts";
import { ID_PATTERN, readPublication } from "./text.ts";

const DAY: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "expected YYYY-MM-DD", refine: { test: isDay, message: "not a real calendar date" }, trim: true };

const searchParameters = Schema.Struct({
  zoek: optStr('Words and/or "quoted phrases"; all must occur', { trim: true, min: 1 }),
  alleenTitel: optBool("Match zoek in the title only (needs zoek)"),
  blad: optOneOf("Publication; default all seven", BLAD_VALUES),
  organisatie: optStr("Gemeente, provincie, waterschap or ministerie: 'Utrecht', 'Den Haag', 'provincie Utrecht'", { trim: true, min: 1 }),
  organisatietype: optOneOf("Separates gemeente Utrecht from provincie Utrecht", ORGANISATIETYPES),
  soort: optStr("Rubriek: omgevingsvergunning, evenementenvergunning, verkeersbesluit, verordening, …", { trim: true, min: 1 }),
  activiteit: optStr("Vergunning activity: bouwen, kappen, slopen, milieu, …", { trim: true, min: 1 }),
  van: optStr("From date, YYYY-MM-DD", DAY),
  tot: optStr("Until date, YYYY-MM-DD, inclusive", DAY),
  bij: optStr("Address, postcode or 'lat,lon': publications at that place", { trim: true, min: 2 }),
  straalM: intDefault("Metres around bij (only with bij)", 500, { min: 50, max: 5000 }),
  groepeerOp: optOneOf("Counts per value instead of items (limit, start, relevantie ignored)", GROUP_VALUES),
  top: intDefault("Groups with groepeerOp", 20, { min: 1, max: MAX_TOP }),
  limit: intDefault("Items per page", 20, { min: 1, max: 100 }),
  start: optInt("1-based first hit, for paging", { min: 1, max: 9999 }),
  relevantie: optBool("Order by relevance, not newest first"),
});

export const searchTool = defineTool({
  name: "bekendmakingen_search",
  title: "Search officiële bekendmakingen",
  description:
    "Search officiële bekendmakingen: permits (omgevingsvergunning, evenement), verkeersbesluiten, verordeningen, regelingen in the seven " +
    "bladen: Gemeenteblad, Staatscourant, …. Newest first. Read a hit: bekendmakingen_text. bij: publications at an " +
    "address (partial coverage). groepeerOp: counts. alleenTitel: known title. Max 10 000 hits; no notices about private persons. " +
    "Kamerstukken: tk_fulltext_search.",
  parameters: searchParameters,
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => searchRun(input),
});

export const textTool = defineTool({
  name: "bekendmakingen_text",
  title: "Read a publication's text",
  description: "Text of one publication by id from bekendmakingen_search (gmb-, prb-, wsb-, bgr-, stcrt-, stb-, trb-). Cut text: continue at offset = volgende. Without XML text it gives the PDF/HTML link. kst-/h- ids: tk_text.",
  parameters: Schema.Struct({
    id: str("Publication id, e.g. gmb-2026-594713", { trim: true, pattern: ID_PATTERN, message: "expected an id like gmb-2026-594713 (gmb, prb, wsb, bgr, stcrt, stb, trb); kst-/h-/ah- ids: use tk_text" }),
    max: intDefault("Characters returned", 8_000, { min: 500, max: 50_000 }),
    offset: optInt("Start at a previous `volgende`", { min: 0 }),
  }),
  readOnly: true,
  positional: ["id"],
  handler: (input) => readPublication(input.id, input.max, input.offset),
});
