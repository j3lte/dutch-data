/**
 * The substances Luchtmeetnet reports, as a static table: the API has no unit field anywhere and `/components`
 * misses O3, FN and BCWB although stations measure them, so one table beats extra requests (the network limit is
 * 100 per 5 minutes). Names: the Luchtmeetnet API `/components/{formula}` `name` (NL/EN; O3, FN, BCWB from the first
 * words of their description text there). Units: the API docs and descriptions say µg/m³ for concentrations (the
 * O3 text quotes 180 and 240 µg/m³; the LKI bands are µg/m³ for NO2, PM10, PM25, O3); the other gases follow suit.
 */
import { fold } from "../../lib/closest.ts";

export interface ComponentInfo {
  formula: string;
  /** Dutch name. */
  naam: string;
  /** English name. */
  name: string;
  /** null when the API gives none. */
  eenheid: string | null;
  /** True when the API calls the values indicative (and names no unit). */
  indicatief?: true;
  /** Extra words that mean this substance (folded by `normFormula`). */
  aliases?: readonly string[];
}

const UG = "µg/m³";

const TABLE: readonly ComponentInfo[] = [
  { formula: "NO2", naam: "Stikstofdioxide (NO2)", name: "Nitrogen dioxide (NO2)", eenheid: UG, aliases: ["stikstofdioxide", "nitrogendioxide"] },
  { formula: "NO", naam: "Stikstofmonoxide (NO)", name: "Nitrogen monoxide (NO)", eenheid: UG, aliases: ["stikstofmonoxide", "nitrogenmonoxide"] },
  { formula: "O3", naam: "Ozon (O3)", name: "Ozone (O3)", eenheid: UG, aliases: ["ozon", "ozone"] },
  { formula: "PM10", naam: "Fijn stof (PM10)", name: "Particulate matter (PM10)", eenheid: UG },
  { formula: "PM25", naam: "Fijn stof (PM2.5)", name: "Particulate matter (PM2.5)", eenheid: UG },
  { formula: "SO2", naam: "Zwaveldioxide (SO2)", name: "Sulphur dioxide (SO2)", eenheid: UG, aliases: ["zwaveldioxide", "sulphurdioxide", "sulfurdioxide"] },
  { formula: "CO", naam: "Koolmonoxide (CO)", name: "Carbon monoxide (CO)", eenheid: UG, aliases: ["koolmonoxide", "carbonmonoxide"] },
  { formula: "NH3", naam: "Ammoniak (NH3)", name: "Ammonia (NH3)", eenheid: UG, aliases: ["ammoniak", "ammonia"] },
  { formula: "H2S", naam: "Waterstofsulfide (H2S)", name: "Hydrogen Sulfide (H2S)", eenheid: UG, aliases: ["waterstofsulfide", "hydrogensulfide"] },
  { formula: "C6H6", naam: "Benzeen", name: "Benzene", eenheid: UG, aliases: ["benzeen", "benzene"] },
  { formula: "C7H8", naam: "Tolueen", name: "Toluene", eenheid: UG, aliases: ["tolueen", "toluene"] },
  { formula: "C8H10", naam: "Xyleen", name: "Xylene", eenheid: UG, aliases: ["xyleen", "xylene"] },
  { formula: "C10H8", naam: "Naftaleen", name: "Naphthalene", eenheid: UG, aliases: ["naftaleen", "naphthalene"] },
  { formula: "NOx", naam: "Stikstofoxiden (NOx)", name: "Nitrogen oxides (NOx)", eenheid: UG, aliases: ["stikstofoxiden", "nitrogenoxides"] },
  // The API descriptions of FN and BCWB name no unit and call the values indicative: no unit rather than a guess
  { formula: "FN", naam: "Roet (zwarte rook)", name: "Soot (black smoke)", eenheid: null, indicatief: true, aliases: ["roet", "soot", "zwarterook", "blacksmoke", "blackcarbon"] },
  { formula: "BCWB", naam: "Houtroet", name: "Wood-burning black carbon", eenheid: null, indicatief: true, aliases: ["houtroet", "houtrook", "woodsmoke"] },
  // Ultrafine particles are counted, not weighed: particles per cm³ (API description)
  { formula: "PS", naam: "Ultrafijn stof (UFP)", name: "Ultra fine particles (UFP)", eenheid: "n/cm³", aliases: ["ufp", "ultrafijnstof", "ultrafineparticles"] },
  // Mercury: the API gives no unit
  { formula: "Hg", naam: "Kwik (Hg)", name: "Mercury (Hg)", eenheid: null, aliases: ["kwik", "mercury"] },
  { formula: "LKI", naam: "Luchtkwaliteitsindex (LKI)", name: "Air quality index (LKI)", eenheid: "index", aliases: ["luchtkwaliteitsindex", "airqualityindex"] },
];

const BY_FORMULA = new Map(TABLE.map((c) => [c.formula, c]));

/** Folded spelling → formula: the formula itself, "pm2.5"/"pm2,5" (fold drops the punctuation) and the aliases. */
const BY_FOLD = new Map<string, string>();
for (const c of TABLE) {
  BY_FOLD.set(fold(c.formula), c.formula);
  for (const a of c.aliases ?? []) BY_FOLD.set(fold(a), c.formula);
}
BY_FOLD.set("pm25", "PM25");

/** The four stoffen that make up the LKI, the default for a table of values. */
export const CORE = ["NO2", "PM10", "PM25", "O3"] as const;

export function componentInfo(formula: string): ComponentInfo | undefined {
  return BY_FORMULA.get(formula);
}

/** Every formula in the table, in table order. */
export function allFormulas(): string[] {
  return TABLE.map((c) => c.formula);
}

/** "no2", "PM2.5", "pm2,5", "Ozon" → the API formula ("NO2", "PM25", "O3"); undefined when unknown. */
export function normFormula(input: string): string | undefined {
  return BY_FOLD.get(fold(input));
}
