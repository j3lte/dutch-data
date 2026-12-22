import { optBool, optOneOf, optStr, optStrList, intDefault, str } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { Schema } from "effect";
import { PER } from "./breakdown.ts";
import { CHANNELS } from "./filters.ts";
import { medicine } from "./medicine.ts";
import { search } from "./search.ts";

export const searchTool = defineTool({
  name: "cbg_search",
  title: "Search registered medicines",
  description:
    "Medicines registered in the Netherlands (CBG register): by name, active substance, ATC, holder, prescription or not, form, excipients. Counts registrations. Not prices, shortages, use statistics or advice. Gives numbers for cbg_medicine (leaflet links).",
  parameters: Schema.Struct({
    tekst: optStr("Words in product name, substance, ATC or holder, e.g. Ozempic 1 mg.", { trim: true }),
    stof: optStrList("Active substances, Dutch; all must be in it.", { max: 10 }),
    atc: optStr("ATC code prefix (J07 = vaccines) or English class name.", { trim: true }),
    houder: optStr("Licence holder.", { trim: true }),
    aflevering: optOneOf("Dispensing status; drogist = 'apotheek of drogist', vrij = general sale.", CHANNELS),
    vorm: optStr("Form, e.g. tablet, zalf.", { trim: true }),
    toediening: optStr("Route, e.g. oraal.", { trim: true }),
    zonder: optStrList("Ingredients not listed: gluten, lactose, melk, soja, ei, pinda, noten, vis, gelatine, suiker, E numbers; others are refused.", { max: 10 }),
    bevat: optStrList("Excipients it must have.", { max: 10 }),
    toonOnduidelijk: optBool("With zonder: list the unclear ones instead."),
    extraMonitoring: optBool("Under additional monitoring."),
    sinds: optStr("Registered since: YYYY or YYYY-MM-DD.", { pattern: /^\d{4}(-\d\d(-\d\d)?)?$/, message: "use YYYY or YYYY-MM-DD" }),
    per: optOneOf("Also count the matches per this.", PER),
    max: intDefault("Rows to return.", 20, { min: 1, max: 100 }),
  }),
  readOnly: true,
  positional: ["tekst"],
  handler(input) {
    return search(input);
  },
});

export const medicineTool = defineTool({
  name: "cbg_medicine",
  title: "One registered medicine",
  description:
    "One registered medicine: prescription status, form, substances, excipients, holder, parallel import, links to leaflet (bijsluiter), SmPC (EU: EMA productinformatie) and assessment report. A number shared by several strengths gives all. No dosing or advice.",
  parameters: Schema.Struct({
    middel: str("RVG/RVH/EU number (RVG 12345, EU/1/17/1251) or product name.", { min: 1, trim: true }),
  }),
  readOnly: true,
  positional: ["middel"],
  handler(input) {
    return medicine(input.middel);
  },
});

export const tools = [searchTool, medicineTool];
