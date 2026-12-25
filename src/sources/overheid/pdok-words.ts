/**
 * The word lists of the PDOK matcher (pdok-match.ts). PDOK's index has titles, descriptions and keywords, but the
 * last two caused more noise than hits ("scholen" found the bevolkingskernen), so a question is matched on titles plus
 * the few words listed here. All Dutch and English words are lower case without diacritics.
 */

/** Sets that another tool covers, and so are never offered: addresses, buildings, parcels, boundaries, population. */
export const ELSEWHERE =
  /^(kadaster\/(bag|adressen-geharmoniseerd|gebouwen-geharmoniseerd|brk-kadastrale-kaart|brk-kadastrale-percelen|brk-bestuurlijke-gebieden|brk-administratieve-eenheden|brt-achtergrondkaart)|cbs\/(gebiedsindelingen(-historisch)?|wijken-en-buurten-.*|statistical-units-vector|population-distribution|human-health-statistics))$/;

function words(s: string): ReadonlySet<string> {
  return new Set(s.split(" "));
}

/** Words that say nothing about which set is meant. */
export const GENERIC = words(
  "gebied gebieden gemeente gemeenten provincie provincies wijk wijken buurt buurten kaart kaarten kaartlaag laag " +
    "nationaal nationale landelijk landelijke ligt liggen lag staat staan heeft hebben zit zitten huis woning woningen " +
    "adres dichtbij omgeving regio land grens grenzen lengte grootte oppervlakte hoogte meter gemiddelde actueel actuele " +
    "huidige beschikbaar geografische geo ogc inspire geharmoniseerd wfs wms geojson pdok bestand download volgens " +
    "netwerk basisregistratie dataset statistieken bevolking inwoners bodem energie klimaat landbouw milieu natuur water " +
    "wind beheer bescherming area areas zone zones near nearby there any show find get network statistics map maps " +
    "location locations national netherlands dutch holland my live does this it are what is",
);

/** Words that count only when the question has no other one. */
export const WEAK = words("weg wegen waterschap waterschappen road roads");

/** Phrases that must stay one word, on both sides (question and title). */
export const PHRASES: readonly [RegExp, string][] = [
  [/\bnatura[ -]?2000/g, "natura2000"],
  [/\bnational(?:e)? park(?:s|en)?\b|\bnationaal park\b/g, "nationaalpark"],
  [/\bland[ -]?use\b/g, "landgebruik"],
  [/\bwind ?speeds?\b/g, "windsnelheid"],
  [/\btrain stations?\b/g, "treinstation"],
];

const LAND_USE = "landgebruik";

/** Extra words per API path: synonyms and English ones that the title does not have. */
export const SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    "kadaster/bgt": "bgt",
    "rvo/gewaspercelen": "brp gewas gewassen landbouwpercelen akkers crop crops farmland agricultural",
    "prorail/spoorwegen": "spoor spoorlijn spoorlijnen treinstation treinstations treinspoor rails spoorwegovergang overweg overwegen railway railways railroad railroads rail",
    "hwh/waterschappen-keringen-imwa": "waterkering waterkeringen dijk dijken dike dikes dyke dykes levee levees embankments",
    "hwh/waterschappen-waterbeheergebieden-imwa": "waterschapsgrens waterschapsgrenzen",
    "rvo/indicatieve-aandachtsgebieden-funderingsproblematiek": "fundering funderingen funderingsproblemen funderingsrisico funderingsschade paalrot verzakking foundation foundations",
    "rioned/beheer-stedelijk-watersystemen-gwsw": "riool riolen rioolbuizen sewer sewers sewage sewerage",
    "cbs/bestand-bodemgebruik-2017": LAND_USE,
    "cbs/bestand-bodemgebruik-2015": LAND_USE,
    "cbs/bestand-bodemgebruik-2010": LAND_USE,
    "rws/overstromingen-risicogebied": "flood floods flooding overstromingsrisico",
    "rws/overstromingen-gevarengebied": "flood floods flooding",
    "rws/nationaal-wegenbestand-wegen": "nwb wegennet",
    "rws/nationaal-wegenbestand-vaarwegen": "nwb waterway waterways",
    "rce/beschermde-gebieden-cultuurhistorie": "werelderfgoed unesco stadsgezicht stadsgezichten dorpsgezicht dorpsgezichten",
    "rvo/windsnelheden": "windenergie",
    "rvo/natura2000": "natuurgebied natuurgebieden",
  }).map(([pad, s]) => [pad, s.split(" ")]),
);
