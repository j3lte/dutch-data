/**
 * Tool definitions for the Basiswettenbestand: names, descriptions and input schemas, which are what the model sees.
 * Handlers: search.ts (wetten_search, wetten_raw) and text.ts (wetten_text). Recipes and caveats live in the skill.
 */
import { Schema } from "effect";
import { intDefault, optStr, str, type StrOptions } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { isDay } from "../../lib/dates.ts";
import { rawSru, searchLaws, SRU_INDEXES } from "./search.ts";
import { readLaw } from "./text.ts";

const DAY: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "expected YYYY-MM-DD", refine: { test: isDay, message: "not a real calendar date" } };
const peildatum = optStr("Date the law is read as in force, YYYY-MM-DD; default today.", DAY);

const searchTool = defineTool({
  name: "wetten_search",
  title: "Find Dutch laws and regulations",
  description:
    "Find Dutch national laws and regulations (BWB) in force on a date by name, afkorting or subject; ranked from the local " +
    "index, live SRU while it builds. Returns regelingen (bwb_id, url) and in_tekst hits from laws read before. Read: wetten_text.",
  parameters: Schema.Struct({
    query: str("Words of the name, afkorting or subject, e.g. 'kinderopvang', 'Awb'.", { trim: true, min: 2 }),
    type: optStr("Type: wet, AMvB, ministeriele-regeling, KB, rijkswet, beleidsregel, ..."),
    rechtsgebied: optStr("Legal area, e.g. 'Bestuursrecht'."),
    peildatum,
    max: intDefault("Regelingen to return.", 10, { min: 1, max: 50 }),
  }),
  positional: ["query"],
  readOnly: true,
  handler(input) {
    return searchLaws(input);
  },
});

const textTool = defineTool({
  name: "wetten_text",
  title: "Read a Dutch law",
  description:
    "Read a Dutch law as in force on a date: one artikel (lid, sub) or bijlage, those matching zoekterm, or the table of contents. " +
    "Per artikel status, in force since, changed by, JCI url fixed to the version read. Cite it with versie and " +
    "opgehaald_op (when last checked at the source). Ambiguous wet: kandidaten; missing artikel: suggesties.",
  parameters: Schema.Struct({
    wet: str("BWB id, Juriconnect id (jci1.3:c:BWBR...&artikel=...; its g and z dates are kept), name or afkorting (Awb, Sr, 'BW boek 6').", { trim: true, min: 1 }),
    artikel: optStr("Artikel or bijlage, e.g. '3:4', '6:162 lid 2 sub b', '1a', 'Lijst I'.", { trim: true }),
    zoekterm: optStr("Words every returned artikel contains.", { trim: true, min: 2 }),
    peildatum,
    chars: intDefault("Text characters.", 4000, { min: 100, max: 20_000 }),
    offset: intDefault("Start in the artikel: a volgende.", 0, { min: 0 }),
  }),
  positional: ["wet", "artikel"],
  readOnly: true,
  deadlineSeconds: 180,
  handler(input) {
    return readLaw(input);
  },
});

const rawTool = defineTool({
  name: "wetten_raw",
  raw: true,
  title: "Raw BWB SRU search",
  description: `BWB SRU (zoekservice.overheid.nl) CQL passthrough, records parsed, for queries wetten_search can't express. ${SRU_INDEXES}`,
  parameters: Schema.Struct({
    query: str("CQL query.", { min: 1 }),
    start: intDefault("First record (1-based); pass volgende to continue.", 1, { min: 1 }),
    max: intDefault("Records to return.", 10, { min: 1, max: 100 }),
  }),
  positional: ["query"],
  readOnly: true,
  // the SRU answered a ~7 500-character CQL query and refused (400) one of ~8 000 (probed 2026-12-18); 4 000 leaves
  // room for URL encoding of quotes and spaces
  argLimits: { query: 4000 },
  handler(input) {
    return rawSru(input);
  },
});

export const tools: readonly ToolDef[] = [searchTool, textTool, rawTool];
