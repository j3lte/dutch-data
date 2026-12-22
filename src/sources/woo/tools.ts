/** Tool definitions for open.overheid.nl: names, descriptions and input schemas (what the model sees). Recipes live in the woo skill. */
import { Schema } from "effect";
import { intDefault, optInt, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { isDay } from "../../lib/dates.ts";
import { documentRun } from "./document.ts";
import { DEFAULT_TOP, searchRun } from "./search.ts";

function day(description: string) {
  return optStr(description, { trim: true, refine: { test: isDay, message: "use a real date as YYYY-MM-DD" } });
}

const searchTool = defineTool({
  name: "woo_search",
  title: "Search published government documents (Woo)",
  description:
    "Documents government bodies published on open.overheid.nl: Woo decisions, reports, advice, letters, also parliamentary papers " +
    "and gazettes (prefer tk_*, wetten_*, bekendmakingen_* for those). zoek needs all words; no phrases. groepeerOp: counts per " +
    "value instead of rows. Cite id and link. Text: woo_document.",
  parameters: Schema.Struct({
    zoek: optStr("Words, all must occur; word* for prefixes", { trim: true, min: 1 }),
    organisatie: optStr("Publisher: 'gemeente Utrecht', 'Rijkswaterstaat', 'BZK'", { trim: true, min: 1 }),
    categorie: optStr("Woo category: convenanten, onderzoeksrapporten, adviezen, beschikkingen, … (Woo decisions: use soort)", { trim: true, min: 1 }),
    soort: optStr("Document type: Woo-besluit, Kamerbrief, beslisnota, rapport, …", { trim: true, min: 1 }),
    thema: optStr("Theme: energie, verkeer, zorg en gezondheid, …", { trim: true, min: 1 }),
    van: day("Published from, YYYY-MM-DD"),
    tot: day("Published up to, YYYY-MM-DD"),
    sorteer: optOneOf("Default: relevantie with zoek, else nieuw", ["relevantie", "nieuw"]),
    groepeerOp: optOneOf("Counts per value of this field", ["organisatie", "categorie", "soort", "thema"]),
    top: optInt(`Values with groepeerOp (default ${DEFAULT_TOP})`, { min: 1, max: 700 }),
    limit: intDefault("Rows", 20, { min: 1, max: 50 }),
    offset: optInt("Skip this many rows: use `volgende`", { min: 0, max: 1_000_000 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => searchRun(input),
});

const documentTool = defineTool({
  name: "woo_document",
  title: "Read a published government document",
  description:
    "One document from open.overheid.nl: metadata, files and the PDF's text in windows (offset = volgende), or with zoek the " +
    "passages holding the words. Scans have no text.",
  parameters: Schema.Struct({
    id: str("Id or open.overheid.nl/documenten/… link from woo_search", { trim: true, min: 1 }),
    max: intDefault("Characters of text to return", 8000, { min: 500, max: 50000 }),
    offset: optInt("Start of the text window: `volgende` or a treffers offset", { min: 0 }),
    zoek: optStr("Words (all must occur): lists the passages", { trim: true, min: 2 }),
    bestand: optInt("File number when there are several", { min: 1 }),
  }),
  readOnly: true,
  positional: ["id"],
  deadlineSeconds: 180,
  handler: (input) => documentRun(input),
});

export const tools: ToolDef[] = [searchTool, documentTool];
