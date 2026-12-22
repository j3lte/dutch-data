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
    gemeente: optStr("Current municipality", WORDS),
    woonplaats: optStr("Town or village", WORDS),
    provincie: optOneOf("Province", PROVINCIES),
    functie: optStr("Original function: molens, kerk, boerderij", WORDS),
    tekst: optStr("Words all in name or description", WORDS),
    architect: optStr("Architect's name", WORDS),
    bouwjaarVan: optInt("Built in or after", { min: 0, max: 2100 }),
    bouwjaarTot: optInt("Built in or before", { min: 0, max: 2100 }),
    aard: optOneOf("Built or archaeological", ["gebouwd", "archeologisch"]),
  };
}

const monumentTool = defineTool({
  name: "rce_monument",
  title: "One national monument",
  description:
    "Is this a rijksmonument (Dutch national monument)? By number or address: status, function, style, architect, description, " +
    "complex, register page. No gemeentelijke/provinciale monuments.",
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
    "List rijksmonumenten by filters, or near an address (bij): total plus number, name, address, function, coordinates. " +
    "Needs a filter; numbers per group: rce_count.",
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
    "Count rijksmonumenten per provincie, gemeente, function or aard; rce_search filters.",
  parameters: Schema.Struct({
    per: oneOfDefault("One row per", ["gemeente", "provincie", "functie", "aard"], "provincie"),
    ...filters(),
    top: intDefault("Rows, largest first", 25, { min: 1, max: 400 }),
  }),
  readOnly: true,
  handler: (input) => count(input),
});

export const tools: ToolDef[] = [monumentTool, searchTool, countTool];
