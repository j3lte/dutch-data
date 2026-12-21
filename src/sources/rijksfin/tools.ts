/** Tool definitions for Rijksfinanciën: names, descriptions and input schemas (what the model sees). Recipes live in the rijksfinancien skill. */
import { Schema } from "effect";
import { int, intDefault, oneOfDefault, optInt, optOneOf, optStr } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { LEVELS } from "./budget-data.ts";
import { rijksfinBudget } from "./budget.ts";
import { rijksfinInstruments } from "./instruments.ts";

const budgetTool = defineTool({
  name: "rijksfin_budget",
  title: "Rijksbegroting per hoofdstuk and artikel",
  description:
    "Rijksbegroting amounts (budgettaire tabellen of rijksfinancien.nl, 2015 to next year): per hoofdstuk (ministry or fonds), artikel " +
    "and deeper. Without fase, OWB (ontwerpbegroting) and JV (jaarverslag, realisation) side by side with verschil. Amounts are x € 1 000. " +
    "Without hoofdstuk: one row per hoofdstuk with its code (no total: funds double count). Suppletoire begrotingen are not " +
    "here: use tk_*. Rows have code (citable, VII.1.1.14), naam and amounts; notes say what is missing.",
  parameters: Schema.Struct({
    jaar: int("Begrotingsjaar, 2015 or later; next year is the ontwerpbegroting.", { min: 2015, max: 2100 }),
    totJaar: optInt("Last year of a range (max 10 years; needs hoofdstuk; over 5 years needs fase). Rows get a jaar.", { min: 2015, max: 2100 }),
    fase: optOneOf("OWB or JV; omitted: both.", ["OWB", "JV"]),
    vuo: oneOfDefault("U uitgaven, O ontvangsten, V verplichtingen (partial from 2018, none from 2023); never summed.", ["U", "O", "V"], "U"),
    hoofdstuk: optStr("Code (VII, X, A) or name (Defensie, Gemeentefonds).", { trim: true, min: 1 }),
    artikel: optStr("Artikel number, e.g. 1; needs hoofdstuk.", { trim: true, min: 1 }),
    niveau: optOneOf("hoofdstuk, artikel, artikelonderdeel, instrument or regeling; below artikel needs hoofdstuk. Default one level below what you gave.", LEVELS),
    zoek: optStr("Part of a name at niveau, case-insensitive (find an artikel or regeling).", { trim: true, min: 3 }),
    top: intDefault("Rows per year, biggest amount first (signed).", 50, { min: 1, max: 200 }),
  }),
  readOnly: true,
  positional: ["jaar"],
  handler: (input) => rijksfinBudget(input),
});

const instrumentsTool = defineTool({
  name: "rijksfin_instruments",
  title: "Rijksfinanciën: who received what",
  description:
    "Realised payments from the Rijk (subsidies, bijdragen, bekostiging, leningen, garanties) per ontvanger, regeling, hoofdstuk or artikel, " +
    "whole € (realisatie), 2017 to latest. Filter by one name to drill down (ontvanger gives its regelingen and split per instrument). " +
    "Names that look like a person's are not shown by this tool (counted in nietGetoond; some are organisations). Source names are cut at ~40 characters; one cut name can " +
    "cover several ontvangers. Budget amounts: rijksfin_budget.",
  parameters: Schema.Struct({
    jaar: int("Year, e.g. 2024; the latest is the previous year.", { min: 2000, max: 2100 }),
    lijst: optOneOf("What to list; default ontvangers (regelingen when ontvanger is given).", ["ontvangers", "regelingen", "hoofdstukken", "artikelen"]),
    ontvanger: optStr("One ontvanger, exact name (lower case ok); lists its regelingen.", { trim: true, min: 1 }),
    regeling: optStr("One regeling, exact name.", { trim: true, min: 1 }),
    hoofdstuk: optStr("One hoofdstuk: code (VIII) or name.", { trim: true, min: 1 }),
    artikel: optStr("One artikel as '<hoofdstuk>: <artikel>', e.g. 'onderwijs, cultuur en wetenschap: media'.", { trim: true, min: 1 }),
    zoek: optStr("Start of a word in a name on the list; several words must all match (not with a filter).", { trim: true, min: 3 }),
    sorteer: oneOfDefault("bedrag (biggest first) or naam.", ["bedrag", "naam"], "bedrag"),
    top: intDefault("Rows to return.", 25, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["jaar"],
  handler: (input) => rijksfinInstruments(input),
});

export const tools: ToolDef[] = [budgetTool, instrumentsTool];
