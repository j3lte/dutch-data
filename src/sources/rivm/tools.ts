import { Schema } from "effect";
import { boolDefault, intDefault, oneOfDefault, optInt, optOneOf, optStr } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { careCosts } from "./care.ts";
import { health } from "./health.ts";
import { THEMES } from "./measures.ts";
import { mortality } from "./mortality.ts";
import { vaccination } from "./vaccination.ts";

const AREAS = "Gemeente, wijk or buurt by name or CBS code; up to 5, comma-separated; 'Jordaan (Amsterdam)' picks within a gemeente. Default Nederland.";
const REGIONS = "Nederland, gemeente, 'GGD <name>' or GM/GG code; up to 5, comma-separated. Nederland is added.";
const TREND = "All years for one";

export const healthTool = defineTool({
  name: "rivm_health",
  title: "RIVM health per neighbourhood",
  description:
    "Health, mental health, loneliness, smoking/drinking/weight/exercise, noise and money worries per gemeente, wijk or buurt (RIVM model estimates, %, only ages 18+, 18-65 or 65+). Profile next to the levels above, trend of one maat, or ranglijst. Not national CBS health tables (cbs_*) or air quality (lucht_*).",
  parameters: Schema.Struct({
    gebied: optStr(AREAS, { commaList: true }),
    maat: optStr("One measure, e.g. roken, eenzaam, obesitas, goed ervaren gezondheid."),
    thema: optOneOf("All measures of one theme.", THEMES),
    jaar: optInt("2012, 2016, 2020, 2022 or 2024; default newest."),
    trend: boolDefault(`${TREND} maat.`, false),
    ranglijst: optOneOf("Rank areas on maat.", ["gemeenten", "wijken", "buurten"]),
    binnen: optStr("Gemeente to rank wijken or buurten in (required for buurten)."),
    leeftijd: optOneOf("Age group; default 18+, or the age a maat is published for. Other ages, e.g. 75+: cbs_search_tables.", ["18+", "18-65", "65+"]),
    marges: boolDefault("Add the 95% interval.", false),
    top: intDefault("Ranked areas to return.", 10, { min: 1, max: 50 }),
    volgorde: oneOfDefault("Ranking: highest or lowest first.", ["hoog", "laag"], "hoog"),
  }),
  readOnly: true,
  positional: ["gebied"],
  deadlineSeconds: 180,
  handler(input) {
    return health(input);
  },
});

export const vaccinationTool = defineTool({
  name: "rivm_vaccination",
  title: "Vaccination uptake",
  description:
    "Uptake (vaccinatiegraad) of the Rijksvaccinatieprogramma (BMR/measles, DKTP, HPV, MenACWY, …) for Nederland, GGD regions and gemeenten, 2006 on; trend or ranking of gemeenten. Registered uptake only.",
  parameters: Schema.Struct({
    regio: optStr(REGIONS, { commaList: true }),
    vaccin: optStr("Vaccine or words of it, e.g. BMR, HPV, DKTP; default all."),
    jaar: optInt("Report year; default newest."),
    trend: boolDefault(`${TREND} vaccin.`, false),
    ranglijst: boolDefault("Rank gemeenten on one vaccin.", false),
    top: intDefault("Ranked gemeenten to return.", 10, { min: 1, max: 50 }),
    volgorde: oneOfDefault("Ranking: highest or lowest first.", ["hoog", "laag"], "laag"),
    leeftijdsgrens: boolDefault("Count only vaccinations before the age limit.", true),
  }),
  readOnly: true,
  positional: ["regio"],
  deadlineSeconds: 180,
  handler(input) {
    return vaccination(input);
  },
});

export const mortalityTool = defineTool({
  name: "rivm_mortality",
  title: "Deaths by cause, life expectancy",
  description:
    "Deaths and death rates by cause, and life expectancy at 0 or 65, for Nederland, GGD regions and gemeenten, 1996 on. Gemeenten: four-year periods for causes and life expectancy.",
  parameters: Schema.Struct({
    regio: optStr(REGIONS, { commaList: true }),
    wat: oneOfDefault("Deaths or life expectancy.", ["sterfte", "levensverwachting"], "sterfte"),
    oorzaak: optStr("Cause, e.g. totaal, kanker, longkanker, zelfdoding, dementie; default all."),
    geslacht: oneOfDefault("Sex.", ["totaal", "mannen", "vrouwen"], "totaal"),
    leeftijd: optStr("Age class of deaths (e.g. '80 tot 85 jaar'); life expectancy: 0 or 65."),
    jaar: optStr("'2024' or a four-year period '2021-2024'; default newest.", { pattern: /^\d{4}(\s*-\s*\d{4})?$/, message: "use 2024 or 2021-2024" }),
    trend: boolDefault("All periods (deaths: needs oorzaak).", false),
    marges: boolDefault("Life expectancy: add the 95% interval.", false),
  }),
  readOnly: true,
  positional: ["regio"],
  deadlineSeconds: 180,
  handler(input) {
    return mortality(input);
  },
});

export const careCostsTool = defineTool({
  name: "rivm_care_costs",
  title: "Care costs per neighbourhood",
  description:
    "Health care costs and patients under the basisverzekering (GGZ, huisarts, farmacie, ziekenhuis, …) per gemeente, wijk or buurt, in euro and per 10 000 inwoners; newest year with figures by default.",
  parameters: Schema.Struct({
    gebied: optStr(AREAS, { commaList: true }),
    zorgsoort: optStr("One type of care, e.g. totale zorg, ggz, huisarts, farmacie; default all."),
    jaar: optInt("Year; default newest with figures."),
    trend: boolDefault(`${TREND} zorgsoort.`, false),
  }),
  readOnly: true,
  positional: ["gebied"],
  deadlineSeconds: 180,
  handler(input) {
    return careCosts(input);
  },
});

export const tools = [healthTool, vaccinationTool, mortalityTool, careCostsTool];
