/**
 * The region types of the cartomap boundary files (github.com/cartomap/nl): what each is, its CBS code prefix, and
 * which other tools of this server use its codes. Hand-written from CBS's own descriptions; the `// bron:` line of an
 * entry names the pages it comes from. A type that cartomap adds later is listed as "niet beschreven" until it is
 * added here (a test fails when the recorded index has a type without an entry).
 *
 * `koppelen` only states joins that were checked on one real code of the type; no other join is claimed.
 */
import { fold } from "../../lib/closest.ts";

/** A join with another tool of this server, checked on a real code. */
export type JoinKey = "REGIOS" | "WB" | "REGION" | "REGION_TOT_2025" | "POL";

export const JOIN_TEXT: Readonly<Record<JoinKey, string>> = {
  REGIOS: "cbs_query dimensie RegioS (GM0014, PV20, LD01, CR01 in 03759NED)",
  WB: "cbs_query WijkenEnBuurten (Kerncijfers wijken en buurten: WK001400, BU00140000 in 85984NED)",
  REGION: "cbs_region (gemeente naar de code van deze indeling)",
  REGION_TOT_2025: "cbs_region (gemeente naar de code van deze indeling, tot en met 2025)",
  POL: "politie_* regiocodes (GM, PV, LD, RE, WK, BU, via politie_find_region)",
};

export interface RegioInfo {
  /** What the division is, one sentence (Dutch). */
  wat: string;
  /** Two letters every statcode starts with; absent for postcode4 (key `postcode`, a number). */
  prefix?: string;
  /** A real code (postcode4: a real postcode). */
  voorbeeld: string;
  koppelen?: readonly JoinKey[];
  /** In CBS's current gebiedsindeling (Gebieden in Nederland 2026), Kerncijfers wijken en buurten or postcode4. */
  actueel: boolean;
  /** The exact-boundaries route when it is not the PDOK OGC layer `<regio>_gegeneraliseerd`; `<jaar>` is filled in. */
  pdok?: string;
}

