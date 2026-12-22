/** Tool definitions for raad: names, descriptions and input schemas (what the model sees). Recipes and caveats live in the raadsinformatie skill. */
import { Schema } from "effect";
import { intDefault, oneOfDefault, optBool, optInt, optOneOf, optStr, str, type StrOptions } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { isDay } from "../../lib/dates.ts";
import { documentRun } from "./document.ts";
import { searchRun, SOORTEN, SORTEER } from "./search.ts";
import { sourcesRun, STATUS_GROUPS, TYPES } from "./sources.ts";

const DAY: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "expected YYYY-MM-DD", refine: { test: isDay, message: "not a real calendar date" }, trim: true };

export const searchTool = defineTool({
  name: "raad_search",
  title: "Search council documents",
  description:
    "Search documents of gemeenteraden, Provinciale Staten and waterschappen (OpenBesluitvorming): agendas, raadsvoorstellen, moties, " +
    "minutes, what was said. Newest first; read a hit: raad_document. organisatie names one council (not every council takes part; " +
    "its import status is in the answer). datum = the meeting where it was (last) discussed, not when written. totaal is an estimate; " +
    "follow volgende while meer is true, slice long lists with van/tot. 'Which councils discussed X' gives a sample, not a list. " +
    "Published raadsbesluiten/verordeningen: bekendmakingen_search; national parliament: tk_*.",
  parameters: Schema.Struct({
    zoek: optStr('Words (all must occur) or a "quoted phrase" of at most 5 words (slower, costs more); no ~N', { trim: true, min: 1 }),
    organisatie: optStr("One council: 'Utrecht', 'provincie Utrecht', 'waterschap Limburg', 'GM0344'", { trim: true, min: 1 }),
    soort: optOneOf("opname: what was said (hits are meetings), needs organisatie or a short period; motie: only councils that register moties", SOORTEN),
    van: optStr("From date, YYYY-MM-DD; undated items are left out", DAY),
    tot: optStr("Until date, YYYY-MM-DD, inclusive", DAY),
    sorteer: oneOfDefault("relevantie: best match first", SORTEER, "nieuw"),
    limit: intDefault("Hits per page", 20, { min: 1, max: 100 }),
    offset: optInt("Skip this many hits: use `volgende`", { min: 0 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => searchRun(input),
});

const ID = /^(meeting|document|motion|recording):[a-z0-9_]+:[a-z]+:[a-z0-9_-]+:\S+$/;

export const documentTool = defineTool({
  name: "raad_document",
  title: "Read a council document, motion or meeting",
  description:
    "Read one item from raad_search by its id: a document's text (paged: offset = volgende), a motion's outcome and votes per fractie " +
    "(perLid: every member), or a meeting's agenda, moties and recordings. zoek finds the passages in a text, or the moment a word " +
    "was said in a transcript (speech recognition, no speaker names). Meetings: use the meeting id.",
  parameters: Schema.Struct({
    id: str("Item id from raad_search, e.g. document:ibabs:gemeente:utrecht:<uuid>", { trim: true, pattern: ID, message: "expected a meeting, document, motion or recording id from raad_search (agenda_item ids are not served: use the meeting id)" }),
    max: intDefault("Characters of text to return", 8000, { min: 500, max: 50000 }),
    offset: optInt("Start of the text window: `volgende` or a treffers offset", { min: 0 }),
    zoek: optStr("Words: passages of a text holding all of them, or moments in a meeting's transcripts (close together, else any)", { trim: true, min: 2 }),
    perLid: optBool("Motion: also every member's vote"),
  }),
  readOnly: true,
  positional: ["id"],
  handler: (input) => documentRun(input),
});

export const sourcesTool = defineTool({
  name: "raad_sources",
  title: "Councils in OpenBesluitvorming",
  description:
    "Which councils take part in OpenBesluitvorming, since when (vanaf), their newest meeting held and how current the import is " +
    "(status). For questions about coverage; not a first step for what a council discussed or decided: raad_search finds the council " +
    "itself and reports its status. organisatie matches a name or GM code.",
  parameters: Schema.Struct({
    organisatie: optStr("Part of a name, or a GM code: 'Groningen', 'GM0363'", { trim: true, min: 1 }),
    type: optOneOf("Kind of council", TYPES),
    status: optOneOf("actueel: importing; achter: stale or failing; gestopt: no longer imported or merged", STATUS_GROUPS),
    limit: intDefault("Councils to list", 50, { min: 1, max: 400 }),
  }),
  readOnly: true,
  positional: ["organisatie"],
  handler: (input) => sourcesRun(input),
});
