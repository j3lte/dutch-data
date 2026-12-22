/** Tool definitions for TenderNed: names, descriptions and input schemas (what the model sees). Recipes live in the tenderned skill. */
import { Schema } from "effect";
import { boolDefault, intDefault, optBool, optOneOf, optStr, optStrList, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { findBuyers } from "./buyers.ts";
import { GROUP_BYS, tnCount } from "./count.ts";
import { tnSearch } from "./search.ts";
import { tnTender } from "./tender.ts";

/** The filter block of tenderned_search and tenderned_count (a lot of the bytes of tools/list: keep each line short). */
const filters = {
  zoek: optStr("Free text, at most 200 characters.", { trim: true }),
  opdrachtgever: optStrList("Buyer names or 32-hex ids, max 5: ['Gemeente Utrecht']. An exact name wins, 'Utrecht' = Gemeente Utrecht; names starting with it (Rijkswaterstaat) count together, others are left out, said in notes; else candidates are listed. Ids: tenderned_buyers.", { max: 5 }),
  soortOpdrachtgever: optStrList("Buyer kind, codes or Dutch labels: ra municipalities, provinces, water boards; cga national government; body-pl public-law body; pub-undert public company; def-cont, spec-rights-entity, eu-ins-bod-ag, org-sub."),
  publicatieType: optStrList("Codes or Dutch labels: MAC consultation, VAK prior notice, AAO tender, REC rectification, AGO award, AAW change. AGO also returns early terminations (VBE), which cannot be filtered alone."),
  procedure: optStrList("OPE open, NOP restricted, CCD dialogue, OMB negotiated, OZB negotiated no call, OHP private, OH open house, INP innovation, CA, APM other multi-stage, APE other one-stage, VUB interest call."),
  typeOpdracht: optStrList("W works, D services, L supplies."),
  niveau: optOneOf("EU or NL.", ["EU", "NL"]),
  aard: optStrList("OOP, OPD, RAA framework, ERK, CCO concession, PRV, IDA."),
  cpv: optStrList("8-digit CPV codes, max 10, with sub-codes: ['72000000'].", { max: 10 }),
  regio: optStrList("Province or NUTS code: place of performance."),
  van: optStr("Published from: YYYY, YYYY-MM or YYYY-MM-DD.", { trim: true }),
  tot: optStr("Published until, same.", { trim: true }),
  sluitingVan: optStr("Closing from, same.", { trim: true }),
  sluitingTot: optStr("Closing until, same.", { trim: true }),
  open: optBool("Still open for submission; not with sluiting*."),
};

const searchTool = defineTool({
  name: "tenderned_search",
  title: "Search TenderNed tenders",
  description:
    "Find Dutch public tenders (aanbestedingen) on TenderNed, newest first: by buyer, keyword, CPV, notice type, period or " +
    "closing date. totaal is exact; rows carry publicatieId for tenderned_tender. Experimental unofficial API.",
  parameters: Schema.Struct({
    ...filters,
    sortering: optOneOf("nieuwste or relevantie (needs zoek).", ["nieuwste", "relevantie"]),
    limit: intDefault("Rows per page.", 20, { min: 1, max: 100 }),
    pagina: intDefault("Page from 1, max 100.", 1, { min: 1 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => tnSearch(input),
});

const tenderTool = defineTool({
  name: "tenderned_tender",
  title: "TenderNed publication in full",
  description:
    "One TenderNed publication: CPV, place, dates, procedure, related notices, documents with download links, and winners " +
    "and amounts for eForms notices (2023+). Older notices: tekst=true. A newer notice of the procedure (rectification, " +
    "termination) shows as actueel.",
  parameters: Schema.Struct({
    publicatieId: str("publicatieId from tenderned_search, or the tenderned.nl publication URL.", { trim: true }),
    tekst: boolDefault("Add the notice text (contact details removed).", false),
    chars: intDefault("Characters of text.", 4000, { min: 1, max: 20_000 }),
    offset: intDefault("Where the text starts, to read on.", 0, { min: 0 }),
  }),
  readOnly: true,
  positional: ["publicatieId"],
  handler: (input) => tnTender(input),
});

const countTool = defineTool({
  name: "tenderned_count",
  title: "Count TenderNed publications",
  description:
    "Count TenderNed publications for the filters of tenderned_search, optionally per group. publicatieType AAO = tenders " +
    "started, AGO = awards; one procedure has several publications. Complete from about mid-2021 (2021-07-01); older years only partly kept. cpv and opdrachtgever groups " +
    "need those values named.",
  parameters: Schema.Struct({
    ...filters,
    groupBy: optOneOf("Count per group, max 12; cpv and opdrachtgever groups are the values you name.", GROUP_BYS),
  }),
  readOnly: true,
  handler: (input) => tnCount(input),
});

const buyersTool = defineTool({
  name: "tenderned_buyers",
  title: "Find a TenderNed buyer",
  description: "Find a buyer (aanbestedende dienst) on TenderNed by name: id, name, place. The id goes in opdrachtgever.",
  parameters: Schema.Struct({
    naam: str("Part of the name, at least 2 characters.", { min: 2, trim: true }),
    limit: intDefault("Maximum buyers.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["naam"],
  handler: (input) => findBuyers(input),
});

export const tools: ToolDef[] = [searchTool, tenderTool, countTool, buyersTool];