export const REGIO_INFO: Readonly<Record<string, RegioInfo>> = {
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  arbeidsmarktregio: { wat: "Arbeidsmarktregio's: regio's van waaruit gemeenten en UWV werkgevers en werkzoekenden bedienen.", prefix: "AM", voorbeeld: "AM01", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  arrondissementsgebied: { wat: "Arrondissementen: rechtsgebieden van de rechtbanken, onderverdeling van de ressorten.", prefix: "AR", voorbeeld: "AR05", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned
  brandweerregio: { wat: "Brandweerregio's: regio's met samenwerkende brandweerkorpsen (indeling van BZK); na 2010: veiligheidsregio.", prefix: "BR", voorbeeld: "BR0100", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/85984NED
  buurt: { wat: "Buurten: laagste regionale niveau, onderdeel van een wijk; de gemeente deelt in, CBS coördineert. Ook `gm_code`.", prefix: "BU", voorbeeld: "BU00140000", koppelen: ["WB", "POL"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned
  coropgebied: { wat: "COROP-gebieden: regionaal niveau tussen gemeente en provincie (omstreeks 1970 ontworpen), grotendeels gelijk aan NUTS3.", prefix: "CR", voorbeeld: "CR03", koppelen: ["REGIOS", "REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  coropplusgebied: { wat: "COROP-plusgebieden: COROP-(sub)gebieden met Utrecht, Overig Groot-Amsterdam, Agglomeratie 's-Gravenhage, Zuidoost-Zuid-Holland en Flevoland opgesplitst.", prefix: "CP", voorbeeld: "CP0300", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  coropsubgebied: { wat: "COROP-subgebieden: COROP-gebieden met Groot-Amsterdam, Groot-Rijnmond en Noordoost-Noord-Brabant opgesplitst.", prefix: "CS", voorbeeld: "CS030", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED ; https://www.cbs.nl/nl-nl/dossier/nederland-regionaal/geografische-data/cbs-gebiedsindelingen
  doorstroompunt: { wat: "Doorstroompunt-regio's (oude naam RMC-regio's): scholen en gemeenten werken samen tegen voortijdig schoolverlaten.", prefix: "MC", voorbeeld: "MC03", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  gemeente: { wat: "Gemeenten: laagste bestuurlijke niveau; codes veranderen bij herindelingen.", prefix: "GM", voorbeeld: "GM0014", koppelen: ["REGIOS", "REGION", "POL"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  ggdregio: { wat: "GGD-regio's: samenwerkingsgebieden van de gemeentelijke gezondheidsdiensten.", prefix: "GG", voorbeeld: "GG0111", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned
  grootstedelijke_agglomeratie: { wat: "Grootstedelijke agglomeraties: stedelijk gebied van aaneengesloten bebouwing; niet landelijk dekkend (GA00 = niet van toepassing).", prefix: "GA", voorbeeld: "GA00", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  jeugdregio: { wat: "Jeugdregio's: samenwerkingsgebieden van gemeenten voor de Jeugdwet.", prefix: "JZ", voorbeeld: "JZ01", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  kamervankoophandelregio: { wat: "Kamer van Koophandel-regio's: werkgebieden van de KVK.", prefix: "KK", voorbeeld: "KK42", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  landbouwgebied: { wat: "Landbouwgebieden: gemeenten met zoveel mogelijk gelijksoortige landbouwbedrijven, binnen de provinciegrenzen.", prefix: "LB", voorbeeld: "LB2002", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  landbouwgroep: { wat: "Groepen van landbouwgebieden.", prefix: "LG", voorbeeld: "LG03", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  landsdeel: { wat: "Landsdelen: Noord-, Oost-, West- en Zuid-Nederland, elk een groep provincies.", prefix: "LD", voorbeeld: "LD01", koppelen: ["REGIOS", "REGION", "POL"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED
  nuts1: { wat: "NUTS1 (Eurostat): komt overeen met de landsdelen.", prefix: "NL", voorbeeld: "NL1", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED
  nuts2: { wat: "NUTS2 (Eurostat): komt overeen met de provincies.", prefix: "NL", voorbeeld: "NL11", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED
  nuts3: { wat: "NUTS3 (Eurostat): grotendeels gelijk aan de COROP-gebieden.", prefix: "NL", voorbeeld: "NL111", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED ; https://cartomap.github.io/nl/wgs84/politieregio_2013.geojson
  politieregio: { wat: "Politieregio's van de Politiewet 1993; het bestand van 2013 heeft de 10 nieuwe eenheden. Later: regionale_eenheid.", prefix: "PO", voorbeeld: "PO1", actueel: false },
  // bron: https://github.com/cartomap/nl ; https://cartomap.github.io/nl/wgs84/postcode4_2024.geojson
  postcode4: { wat: "Viercijferige postcodegebieden (PC4) uit de CBS-postcodestatistieken op PDOK; sleutel `postcode`, geen statcode.", voorbeeld: "1184", actueel: true, pdok: "PDOK WFS https://service.pdok.nl/cbs/postcode4/<jaar>/wfs/v1_0" },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  provincie: { wat: "Provincies: de 12 provincies.", prefix: "PV", voorbeeld: "PV20", koppelen: ["REGIOS", "REGION", "POL"], actueel: true },
  // bron: https://www.cbs.nl/nl-nl/dossier/nederland-regionaal/geografische-data/cbs-gebiedsindelingen ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86059NED
  regionaalmeld_coordinatiepunt: { wat: "RMC-regio's (Regionaal Meld- en Coördinatiepunt) tegen voortijdig schoolverlaten; nieuwere naam: doorstroompunt.", prefix: "MC", voorbeeld: "MC03", koppelen: ["REGION_TOT_2025"], actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED ; https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED
  regionale_eenheid: { wat: "Regionale eenheden van de politie (Politiewet 2012, sinds 2013).", prefix: "RE", voorbeeld: "RE01", koppelen: ["REGION", "POL"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  regionale_energiestrategie: { wat: "RES-regio's: gemeenten, provincies en waterschappen stellen samen een Regionale Energiestrategie op (Klimaatakkoord).", prefix: "ES", voorbeeld: "ES01", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  regioplus_arbeidsmarktregio: { wat: "RegioPlus-arbeidsmarktregio's: regio's van werkgeversorganisaties in zorg en welzijn.", prefix: "RA", voorbeeld: "RA0101", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  ressort: { wat: "Ressorten: rechtsgebieden van de gerechtshoven, elk een aantal arrondissementen.", prefix: "RT", voorbeeld: "RT12", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/82000NED
  rpagebied: { wat: "RPA-gebieden: werkgebieden van de Regionale Platforms voor de Arbeidsmarkt (vanaf 2002).", prefix: "RP", voorbeeld: "RP01", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/80397ned
  stadsgewest: { wat: "Stadsgewesten: grootstedelijke agglomeratie plus het gebied dat erop georiënteerd is; niet landelijk dekkend (SG00 = niet van toepassing).", prefix: "SG", voorbeeld: "SG00", actueel: false },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  subres_regio: { wat: "SubRES-regio's: RES-regio's met Foodvalley, Noord-Holland Noord, Noord-Holland Zuid en Zuid-Limburg opgesplitst.", prefix: "ET", voorbeeld: "ET0101", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  toeristengebied: { wat: "Toeristengebieden: indeling voor statistiek over toerisme en recreatie (1972); niet altijd aaneengesloten.", prefix: "TR", voorbeeld: "TR17", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  toeristengroep: { wat: "Groepen van toeristengebieden.", prefix: "TG", voorbeeld: "TG06", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  veiligheidsregio: { wat: "Veiligheidsregio's: brandweer, GHOR, politie en gemeenten werken samen bij crises en rampen.", prefix: "VR", voorbeeld: "VR01", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  veiligthuisregio: { wat: "Veilig Thuis-regio's: gemeenten organiseren samen het meldpunt huiselijk geweld en kindermishandeling.", prefix: "VT", voorbeeld: "VT08", koppelen: ["REGION"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/85984NED
  wijk: { wat: "Wijken: deel van een gemeente, uit één of meer buurten. Ook `gm_code`.", prefix: "WK", voorbeeld: "WK001400", koppelen: ["WB", "POL"], actueel: true },
  // bron: https://opendata.cbs.nl/statline/#/CBS/nl/dataset/86247NED
  zorgkantoorregio: { wat: "Zorgkantoorregio's: regio's van de zorgkantoren die de Wet langdurige zorg uitvoeren.", prefix: "ZK", voorbeeld: "ZK09", koppelen: ["REGION"], actueel: true },
};

/**
 * Other names for a type (folded: lower case, only a-z and 0-9, see `fold`) → the type. Plurals, the short names CBS
 * and agents use, and the English words for the common levels. Names that are a type already need no entry.
 */
export const REGIO_ALIASES: Readonly<Record<string, string>> = {
  gemeenten: "gemeente",
  municipality: "gemeente",
  municipalities: "gemeente",
  provincies: "provincie",
  province: "provincie",
  provinces: "provincie",
  wijken: "wijk",
  district: "wijk",
  districts: "wijk",
  buurten: "buurt",
  neighbourhood: "buurt",
  neighbourhoods: "buurt",
  neighborhood: "buurt",
  neighborhoods: "buurt",
  corop: "coropgebied",
  coropgebieden: "coropgebied",
  coropplus: "coropplusgebied",
  coropsub: "coropsubgebied",
  ggd: "ggdregio",
  ggdregios: "ggdregio",
  veiligheidsregios: "veiligheidsregio",
  arbeidsmarktregios: "arbeidsmarktregio",
  jeugdregios: "jeugdregio",
  landsdelen: "landsdeel",
  ressorten: "ressort",
  arrondissementen: "arrondissementsgebied",
  arrondissement: "arrondissementsgebied",
  pc4: "postcode4",
  postcode: "postcode4",
  postcodes: "postcode4",
  politieeenheid: "regionale_eenheid",
  politieeenheden: "regionale_eenheid",
  rmc: "regionaalmeld_coordinatiepunt",
  res: "regionale_energiestrategie",
  kvk: "kamervankoophandelregio",
};

/** Folded names of the types, built once: "nuts1" and "grootstedelijkeagglomeratie" resolve to their type. */
const FOLDED_TYPES: ReadonlyMap<string, string> = new Map(Object.keys(REGIO_INFO).map((regio) => [fold(regio), regio]));

/** The type a word names (exact or alias, case, spaces, hyphens and apostrophes ignored), or undefined. */
export function resolveRegio(word: string): string | undefined {
  const key = fold(word);
  if (key === "") return undefined;
  return FOLDED_TYPES.get(key) ?? (Object.hasOwn(REGIO_ALIASES, key) ? REGIO_ALIASES[key] : undefined);
}
