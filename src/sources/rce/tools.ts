/** Tool definitions for the rijksmonumentenregister: names, descriptions and input schemas (what the model sees). */
import { Schema } from "effect";
import { intDefault, optInt, optOneOf, optStr, oneOfDefault } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { count } from "./count.ts";
import { monument } from "./monument.ts";
import { search } from "./search.ts";

const WORDS = { trim: true, min: 1 } as const;

function filters() {
  return {
    gemeente: optStr("Current name", WORDS),
    woonplaats: optStr("Town or village", WORDS),
    provincie: optOneOf("Province", PROVINCIES),
    functie: optStr("Original use: molens, kerk, boerderij", WORDS),
    tekst: optStr("All must occur in name/text; \"phrase\"; under 5 letters: word start", WORDS),
    architect: optStr("(Sur)name", WORDS),
    bouwjaarVan: optInt("Built in or after", { min: 0, max: 2100 }),
    bouwjaarTot: optInt("Built in or before", { min: 0, max: 2100 }),
    aard: optOneOf("Built or archaeological", ["gebouwd", "archeologisch"]),
  };
}

const monumentTool = defineTool({
  name: "rce_monument",
  title: "One national monument",
  description:
    "Is this a rijksmonument (Dutch national monument)? Status, function, style, architect, description, " +
    "complex, register page. rijksmonument null: nothing registered under that address or number, not a no. " +
    "No gemeentelijke/provinciale monuments.",
  parameters: Schema.Struct({
    nummer: optStr("Rijksmonumentnummer, e.g. 518422", { trim: true, min: 1 }),
    adres: optStr("Address: 'Dam 9 Amsterdam' or '1012JS 9'", WORDS),
    maxTekens: intDefault("Description characters", 4000, { min: 200, max: 30_000 }),
    maxOnderdelen: intDefault("Other parts of a complex listed", 15, { min: 0, max: 100 }),
  }),
  readOnly: true,
  positional: ["adres"],
  handler: (input) => monument(input),
});

const searchTool = defineTool({
  name: "rce_search",
  title: "Find national monuments",
  description:
    "List rijksmonumenten by filters or near a point (bij): total, number, name, address, function, coordinates. " +
    "Counts per group: rce_count.",
  parameters: Schema.Struct({
    ...filters(),
    bij: optStr("Address, postcode + number or 'lat,lon'", WORDS),
    straalM: intDefault("Radius in metres", 250, { min: 10, max: 2000 }),
    limit: intDefault("Monuments listed", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  handler: (input) => search(input),
});

const countTool = defineTool({
  name: "rce_count",
  title: "Count national monuments",
  description:
    "Count rijksmonumenten per group; rce_search filters.",
  parameters: Schema.Struct({
    per: oneOfDefault("One row per", ["gemeente", "provincie", "functie", "aard"], "provincie"),
    ...filters(),
    top: intDefault("Rows, largest first", 25, { min: 1, max: 400 }),
  }),
  readOnly: true,
  handler: (input) => count(input),
});

export const tools: ToolDef[] = [monumentTool, searchTool, countTool];
