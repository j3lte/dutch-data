/** The four dso tools: what each answers and when to take a sibling. */
import { Schema } from "effect";
import { intDefault, oneOfDefault, optStr, str, strDefault } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { dsoDocuments, SOORTEN } from "./documents.ts";
import { IMRO } from "./ids.ts";
import { dsoRules } from "./rules-query.ts";
import { dsoText } from "./text-query.ts";
import { dsoZoning } from "./zoning-query.ts";

/** Empty is the same as leaving it out. */
const PLAN_ID = new RegExp(`^$|${IMRO.source}`);
const locatie = str("Address ('Dam 1, Amsterdam'), 'lat,lon' or RD 'x,y'.", { trim: true, min: 2 });

export const tools: ToolDef[] = [
  defineTool({
    name: "dso_documents",
    description:
      "Which building and planning documents cover a place: omgevingsplan, verordeningen, visies, old bestemmingsplannen, and drafts ter inzage. Start here; then dso_rules or dso_zoning for what applies.",
    parameters: Schema.Struct({
      locatie: str("Address, 'lat,lon', RD 'x,y' or 'gemeente <name>'.", { trim: true, min: 2 }),
      soort: oneOfDefault("regels (rules in force), beleid (visies), ontwerp (drafts) or alles.", SOORTEN, "regels"),
    }),
    readOnly: true,
    requiresOneOf: ["DSO_API_KEY", "DSO_PLANNEN_API_KEY"],
    positional: ["locatie"],
    handler: dsoDocuments,
  }),
  defineTool({
    name: "dso_rules",
    description:
      "Which articles of the omgevingsplan or a verordening apply at an address point. Old bestemmingsplannen often still apply beside it: ask dso_zoning too. Article text: dso_text.",
    parameters: Schema.Struct({
      locatie,
      document: strDefault("omgevingsplan, omgevingsverordening, waterschapsverordening or an id from dso_documents.", "omgevingsplan", { trim: true }),
      zoek: optStr("Article number ('22.1') or words."),
      max: intDefault("Most articles listed.", 40, { min: 1, max: 100 }),
    }),
    readOnly: true,
    requiresEnv: ["DSO_API_KEY"],
    positional: ["locatie"],
    handler: dsoRules,
  }),
  defineTool({
    name: "dso_zoning",
    description:
      "What old bestemmingsplannen allow at a place: bestemming, bouwvlak, maximum heights and aanduidingen. 'May I build or use this here' needs dso_rules as well. A missing height is not 'no limit'.",
    parameters: Schema.Struct({ locatie, plan: optStr("One plan id (NL.IMRO...) from dso_documents.", { trim: true, pattern: PLAN_ID, message: "not a plan id: take an NL.IMRO id from dso_documents" }) }),
    readOnly: true,
    requiresEnv: ["DSO_PLANNEN_API_KEY"],
    positional: ["locatie"],
    handler: dsoZoning,
  }),
  defineTool({
    name: "dso_text",
    description: "Read an omgevingsplan, verordening or old plan: contents, one article or chapter, or a word search. Not for drafts.",
    parameters: Schema.Struct({
      document: str("Id from dso_documents: /akn/nl/act/... or NL.IMRO....", { trim: true, min: 2 }),
      onderdeel: optStr("'artikel 4.9' or 'hoofdstuk 2'."),
      zoek: optStr("Words to find."),
      vanaf: intDefault("Character to continue a cut text at.", 0, { min: 0 }),
    }),
    readOnly: true,
    requiresOneOf: ["DSO_API_KEY", "DSO_PLANNEN_API_KEY"],
    positional: ["document", "onderdeel"],
    handler: dsoText,
  }),
];
