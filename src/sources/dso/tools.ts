import { Schema } from "effect";
import { intDefault, oneOfDefault, optStr, str, strDefault } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { dsoDocuments, SOORTEN } from "./documents.ts";
import { dsoRules } from "./rules-query.ts";
import { dsoText } from "./text-query.ts";
import { dsoZoning } from "./zoning-query.ts";

const locatie = str("Address ('Dam 1, Amsterdam'), 'lat,lon' or RD 'x,y'.", { trim: true, min: 2 });

export const tools: ToolDef[] = [
  defineTool({
    name: "dso_documents",
    description: "Which plans and rules cover a place (Omgevingswet and old bestemmingsplannen), and drafts ter inzage.",
    parameters: Schema.Struct({ locatie, soort: oneOfDefault("What to list.", SOORTEN, "regels") }),
    readOnly: true,
    requiresOneOf: ["DSO_API_KEY", "DSO_PLANNEN_API_KEY"],
    handler: dsoDocuments,
  }),
  defineTool({
    name: "dso_rules",
    description: "Which articles of one document apply at an address.",
    parameters: Schema.Struct({
      locatie,
      document: strDefault("omgevingsplan, omgevingsverordening, waterschapsverordening, or a document id from dso_documents.", "omgevingsplan"),
      zoek: optStr("Article number ('22.1') or words."),
      max: intDefault("Most articles listed.", 40, { min: 1, max: 100 }),
    }),
    readOnly: true,
    requiresEnv: ["DSO_API_KEY"],
    handler: dsoRules,
  }),
  defineTool({
    name: "dso_zoning",
    description: "Bestemming and maximum sizes at a place in old plans.",
    parameters: Schema.Struct({ locatie, plan: optStr("One plan id (NL.IMRO...) from dso_documents.") }),
    readOnly: true,
    requiresEnv: ["DSO_PLANNEN_API_KEY"],
    handler: dsoZoning,
  }),
  defineTool({
    name: "dso_text",
    description: "Text of a document or old plan.",
    parameters: Schema.Struct({
      document: str("Id from dso_documents: /akn/nl/act/... or NL.IMRO....", { trim: true, min: 2 }),
      onderdeel: optStr("'artikel 4.9', 'hoofdstuk 2'."),
      zoek: optStr("Words to find."),
      vanaf: intDefault("Character to continue at.", 0, { min: 0 }),
    }),
    readOnly: true,
    requiresOneOf: ["DSO_API_KEY", "DSO_PLANNEN_API_KEY"],
    handler: dsoText,
  }),
];
