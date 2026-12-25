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

/** Words that say nothing about the subject: dropped from questions and titles. */
export const IGNORED = words(
  "gebied gebieden gemeente gemeenten provincie provincies wijk wijken buurt buurten kaart kaarten kaartlaag laag " +
    "nationaal nationale landelijk landelijke ligt liggen lag staat staan heeft hebben zit zitten dichtbij omgeving regio " +
    "land grens grenzen lengte grootte oppervlakte hoogte meter gemiddelde actueel actuele huidige beschikbaar " +
    "geografische geo ogc inspire geharmoniseerd wfs wms geojson pdok bestand download volgens dataset ver afstand " +
    "dichtstbijzijnde nearest far area areas near nearby there any show find get map maps location locations national " +
    "netherlands dutch holland my live does this it are what is",
);

/**
 * Subject words too common to point at one set. They count only next to another word of the same title (in the
 * question); on their own no API covers them, so "inwoners per stedelijk gebied" does not find the sewers.
 */
export const COMMON = words(
  "aanvullende adres adressen basisregistratie beheer beperking beperkingen bescherming beschermd beschermde bevolking " +
    "bevolkingsaantal bevolkingsaantallen bodem deel dienst diensten eenheden eenheid energie europees europese " +
    "faciliteiten gebruik geometrie gesloten hoofd huis huizen industrie informatie infrastructuur installaties inwoners " +
    "jaar jaren kilometer kilometers klimaat koude kwetsbaar kwetsbare landbouw maatregelen management milieu namen natuur " +
    "netwerk netwerken omgevingswet overheid overheden overheidsdiensten productie richtlijn service soorten statistiek statistieken " +
    "statistics stedelijk stedelijke stelsel systeem systemen verkeer verspreiding voorziening voorzieningen warmte water " +
    "waterstaat wind woning woningen sea zee zone zones network",
);

/** Words that count only when the question has no other one; alone they mean this one set (a word of `SYNONYMS`). */
export const WEAK: ReadonlyMap<string, string> = new Map([
  ["weg", "wegennet"],
  ["wegen", "wegennet"],
  ["road", "wegennet"],
  ["roads", "wegennet"],
  ["waterschap", "waterschapsgrens"],
  ["waterschappen", "waterschapsgrens"],
]);

/** Subjects that no other word in a question can make doubtful: "nationaal park De Hoge Veluwe". */
export const CERTAIN = words("natura2000 nationaalpark");

/** Phrases that must stay one word, on both sides (question and title). */
export const PHRASES: readonly [RegExp, string][] = [
  [/\bnatura[ -]?2000/g, "natura2000"],
  [/\bnational(?:e)? park(?:s|en)?\b|\bnationaal park\b/g, "nationaalpark"],
  [/\bland[ -]?use\b/g, "landgebruik"],
  [/\bwind ?speeds?\b/g, "windsnelheid"],
  [/\btrain stations?\b/g, "treinstation"],
  [/\b100 ?m(?:eter)?\b/g, "100m"],
  [/\bn2000\b/g, "natura2000"],
  // the marine set, only for who asks for it; before the next one
  [/\bkrm beschermde gebieden\b/g, "krm"],
  [/\bbeschermde? gebied(?:en)?\b/g, "beschermdgebied"],
  [/\bgeografische namen\b/g, "geografischenamen"],
  [/\b(?:rijks)?beschermde? (?=(?:stads|dorps)(?:gezicht|-))/g, ""],
  [/\bstads-(?= ?en dorpsgezicht)/g, "stadsgezicht "],
  [/\bwarmte[ -]?koude[ -]?opslag\b/g, "wko"],
  [/\bkaderrichtlijn water\b/g, "krw"],
  [/\bkaderrichtlijn mariene strategie\b/g, "krm"],
];

const LAND_USE = "landgebruik";

/** Extra words per API path: synonyms and English ones that the title does not have. */
export const SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries({
    "kadaster/bgt": "bgt",
    "rvo/gewaspercelen": "brp gewas gewassen landbouwpercelen akkers crop crops farmland agricultural",
    "prorail/spoorwegen": "spoor spoorlijn spoorlijnen treinstation treinstations treinspoor rails spoorwegovergang railway railways railroad railroads rail spoorovergang spoorovergangen",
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
    "rvo/wetlands": "ramsar",
    "rvo/natura2000": "natuurgebied natuurgebieden",
  }).map(([pad, s]) => [pad, s.split(" ")]),
);
