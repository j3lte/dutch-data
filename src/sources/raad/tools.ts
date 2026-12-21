/** Tool definitions for raad: names, descriptions and input schemas (what the model sees). Recipes and caveats live in the raadsinformatie skill. */
import { Schema } from "effect";
import { intDefault, oneOfDefault, optInt, optOneOf, optStr, type StrOptions } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { isDay } from "../../lib/dates.ts";
import { searchRun, SOORTEN, SORTEER } from "./search.ts";
import { sourcesRun, STATUS_GROUPS, TYPES } from "./sources.ts";

const DAY: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}$/, message: "expected YYYY-MM-DD", refine: { test: isDay, message: "not a real calendar date" }, trim: true };

export const searchTool = defineTool({
  name: "raad_search",
  title: "Search council documents",
  description:
    "Search documents of gemeenteraden, Provinciale Staten and waterschappen (OpenBesluitvorming): agendas, raadsvoorstellen, moties, " +
    "minutes, what was said. Newest first; read a hit: raad_document. organisatie names one council (not every council takes part; " +
    "its import status is in the answer). datum = the meeting where it was (last) discussed, not when written. totaal is an estimate " +
    "and only the newest hits are reachable: narrow with van/tot; 'which councils discussed X' is a sample, not a list. " +
    "Published raadsbesluiten/verordeningen: bekendmakingen_search; national parliament: tk_*.",
  parameters: Schema.Struct({
    zoek: optStr('Words (all must occur) or a "quoted phrase" of at most 5 words (slower, costs more); no ~N', { trim: true, min: 1 }),
    organisatie: optStr("One council: 'Utrecht', 'provincie Utrecht', 'waterschap Limburg', 'GM0344'", { trim: true, min: 1 }),
    soort: optOneOf("opname: what was said (hits are meetings); motie: only councils that register moties", SOORTEN),
    van: optStr("From date, YYYY-MM-DD; undated items are left out", DAY),
    tot: optStr("Until date, YYYY-MM-DD, inclusive", DAY),
    sorteer: oneOfDefault("relevantie reorders only the reachable hits", SORTEER, "nieuw"),
    limit: intDefault("Hits per page", 20, { min: 1, max: 100 }),
    offset: optInt("Skip this many hits: use `volgende`", { min: 0 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => searchRun(input),
});

export const sourcesTool = defineTool({
  name: "raad_sources",
  title: "Councils in OpenBesluitvorming",
  description:
    "Which councils take part in OpenBesluitvorming, since when (vanaf), their newest meeting held and how current the import is " +
    "(status). Check it before concluding nothing was decided. organisatie matches a name or GM code. Not what was decided: raad_search.",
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
