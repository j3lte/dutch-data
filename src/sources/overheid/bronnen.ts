/**
 * Curated registry of Dutch government open data sources: which API serves which need, how to access it, and
 * which sibling source (tools + skill) already wraps it. The data.overheid.nl catalog is the
 * long tail; these are the sources worth knowing by heart (several aren't in the catalog at all,
 * e.g. the Tweede Kamer OData API, or are listed there with stale URLs).
 *
 * `trefwoorden` drive overheid_route: lowercase, unaccented; a token matches a keyword when one is a
 * prefix of the other (min. 4 chars), so "inbraken" hits "inbraak", "kamerleden" hits "kamerlid". A word of the question
 * counts once per source, so more spellings of a keyword never add up.
 * `geverifieerd`: "live" = called from this skill's tests/exploration; "docs" = from the official docs
 * page only (the dev sandbox couldn't reach the host) — check `docs` before relying on details.
 */
import type { Source } from "../../core/tool.ts";
import { source as dso } from "../dso/index.ts";
import { source as kadaster } from "../kadaster/index.ts";

/** A topic with a known map: the ready `point` call that overheid_route gives for it. */
export interface KaartOnderwerp {
  naam: string;
  /** Dutch and English words that name the topic; they count on whole words only. */
  woorden: readonly string[];
  dataset: string;
  layer?: string;
  /** Words that belong to the topic once one of `woorden` names it, so that they do not count for another source. */
  samen?: readonly string[];
}

export interface Bron {
  id: string;
  naam: string;
  beheerder: string;
  wat: string;
  /** A word of the question counts with one of these only: its spellings do not add up (routing.ts). */
  trefwoorden: string[];
  /**
   * Words and phrases that count on whole words only, so plurals are written out. The English ones, because the prefix
   * and stem match of `trefwoorden` would let them hit Dutch words ("court" in "courtage"), and Dutch ones that a
   * shorter word in the question would hit ("verkeer" hits "verkeersongeluk", "verkeersongelukken", "verkeersdoden").
   */
  heleWoorden?: readonly string[];
  /**
   * Sibling source that already wraps this one: skill name, tool-name prefix and example tasks for those tools.
   * `<woorden>` in the first example is replaced by the question's content words.
   */
  skill?: {
    naam: string;
    tools: string;
    voorbeelden: string[];
    /**
     * The tool whose example the advice gives when one of these words counted, instead of the first example. With `bij`,
     * one of those single words must be in the question too.
     */
    voorbeeldBij?: readonly { tool: string; trefwoorden: readonly string[]; bij?: readonly string[] }[];
  };
  api: { type: string; basis: string; docs?: string; sleutel: string; voorbeeld?: string };
  /** data.overheid.nl organization slug, when the catalog mirrors this source's datasets */
  catalogusOrg?: string;
  /** catalog bronhouder label (authority), for sources whose datasets sit under another organization */
  catalogusBron?: string;
  /** words/phrases that mean the question is about another source (e.g. "eerste kamer" for the Tweede Kamer) */
  uitsluiten?: string[];
  /**
   * keywords that do not count when a word of `bij` occurs, or none of `zonder`; the source's other keywords still do. A
   * word of `behalve` switches the rule off.
   */
  tellenNiet?: readonly { trefwoorden: readonly string[]; bij?: readonly string[]; zonder?: readonly string[]; behalve?: readonly string[] }[];
  geverifieerd: "live" | "docs";
  let?: string;
  /** Map topics of this entry; on a tie of matched words the first wins. */
  onderwerpen?: readonly KaartOnderwerp[];
  /**
   * The source that covers this entry, when its tools need keys (not for an optional one, like RDW's app token): what
   * is said here follows which of them can be called, and the state of the required keys replaces api.sleutel.
   */
  keyed?: Pick<Source, "requiresEnv" | "keys" | "tools">;
}

const PARKEERGEBIEDEN = ["parkeerzone", "parkeerzones", "parkeergebied", "parkeergebieden", "parkeervergunning", "parkeervergunningen"];
// free spaces only as a phrase about parking: "bezetting" or "vrije plaatsen" alone is also about hospital beds or schools
const PARKEERBEZETTING = [
  "vrije parkeerplaats", "vrije parkeerplaatsen", "vrije parkeerplek", "vrije parkeerplekken", "parkeerplaats vrij", "parkeerplek vrij",
  "live parkeren", "bezetting parkeergarage", "bezetting van de parkeergarage", "bezetting van parkeergarages",
];
// the English parking words; they follow the same tellenNiet rule as PARKEREN
const PARKING = ["parking", "parking garage", "parking garages", "paid parking", "parking zone", "parking zones", "parking permit", "parking permits", "parking space", "parking spaces", "park and ride", "park-and-ride"];
const PARKEREN = ["parkeren", "parkeergarage", "betaald parkeren", "blauwe zone", "blauwe zones", ...PARKEERGEBIEDEN, ...PARKEERBEZETTING];

// the words of the sources that hold what was said, ruled, written into law or published: a question that names one is
// for them, whatever the subject, so other sources look at these lists too
const KAMER = {
  trefwoorden: [
    "tweede kamer", "kamerlid", "kamerleden", "fractie", "fracties", "partij", "commissie", "stemming", "stemmingen", "stemgedrag", "motie",
    "moties", "amendement", "kamervragen", "kamerstuk", "kamerstukken", "wetsvoorstel", "dossier", "debat", "plenair", "toezegging",
    "toezeggingen", "parlement", "staten-generaal", "stenogram", "handelingen", "nevenfuncties",
  ],
  heleWoorden: [
    "house of representatives", "dutch parliament", "parliament", "member of parliament", "members of parliament", "mp", "mps",
    "parliamentary", "parliamentary questions", "motion", "motions", "parliamentary question",
  ],
};
const RECHTSPRAAK = {
  trefwoorden: [
    "rechtspraak", "uitspraak", "uitspraken", "vonnis", "arrest", "jurisprudentie", "ecli", "rechter", "rechters", "raadsheer", "rechtbank",
    "hoge raad",
  ],
  heleWoorden: [
    "court", "courts", "court ruling", "court rulings", "rulings", "judgment", "judgments", "verdict", "judge", "judges", "case law",
    "supreme court", "district court", "court of appeal", "council of state",
  ],
};
const WETTEN = {
  trefwoorden: [
    "wet", "wetten", "wetgeving", "regelgeving", "wetsartikel", "artikel", "amvb", "bwb", "geldende",
  ],
  heleWoorden: [
    "law", "laws", "legislation", "statute", "statutes", "civil code", "criminal code",
  ],
};
const PUBLICATIES = {
  trefwoorden: [
    "staatscourant", "staatsblad", "gemeenteblad", "provinciaal", "waterschapsblad", "bekendmaking", "bekendmakingen", "publicatie",
    "verordening", "verkeersbesluit", "verkeersbesluiten", "vergunning", "omgevingsvergunning", "bouwvergunning", "regeling", "besluit",
    "officiele",
  ],
  heleWoorden: [
    "permit", "permits", "building permit", "building permits", "environmental permit", "environmental permits", "event permit",
    "event permits", "official announcements", "official publications", "government gazette", "municipal gazette", "traffic decision",
    "traffic decisions", "vergunningen in de buurt", "omgevingsvergunningen in de buurt", "official announcement", "official publication",
  ],
};
const RAAD = {
  trefwoorden: ["gemeenteraad", "raadsvoorstel", "raadsinformatie", "raadsvergadering", "raadsleden", "raadsbesluit", "statenvergadering", "provinciale staten", "waterschap", "wethouder", "openbesluitvorming", "motie", "amendement", "raadsvragen", "commissievergadering"],
  heleWoorden: ["city council", "municipal council", "town council", "provincial council", "council meeting", "council meetings", "council documents", "council proposal", "council proposals", "councillor", "councillors", "alderman", "aldermen", "water board", "water boards", "council document"],
};
const EERSTE_KAMER = {
  trefwoorden: ["eerste kamer", "senaat", "senator", "senatoren", "eerstekamer"],
  heleWoorden: ["senate", "dutch senate", "senators", "upper house"],
};
const AANBESTEDINGEN = {
  trefwoorden: ["aanbesteding", "aanbestedingen", "tender", "tenders", "tenderned", "overheidsopdracht", "overheidsopdrachten", "gunning", "inkoop"],
  heleWoorden: ["public tender", "public tenders", "procurement", "public procurement", "contract notice", "contract notices", "government contracts", "government contract"],
};
const words = (b: { trefwoorden: readonly string[]; heleWoorden: readonly string[] }) => [...b.trefwoorden, ...b.heleWoorden];

// a question for rulings, motions or monuments is about those, also when it names permits nearby or permits to build
const OTHER_SUBJECT = ["uitspraak", "uitspraken", "rechtbank", "motie", "moties", "rijksmonument", "rijksmonumenten"];

// "verkoeling" alone is also the weather, a swim or the labour market: on this map green or water gives it. Water, a park
// and one tree are places to cool down at too, so those count only as what cools: "door het water", "geeft het park"
const GROEN = ["groen", "green", "bomen", "trees"];
const KOELERS = ["water", "park", "parken", "boom", "groene", "groenvoorziening", "groenvoorzieningen"];
const VERKOELING_DOOR = ["door", "geeft", "geven"].flatMap((v) => ["", "het ", "de ", "een "].flatMap((l) => KOELERS.map((w) => `${v} ${l}${w}`)));

// "geluidbelasting van het wegverkeer" and its other forms
const WEGVERKEER_GELUID = ["geluidbelasting", "geluidsbelasting"].flatMap((w) => ["", "van ", "van het ", "door ", "door het "].map((v) => `${w} ${v}wegverkeer`));

// how loud it is; a map asked for by name (GELUIDKAART) is no measure
const GELUID_WEG = ["wegverkeerslawaai", "verkeerslawaai", "geluid van wegverkeer", "geluid van het wegverkeer", ...WEGVERKEER_GELUID, "road noise", "traffic noise"];
const GELUID_TOTAAL = ["geluidbelasting", "geluidsbelasting", "geluidniveau", "geluidsniveau", "hoeveel geluid", "decibel", "noise level", "noise levels"];
const GELUIDKAART = ["geluidkaart", "geluidskaart", "geluidkaarten", "geluidskaarten", "noise map", "noise maps"];

// road noise comes before all noise: its phrases are the narrower ones; soil, groundwater and heights are bodem's
const KAART_ONDERWERPEN: readonly KaartOnderwerp[] = [
  {
    naam: "stedelijk hitte-eiland",
    woorden: ["hitte-eiland", "hitte eiland", "hitte-eilandeffect", "hitte eiland effect", "hittekaart", "heat island", "heat islands", "urban heat", "heat map of the city"],
    dataset: "30398-stedelijk-hitte-eiland-effect--uhi--in-nederland",
  },
  {
    naam: "verkoeling door groen en water",
    woorden: ["verkoeling", "verkoelend effect", "verkoelende effect", "verkoeling door groen", "cooling effect of green", "cooling effect of water", "cooling by green", "cooling by water"],
    samen: [...GROEN, ...KOELERS, "blauw", "blue"],
    dataset: "30399-verkoelend-effect-van-groen-en-blauw",
  },
  {
    naam: "geluid van wegverkeer (Lden)",
    woorden: GELUID_WEG,
    dataset: "5589-geluid-in-nederland-van-wegverkeer--lden-",
    layer: "rivm_20250101_Geluid_lden_wegverkeer_2022",
  },
  {
    naam: "totaal van alle bronnen samen, niet van één bron (geluid, Lden)",
    woorden: [...GELUID_TOTAAL, ...GELUIDKAART],
    samen: ["verkeer", "snelweg", "traffic"],
    dataset: "7133-geluid-in-nederland--lden-",
    layer: "rivm_Geluid_lden_allebronnen_actueel",
  },
];

// no ready topic for flood depth: there is a map per flood scenario, and the caller has to choose one
export const OVERSTROMING = ["overstromingsdiepte", "overstromingsdiepten", "waterdiepte bij overstroming", "waterdiepte bij een overstroming", "flood depth", "flood depths"];
const KAART_WOORDEN = [...KAART_ONDERWERPEN.flatMap((o) => o.woorden), ...OVERSTROMING];

// "hoeveel decibel mag een warmtepomp maken" asks for a rule: the word for it stands beside the noise. "Welk geluidsniveau
// mag ik verwachten" does not
const GELUID_REGEL = [
  "geluid mag",
  ...["geluid", "decibel", "geluidniveau", "geluidsniveau", "geluidbelasting", "geluidsbelasting", "noise", "noise level", "noise levels"].flatMap((w) => [
    ...["mag een", "mag het", "mag mijn", "mag de", "mogen", "toegestaan", "is toegestaan", "allowed", "is allowed", "are allowed", "are permitted"].map((r) => `${w} ${r}`),
    ...["mag", "mag de", "mag het", "toegestaan", "toegestane", "allowed", "permitted"].map((r) => `${r} ${w}`),
  ]),
];

// nuisance that is about noise: "hinder" alone is also roadworks, drugs or the civil code. Traffic and trains are hindered
// themselves, so they count only as the cause; what else rivm_health measures (rivm/measures.ts) counts anywhere.
const HINDER_VERKEER = [
  "noise nuisance", "noise annoyance",
  ...["hinder van", "hinder door"].flatMap((h) =>
    ["verkeer", "het verkeer", "wegverkeer", "het wegverkeer", "treinverkeer", "het treinverkeer", "treinen", "de trein", "de treinen"].map((w) => `${h} ${w}`),
  ),
  "ernstige hinder treinverkeer",
  ...["nuisance from", "annoyance from", "annoyed by"].flatMap((h) => [`${h} trains`, `${h} the trains`]),
];
const HINDER = ["hinder", "nuisance", "annoyance", "annoyed"];
const HINDER_BRONNEN = [
  "geluid", "lawaai", "verkeerslawaai", "vliegverkeer", "vliegtuig", "vliegtuigen", "windturbine", "windturbines", "windmolen", "windmolens", "buren",
  "noise", "neighbours", "neighbors", "aircraft", "wind turbine", "wind turbines",
];
const GELUIDHINDER = ["geluidhinder", "geluidshinder"];
// who asks what the Kamer or a judge said about a subject, or for a law or a permit, wants that, not the figures
const ELDERS = [
  ...words(KAMER), ...words(RECHTSPRAAK), "kamer", "raadsvragen", "ruling", "rijksmonument", "rijksmonumenten",
  "wet", "wetten", "law", "laws", "vergunning", "vergunningen", "permit", "permits",
];
// words that a question about nuisance also uses for something else: a tennis court, a dossier with figures, "officiële
// cijfers". They only point elsewhere in a phrase
const HINDER_DUBBELZINNIG = new Set([
  "court", "courts", "motion", "dossier", "commissie", "partij", "publicatie", "provinciaal", "officiele", "official publication", "official publications",
]);
const SAID_RULED_OR_PUBLISHED = [...ELDERS, ...words(WETTEN), ...words(PUBLICATIES)].filter((w) => !HINDER_DUBBELZINNIG.has(w));
// a disruption hinders the trains, and does not make them a nuisance
const HINDER_ANDERS = [
  ...SAID_RULED_OR_PUBLISHED,
  "in court", "motion on", "motion about", "bw", "wetboek", "besluiten", "regelingen", "raad", "gemeenteraad", "politie", "police",
  "storing", "werkzaamheden",
];

// money from the state; "van het Rijk" alone is also whose building it is, and permits and schoolbooks are received too. So
// it takes an amount beside the verb ("hoeveel kreeg", "geld van het Rijk") and somebody who receives it
const FROM_STATE = ["from the state", "from the government", "from the central government", "from the national government"];
const VAN_HET_RIJK = ["van het rijk", ...FROM_STATE];
const RIJKSFINANCIEN = {
  trefwoorden: ["rijksbegroting", "rijksuitgaven", "suppletoire", "rijksfinancien", "miljoenennota", "begrotingsstaat", "budgettaire", "subsidie", "subsidies", "subsidieontvanger", "financiele instrumenten", "ontvanger", "begroting", "fiscale regeling", "fiscale regelingen", "zbo", "zelfstandig bestuursorgaan", "zelfstandige bestuursorganen"],
  heleWoorden: ["national budget", "government budget", "state budget", "central government budget", "budget of the ministry", "government spending", "government expenditure", "subsidy", "subsidy recipients", "subsidy recipient", ...VAN_HET_RIJK],
};
const KRIJGT = ["kreeg", "kregen", "krijgt", "krijgen", "ontving", "ontvingen", "ontvangt", "ontvangen"];
const BEDRAG = [
  ...["hoeveel", "wat", "geld", "euro", "bedrag", "bedragen", "bijdrage", "bijdragen", "steun"].flatMap((a) =>
    [...KRIJGT, "heeft", "hebben", "gaat", "ging", "van het rijk"].map((v) => `${a} ${v}`),
  ),
  "money", "funding", "euros", "most from",
  ...["did", "does", "do", "has", "have", "was", "were"].map((w) => `how much ${w}`),
];
const ONTVANGST = [
  ...KRIJGT, "gekregen", "van het rijk naar",
  ...["receive", "receives", "received", "get", "gets", "got", "paid", "money", "funding", "most"].flatMap((v) => FROM_STATE.map((f) => `${v} ${f}`)),
];
// "how much do I get" asks for the reader's own data or allowance
const GELD_ANDERS = [...ELDERS, "aanbesteding", "aanbestedingen", "tender", "tenders", "i get", "i got"];

/** What is in the soil or the groundwater: no source of the BRO tools has it. */
const POLLUTION = [
  "bodemverontreiniging", "verontreiniging", "verontreinigd", "verontreinigde", "pfas", "asbest", "asbestos", "lood", "lead", "olie", "diesel", "sanering", "bodemsanering", "vervuiling", "vervuild", "vervuilde", "pollution", "polluted", "contamination", "contaminated",
  "nitraat", "nitrate", "schoon", "clean", "metals", "metalen",
];
/** Asks which ground lies somewhere. */
const WHICH_GROUND = [
  "in de ondergrond", "wat voor grond", "soort grond", "welke grond zit", "welke grond ligt", "op welke grond staat mijn", "op welke grond is mijn huis", "op welke grond is mijn woning", "uit welke grond bestaat", "welke grond heb ik in",
  "wat voor bodem", "welke bodem", "soort bodem", "wat is de bodem", "in the ground", "under the ground",
];
const SOILS = ["kleigrond", "veengrond", "zandgrond", "kleibodem", "veenbodem", "zandbodem"];
/** Phrases are matched without punctuation: "t o v nap" is t.o.v. NAP. */
const NAP_HEIGHT = ["meter boven nap", "meter onder nap", "t o v nap", "ten opzichte van nap", "above nap", "below nap"];
/** Names of the layers in the ground: they give way to the same subjects as the other weak words of the soil. */
const LAYERS = [
  "grondlaag", "grondlagen", "bodemlaag", "bodemlagen", "aardlaag", "aardlagen", "veenlaag", "veenlagen", "kleilaag", "kleilagen", "zandlaag", "zandlagen",
  "soil layers", "peat layer", "peat layers", "clay layer", "clay layers", "sand layer", "sand layers", "geological layers",
];
/** These words say that a "grondlaag" lies in the ground: it is also the word for a coat of primer. */
const LIES_BELOW = ["onder", "meter", "diepte", "dikte", "zit er", "ligt er", "hoe dik is"];
/** Asks what lies under a place: a permit, pipes or the size of the parcel beside it does not change that. */
const LIES_UNDER = ["zit er onder", "zitten er onder", "ligt er onder", "liggen er onder", "layers are under", "layers lie under", "layer is under", "layer lies under"];
/** How well the ground conducts electricity. How well it lets water through (doorlatendheid, hydraulic conductivity) is another subject. */
const CONDUCTIVITY = ["elektrische geleidbaarheid", "electrical conductivity"];
/** What conducts is then the ground, also when a place beside it is named after a river. */
const THE_GROUND = ["bodem", "ondergrond", "grond", "grondwater", "sondering", "sonderingen", "cpt", "cpts", "soil", "subsurface", "subsoil", "ground", "groundwater"];
/** Fresh or salt groundwater, or how it gets salt. */
const SALT_GROUNDWATER = [
  "verzilting", "salinisation", "salinization", "grondwater zout", "grondwater zoet", "grondwater brak", "zout grondwater", "zoute grondwater", "zoet grondwater", "zoete grondwater", "brak grondwater", "brakke grondwater",
  "salt groundwater", "salty groundwater", "saline groundwater", "fresh groundwater", "brackish groundwater", "groundwater salinity", "salinity of the groundwater", "salinity of the aquifer", "salinity of the aquifers",
  "zoet zout grensvlak", "zoet-zout grensvlak", "zoet-zoutgrens", "zoet-zoutgrensvlak",
  "grondwaterverzilting", "zoetwaterlens", "zoetwaterlenzen", "saltwater intrusion", "salt water intrusion", "freshwater lens", "freshwater lenses",
];
/** The formation resistance measurement by name, every form written out: no prefix matches these. */
const RESISTANCE_NAMES = [
  "formatieweerstand", "formatieweerstanden", "formatieweerstandonderzoek", "formatieweerstandonderzoeken", "formatieweerstandsonderzoek", "formatieweerstandsonderzoeken", "formatieweerstanddossier", "formatieweerstanddossiers",
  "formation resistance", "formation resistances", "geo-ohmkabel", "geo-ohmkabels", "geo-ohm cable", "geo-ohm cables",
];
/** Measured along a well, over the years: bodem_resistivity. */
const FORMATION_RESISTANCE = [...RESISTANCE_NAMES, ...SALT_GROUNDWATER];
/** Heat, or a metal: another conductivity, in the ground too. */
const OTHER_CONDUCTIVITY = ["warmte", "thermische", "thermal", "koper", "copper", "metaal", "metalen", "metal", "metals"];
/** What conducts, or what gets salt, is then not the ground. */
const NOT_THE_GROUND = [
  "beton", "staal", "aluminium", "concrete", "steel", "aluminum", "lake", "lakes",
  "oppervlaktewater", "zeewater", "drinkwater", "kraanwater", "zwemwater", "regenwater", "afvalwater", "rivier", "kanaal", "sloot", "rijn", "maas", "waal", "ijssel", "ijsselmeer", "waterkwaliteit",
  "surface water", "sea water", "seawater", "drinking water", "tap water", "river", "rhine", "meuse", "canal", "water quality",
];
/** Surface water that gets salt, besides what `NOT_THE_GROUND` names. Sluis, Beek and Port Zelande are places: those words only in a phrase. */
const SALT_SURFACE_WATER = [
  "rivieren", "rivers", "kanalen", "canals", "sloten", "ditches", "meren", "zee", "sea", "estuarium", "estuary", "boezem", "rivierwater", "rijnwater", "maaswater", "boezemwater", "rivierafvoer", "zeesluis", "waterstand", "waterstanden",
  "markermeer", "haringvliet", "noordzeekanaal", "rijnkanaal", "waterweg", "lek", "westerschelde", "oosterschelde", "waddenzee", "noordzee", "grevelingenmeer", "volkerak",
  "inlaatwater", "polderwater", "de sluis", "een sluis", "sluizen", "de haven", "een haven", "haven van", "havens", "de beek", "een beek", "beken", "de plas", "een plas", "plassen", "de vaart", "een vaart", "vaarten",
  "schelde", "hollands diep", "veerse meer", "lauwersmeer", "estuaries", "the lock", "a lock", "locks", "the port", "a port", "port of", "harbour", "stream", "streams", "pond", "ponds", "waterway", "waterways", "scheldt",
];
const PRICE = ["price", "prices", "prijs", "prijzen", "hectare"];
const PIPES = ["kabel", "kabels", "leidingen", "cables"];
/** Every combination as a phrase: "hoe hoog is" + "dit" + "gebouw". */
function phrases(asks: readonly string[], which: readonly string[], things: readonly string[]): string[] {
  return asks.flatMap((a) => which.flatMap((w) => things.map((t) => `${a} ${w} ${t}`)));
}
const WHICH = ["het", "dit", "dat", "een", "mijn", "ons", "de", "die", "deze", "onze"];
const WHICH_EN = ["the", "this", "that", "a", "my", "our"];
const OBJECTS = ["gebouw", "pand", "huis", "woning", "flat", "flatgebouw", "kantoorgebouw", "toren", "kerk", "kerktoren", "monument", "boom"];
const OBJECTS_EN = ["building", "house", "flat", "tower", "church", "tree"];
/** How high something stands at a place, from the surface model of the AHN: the BAG has no heights. */
const OBJECT_HEIGHT = [
  // without "is" for the word order of "weet je hoe hoog dit gebouw is"
  ...phrases(["hoe hoog is", "hoe hoog", "hoogte van"], WHICH, OBJECTS),
  ...phrases(["hoe hoog zijn", "hoe hoog", "hoogte van"], ["de", "die", "deze"], ["gebouwen", "panden", "huizen", "woningen", "flats", "torens", "bomen"]),
  ...phrases(["how tall is", "how high is", "how tall", "how high", "height of"], WHICH_EN, OBJECTS_EN),
  "hoogte gebouw", "steekt het gebouw", "tree height", "ahn surface model", "digital surface model", "actueel hoogtebestand",
];
const OBJECT_HEIGHT_WORDS = ["gebouwhoogte", "gebouwhoogtes", "boomhoogte", "boomhoogtes"];
/** The most a plan allows. */
const ALLOWED_HEIGHT = [
  ...phrases(["maximale hoogte van", "max hoogte van", "toegestane hoogte van"], WHICH, OBJECTS),
  ...phrases(["maximum height of", "max height of", "permitted height of", "allowed height of"], WHICH_EN, OBJECTS_EN),
];
const RULINGS_AND_LAWS = [
  "rechtspraak", "volgens de rechter", "zegt de rechter", "zei de rechter", "van de rechter", "rechtbank", "uitspraak", "uitspraken", "vonnis", "arrest", "jurisprudentie", "court ruling", "court rulings", "court case", "court say", "case law",
  "wet", "wettelijk", "wettelijke", "wetboek", "burenrecht", "law",
];
const PAPERS = [
  "motie", "moties", "amendement", "amendementen", "debat", "raadsvoorstel", "raadsvoorstellen", "raadsbesluit", "gemeenteraad", "raadsvragen", "kamervragen", "bezwaar", "besluit", "besluiten", "bekendmaking", "bekendmakingen", "verordening", "apv", "aanbesteding", "aanbestedingen",
];
/**
 * Beside a height these ask for a rule, a paper, an amount of money or an average, not for the height at one point.
 * No bare word that is also in a street name (Max Euweplein) or beside a real height ("het huis dat ik huur").
 */
const NOT_MEASURED = [
  "max hoogte", "max height", "maximaal", "maximale", "maximum", "toegestaan", "toegestane", "allowed", "permitted", "legal", "mag bouwen", "mag ik bouwen", "mag zijn", "mag worden",
  "regels", "rules", "regulations", "zoning", "bouwbesluit", "erfgrens", "kapvergunning", ...RULINGS_AND_LAWS,
  ...PAPERS, "subsidie", "subsidies",
  ...PRICE, "geprijsd", "waarde", "value", "woz", "gewaardeerd", "getaxeerd", "belast", "verzekerd", "verzekering", "hypotheek", "de huur", "huur van", "huurprijs", "kosten", "servicekosten", "energierekening", "toeslag",
  "tax", "taxed", "the rent", "mortgage", "cost", "costs", "insurance", "bill",
  "gemiddeld", "gemiddelde", "average", "gemeenten", "municipalities", "per gemeente", "per wijk", "per buurt", "per provincie", "per municipality",
];
/** The laser points of the AHN. */
const POINTS = ["point cloud", "point clouds", "laz bestand", "laz bestanden", "laz file", "laz files", "laz tile", "laz tiles"];
const POINT_WORDS = ["puntenwolk", "puntenwolken", "pointcloud", "laserpunten", "laz", "copc", "lidardata"];
const AHN_VERSIONS = ["ahn2", "ahn3", "ahn4", "ahn5", "ahn6"];
/** "lidar" alone is a device (police, cars, weather, phones); beside one of these it is the data. "data" itself is a stop word, hence the phrases. */
const LIDAR_DATA = [
  ...POINTS, ...POINT_WORDS, ...AHN_VERSIONS, "ahn", "lidar data", "lidardata", "lidar dataset", "lidar download", "download lidar", "download the lidar", "lidar downloaden", "punten downloaden", "lidar scan", "hoogtekaart", "tegel", "tegels", "tile", "tiles", "lidar points", "bestand", "bestanden", "file", "files", "hoogtedata", "hoogtegegevens",
];
/** Beside these the question is about a purchase or a paper. No bare word that is also a street or a village. */
const BOUGHT_OR_WRITTEN = [
  ...PAPERS, "tender", "tenders", "tenderned", "procurement", "inkoop", "contract", "contracts", "octrooi", "octrooien", "patent", "patents", "patenten", "patentaanvraag", "kamerbrief", "kamerbrieven", "kamerstuk", "kamerstukken", "parliament",
  "woo", "algoritme", "algoritmes", "algoritmeregister", "algorithm", "algorithms", "subsidie", "subsidies",
];
/**
 * Beside these, salt groundwater is the subject of politics, a purchase, a ruling, money or another source's figures. Not
 * "dossier": the measurements are in dossiers too.
 */
const TALKED_ABOUT = [
  ...SAID_RULED_OR_PUBLISHED, ...words(RAAD), ...words(EERSTE_KAMER), ...words(RIJKSFINANCIEN), ...words(AANBESTEDINGEN), ...BOUGHT_OR_WRITTEN, ...RULINGS_AND_LAWS,
  "commissie", "motion", "council", "gemeenteraden", "waterschappen", "wethouders", "wetsvoorstellen", "omgevingsvisie", "omgevingsvisies", "waterschapsverordening", "cbs", "statistiek", "statistics", "knmi", "neerslag", "neerslagtekort", "rainfall", "raad van state",
];
/** What a plan or permit allows is a rule. */
const PLAN = [
  "omgevingswet", "omgevingsplan", "omgevingsplannen", "omgevingsverordening", "bestemmingsplan", "bestemmingsplannen", "bouwhoogte", "goothoogte", "zoning plan", "vergunning", "vergunningen", "omgevingsvergunning", "omgevingsvergunningen", "permit", "permits",
];
/** Names of the 3D model of the ground. */
const GROUND_MODEL = [
  "ondergrondmodel", "ondergrondmodellen", "subsurface model", "subsurface models", "model of the subsurface", "model van de ondergrond", "modellen van de ondergrond", "opbouw van de ondergrond",
  "3d model ondergrond", "3d-model ondergrond", "3d-model van de ondergrond", "3d-modellen van de ondergrond",
];

/** The layers that carry or hold back groundwater. */
const AQUIFERS = [
  "watervoerend pakket", "watervoerende pakket", "watervoerende pakketten", "watervoerende laag", "watervoerende lagen", "waterscheidende laag", "waterscheidende lagen", "aquifer", "aquifers", "aquitard", "aquitards",
];
/** What the groundwater is like, which the models do not know and bodem_resistivity measures. */
const SALT_OR_FRESH = [
  "ec", "zout", "zoute", "zouter", "zoutwater", "zoutgehalte", "chloride", "zoet", "zoete", "zoetwater", "brak", "brakke", "verzilt", "verzilten", "chloridegehalte",
  "salt", "salty", "saltier", "saltwater", "saline", "salinity", "fresh", "freshwater", "brackish", ...SALT_GROUNDWATER.filter((w) => !w.includes(" ")),
];
/** Beside a word of `SALT_OR_FRESH` these ask what the water in the ground is like. */
const WATER_IN_THE_GROUND = ["grondwater", "groundwater", ...AQUIFERS];
/** How well water flows through the layers: REGIS II. Not the electrical kind: "conductivity" and "geleidbaarheid" alone say too little. */
const HYDRAULIC = [
  ...AQUIFERS, "doorlaatvermogen", "doorlaatfactor", "kd-waarde", "kd-waarden", "kh en kv", "kh and kv", "hydraulic conductivity", "hydraulic conductivities", "hydraulische geleidbaarheid", "weerstand in dagen", "resistance in days", "regis ii", "regis-ii",
  "hydrogeologie", "hydrogeologisch", "hydrogeologische", "hydrogeology", "hydrogeological", "geohydrologie", "geohydrologisch", "geohydrologische", "geohydrology", "geohydrological",
];
/** Mostly about the ground, so an address beside it is enough, but also said of materials (`MATERIALS`). */
const PERMEABLE = [
  "doorlatendheid", "doorlatendheden", "waterdoorlatendheid", "doorlatende laag", "doorlatende lagen", "waterdoorlatende laag", "waterdoorlatende lagen", "permeability", "permeabiliteit", "transmissiviteit", "transmissivity",
];
/** Just as often about glass, walls, pipes and rivers: these count only beside a word of `IN_THE_GROUND`. */
const HYDRAULIC_LOOSE = [
  "k-waarde", "k-waarden", "c-waarde", "c-waarden", "hydraulic resistance", "hydraulische weerstand", "scheidende laag", "scheidende lagen",
];
/** How well water flows, said without naming an aquifer: also beside salt or fresh this is about REGIS II. */
const FLOW = [...HYDRAULIC.filter((w) => !AQUIFERS.includes(w)), ...PERMEABLE, ...HYDRAULIC_LOOSE];
/** Holes in the ground that are named as such: bodem_nearby finds them. */
const HOLES = ["boringen", "grondboring", "grondboringen", "sondering", "sonderingen", "drillings", "cpt", "cpts", "cone penetration"];
/** What a CPT measures, without the word CPT: bodem_nearby finds one, bodem_cpt has the values. */
const CONE = ["conusweerstand", "conusweerstanden", "wrijvingsgetal", "wrijvingsgetallen", "sondeergrafiek", "sondeergrafieken", "plaatselijke wrijving", "cone resistance", "friction ratio", "local friction", "sleeve friction"];
/** Words that say that the question is about the ground. */
const IN_THE_GROUND = [
  ...HYDRAULIC, ...LAYERS, "ondergrond", "bodem", "grond", "grondwater", "pakket", "pakketten", "deklaag", "zand", "klei", "veen", "zandgrond", "kleigrond", "veengrond", "diepte",
  "subsurface", "underground", "ground", "soil", "groundwater", "sand", "clay", "peat", "depth", "formatie",
];
/** What else has a k-value or lets water through. */
const MATERIALS = [
  "asfalt", "asphalt", "beton", "concrete", "baksteen", "regenjas", "regenjassen", "jas", "tent", "textiel", "glas", "glass", "raam", "ramen", "window", "windows", "gevel", "muur", "wall", "dak", "roof", "vloer", "vloeren", "vloerisolatie", "isolatie", "insulation",
  "membraan", "membrane", "magnetic", "magnetische", "leiding", "leidingen", "pipe", "pipes", "verf", "paint", "coffee", "bestrating", "klinkers", "tegels", "paving",
];
/** These say that it is about the ground all the same, such as the ground under a floor. */
const OF_THE_GROUND = ["ondergrond", "van de bodem", "van de grond", "van het zand", "van de klei", "subsurface", "of the ground", "of the soil", ...HYDRAULIC];

// Words about the past of a place. Alone they say little ("uitgesplitst per regeling", "vroeger was het kouder"), so
// they count beside a thing that has an address, and never in a count, a monument or a permit.
const PAST = ["gesplitst", "splitsing", "samengevoegd", "gesloopt", "geschiedenis", "vroeger", "voorheen", "heette", "history", "split", "merged", "demolished", "former", "formerly"];
const ADDRESSED = [
  "adres", "adressen", "pand", "panden", "gebouw", "gebouwen", "woning", "woningen", "huis", "appartement", "appartementen", "verblijfsobject", "straat", "straatnaam", "laan", "plein", "gracht", "kade", "boulevard",
  "address", "building", "home", "house", "apartment", "apartments", "flat", "property", "street",
];
const NOT_ONE_PAST = ["hoeveel woningen", "hoeveel panden", "hoeveel huizen", "hoeveel gebouwen", "hoeveel adressen", "how many", "monument", "monumenten", "rijksmonument", "rijksmonumenten", "vergunning", "sloopvergunning", "permit"];

export const BRONNEN: readonly Bron[] = [
  {
    id: "cbs",
    naam: "CBS StatLine",
    beheerder: "Centraal Bureau voor de Statistiek",
    wat: "Officiële statistiek (~6 000 tabellen): bevolking, leeftijd, herkomst, migratie, arbeid, werkloosheid, inkomen, woningen, WOZ, prijzen/inflatie, economie, zorg, onderwijs, energie, verkeer, per gemeente/wijk/buurt.",
    trefwoorden: [
      "cbs", "statline", "statistiek", "bevolking", "inwoners", "leeftijd", "geboorte", "sterfte", "herkomst", "migratie",
      "immigratie", "emigratie", "nationaliteit", "huishoudens", "werkloosheid", "werkgelegenheid", "banen", "arbeid",
      "inkomen", "armoede", "uitkering", "bijstand", "woningen", "woningvoorraad", "woz", "huizenprijzen", "koopwoningen",
      "inflatie", "consumentenprijzen", "prijzen", "economie", "bbp", "faillissement", "bedrijven", "toerisme", "overnachtingen",
      "kerncijfers", "wijken", "buurten", "gemeenten", "provincies", "corop", "gebiedsindeling", "energieverbruik",
      "gezondheid", "levensverwachting", "zorgkosten", "jeugdzorg", "wmo", "onderwijsniveau", "opleidingsniveau", "landbouw", "veestapel",
    ],
    heleWoorden: ["statistics netherlands", "population", "inhabitants", "residents", "households", "immigration", "emigration", "immigrants", "births", "unemployment", "employment", "income", "poverty", "inflation", "consumer prices", "house prices", "housing stock", "gdp", "economy", "bankruptcies", "tourism", "livestock", "companies", "household", "per huishouden", "inhabitant", "resident", "immigrant", "birth", "bankruptcy", "house price", "consumer price"],
    skill: { naam: "cbs-data", tools: "cbs_*", voorbeelden: ["zoek StatLine-tabellen op '<woorden>' en haal waarden per gemeente op", "bevolking/kerncijfers van een gemeente (bv. Utrecht)", "kerncijfers wijken en buurten (bv. buurt Jordaan)"] },
    api: { type: "OData v4 (v3 fallback)", basis: "https://datasets.cbs.nl/odata/v1/CBS/<tabel>", docs: "https://www.cbs.nl/nl-nl/onze-diensten/open-data", sleutel: "geen" },
    catalogusOrg: "centraal-bureau-voor-de-statistiek",
    geverifieerd: "live",
  },
  {
    id: "politie",
    naam: "Politie open data",
    beheerder: "Politie (via CBS dataderden) + api.politie.nl",
    wat: "Geregistreerde misdrijven en overlast per gemeente/wijk/buurt (maandelijks), ophelderingen, reactietijden; live: opsporingsberichten, vermisten, politienieuws, wijkagenten, bureaus.",
    trefwoorden: [
      "politie", "misdrijven", "misdrijf", "criminaliteit", "inbraak", "woninginbraak", "diefstal", "fietsendiefstal",
      "geweld", "mishandeling", "fraude", "cybercrime", "overlast", "aangifte", "opheldering", "reactietijd", "veiligheid",
      "veilig", "gezocht", "opsporing", "opsporingsbericht", "vermist", "vermiste", "wijkagent", "politiebureau",
    ],
    heleWoorden: ["police", "police station", "police stations", "crime", "crimes", "burglary", "burglaries", "theft", "thefts", "robbery", "robberies", "violence", "assault", "missing persons", "wanted persons", "missing person", "wanted person"],
    skill: { naam: "politie-data", tools: "politie_*", voorbeelden: ["geregistreerde misdrijven per maand voor '<woorden>' (gemeente/wijk/buurt)", "buurtprofiel voor een adres (bv. Damrak 1 Amsterdam)", "opsporingsberichten / vermisten bij een plaats (bv. Utrecht)"] },
    api: { type: "OData v3 + REST", basis: "https://dataderden.cbs.nl/ODataApi/OData/<tabel> · https://api.politie.nl/v5", docs: "https://data.politie.nl", sleutel: "geen" },
    catalogusOrg: "centraal-bureau-voor-de-statistiek-derden",
    geverifieerd: "live",
  },
  {
    id: "tweede-kamer",
    naam: "Tweede Kamer Gegevensmagazijn",
    beheerder: "Tweede Kamer der Staten-Generaal",
    wat: "Kamerleden, fracties, commissies, stemmingen, moties, amendementen, Kamervragen, Kamerstukken, dossiers/wetsvoorstellen, agenda, debatten, verslagen (stenogrammen), toezeggingen. Niet in de data.overheid.nl-catalogus.",
    trefwoorden: KAMER.trefwoorden,
    heleWoorden: KAMER.heleWoorden,
    uitsluiten: ["eerste kamer", "senaat", "senator", "senatoren", "verkiezingsuitslag", "verkiezingsuitslagen", "senate", "election result", "election results"],
    skill: { naam: "tweede-kamer", tools: "tk_*", voorbeelden: ["moties, stemmingen en Kamerstukken over '<woorden>'", "stemgedrag van een fractie (bv. VVD)", "volledige tekst van Kamerstukken doorzoeken (bv. woningbouw)"] },
    api: { type: "OData v4", basis: "https://gegevensmagazijn.tweedekamer.nl/OData/v5", docs: "https://opendata.tweedekamer.nl", sleutel: "geen" },
    geverifieerd: "live",
  },
  {
    id: "officiele-publicaties",
    naam: "Officiële publicaties (KOOP SRU)",
    beheerder: "KOOP",
    wat: "Officiële bekendmakingen: Gemeenteblad, Provinciaal blad, Waterschapsblad, Blad gemeenschappelijke regeling, Staatscourant, Staatsblad en Tractatenblad; verordeningen, regelingen en vergunningen (omgevingsvergunning, evenementenvergunning, verkeersbesluit).",
    trefwoorden: PUBLICATIES.trefwoorden,
    heleWoorden: PUBLICATIES.heleWoorden,
    tellenNiet: [
      // a residence or work permit is a figure about people, not a publication
      { trefwoorden: ["permit", "permits"], bij: ["residence permit", "residence permits", "work permit", "work permits"] },
      { trefwoorden: ["vergunningen in de buurt", "omgevingsvergunningen in de buurt"], bij: OTHER_SUBJECT },
      // "bouw" alone would hit this word by its prefix
      { trefwoorden: ["bouwvergunning"], bij: ["bouw"] },
    ],
    skill: { naam: "bekendmakingen", tools: "bekendmakingen_*", voorbeelden: ["bekendmakingen en vergunningen over '<woorden>' in Gemeenteblad of Staatscourant", "omgevingsvergunningen bij een adres of per gemeente (bv. Oudegracht Utrecht)", "tel bekendmakingen per gemeente, soort of blad (groepeerOp)", "tekst van één bekendmaking (bv. gmb-2026-594713)"] },
    api: {
      type: "SRU 2.0 (XML)",
      basis: "https://repository.overheid.nl/sru",
      docs: "https://data.overheid.nl/sites/default/files/dataset/b1b5e205-7162-48b2-b314-5ce75a94828c/resources/HandleidingSRU2.0.pdf",
      sleutel: "geen",
      voorbeeld: "https://repository.overheid.nl/sru?query=w.publicatienaam==Gemeenteblad AND cql.textAndIndexes=\"parkeren\"&maximumRecords=10",
    },
    geverifieerd: "live",
    let: "Gebruik eerst bekendmakingen_search en bekendmakingen_text; overheid_get alleen voor de rest (deelt de throttle). Kamerstukken, Handelingen en Kamervragen staan in dezelfde index maar horen bij tk_fulltext_search. Beperk altijd met w.publicatienaam (dt.type is de rubriek, bv. omgevingsvergunning); == is exact en hoofdlettergevoelig; sortBy alleen binnen CQL. maximumRecords ≤ 1000; alleen de eerste 10 000 treffers (startRecord ≥ 10 000 → 504): vernauw op datum. Fair use zonder getal, geen rate-limit-headers; storingen van minuten (time-outs, 500/504) komen voor.",
  },
  {
    id: "wetten",
    naam: "Basiswettenbestand (wetten.overheid.nl)",
    beheerder: "KOOP",
    wat: "Geldende landelijke wet- en regelgeving (wetten, AMvB's, ministeriële regelingen) met versies per datum.",
    trefwoorden: WETTEN.trefwoorden,
    heleWoorden: WETTEN.heleWoorden,
    skill: { naam: "wetten", tools: "wetten_*", voorbeelden: ["zoek de regeling of het artikel voor '<woorden>'", "lees een artikel (bv. artikel 3:4 Awb)", "wettekst zoals die gold op een datum (bv. 2020-01-01)"] },
    api: {
      type: "SRU 1.2 (XML) + XML-repository",
      basis: "https://zoekservice.overheid.nl/sru/Search?x-connection=BWB",
      docs: "https://data.overheid.nl/sites/default/files/dataset/ab78ba3f-bc07-49cc-95f2-0e23b8653181/resources/Handleiding%2BSRU%2BBWB.pdf",
      sleutel: "geen",
      voorbeeld: "https://zoekservice.overheid.nl/sru/Search?x-connection=BWB&operation=searchRetrieve&version=1.2&query=overheidbwb.titel any \"omgevingswet\"&maximumRecords=10",
    },
    geverifieerd: "live",
    let: "Gebruik de wetten_* tools: wetten_search (regeling zoeken op naam, afkorting of onderwerp, op een peildatum), wetten_text (artikel, zoekterm of inhoud van een versie; ook Juriconnect-ids jci1.31:c:BWBR… uit uitspraken), wetten_raw (eigen CQL). Lokale regelgeving (CVDR): x-connection=cvdr, niet in deze tools.",
  },
  {
    id: "rce",
    naam: "Rijksmonumentenregister",
    beheerder: "Rijksdienst voor het Cultureel Erfgoed (RCE)",
    wat: "Rijksmonumenten: of een adres of nummer beschermd is, functie, architect, bouwperiode en omschrijving; zoeken en tellen. Geen gemeentelijke of provinciale monumenten.",
    trefwoorden: ["monument", "monumenten", "rijksmonument", "rijksmonumenten", "monumentenregister", "erfgoed", "rce"],
    heleWoorden: ["national monument", "national monuments", "listed building", "listed buildings", "protected building", "protected buildings", "heritage"],
    api: { type: "SPARQL", basis: "https://api.linkeddata.cultureelerfgoed.nl/datasets/rce/cho/services/cho/sparql", docs: "https://monumentenregister.cultureelerfgoed.nl", sleutel: "geen" },
    geverifieerd: "live",
    skill: { naam: "rijksmonumenten", tools: "rce_*", voorbeelden: ["is een adres of nummer een rijksmonument (bv. Dam 9 Amsterdam)", "rijksmonumenten zoeken op plaats, functie, architect of rond een adres", "rijksmonumenten tellen per gemeente, provincie of functie"] },
  },
  {
    id: "roo",
    naam: "Register van Overheidsorganisaties",
    beheerder: "Logius",
    wat: "Overheidsorganisaties (gemeenten, provincies, waterschappen, ministeries, zbo's, samenwerkingsorganisaties): adres, contact, KvK, OIN, RSIN, webdomeinen, of ze nog bestaan, herindelingen en andere wijzigingen. Geen personen.",
    trefwoorden: ["overheidsorganisatie", "overheidsorganisaties", "organisatieregister", "bestuursorgaan", "zelfstandig bestuursorgaan", "zbo", "herindeling", "herindelingen", "gemeentefusie", "gemeentefusies", "fusie van gemeenten", "gemeenten fuseren", "adres van het ministerie", "adres ministerie", "adres van de provincie", "adres provincie", "adres van het waterschap", "adres waterschap", "bezoekadres", "postadres", "oin", "roo"],
    heleWoorden: ["government organisation", "government organisations", "government organization", "government organizations", "municipal merger", "municipal mergers", "visiting address", "visiting addresses", "postal address", "postal addresses", "address of the ministry", "ministries"],
    api: { type: "REST (JSON)", basis: "https://api-organisaties.overheid.nl/v1", docs: "https://api-organisaties.overheid.nl/v1/openapi.json", sleutel: "geen" },
    geverifieerd: "live",
    skill: { naam: "overheidsorganisaties", tools: "roo_*", voorbeelden: ["adres, telefoon, KvK of OIN van een gemeente, waterschap, ministerie of zbo", "bestaat een gemeente nog en wat is ermee gebeurd (herindelingen, ook aangekondigde)", "welke organisaties van een soort er zijn"] },
  },
  {
    id: "cbg",
    naam: "Geneesmiddeleninformatiebank",
    beheerder: "College ter Beoordeling van Geneesmiddelen (CBG)",
    wat: "In Nederland geregistreerde geneesmiddelen: werkzame stoffen, hulpstoffen, handelsvergunninghouder, met of zonder recept, vorm, links naar bijsluiter en SmPC. Geen prijzen, tekorten, vergoeding of medisch advies.",
    trefwoorden: ["geneesmiddel", "geneesmiddelen", "medicijn", "medicijnen", "medicatie", "bijsluiter", "bijsluiters", "rvg", "rvh", "werkzame stof", "hulpstoffen", "handelsvergunning", "geneesmiddeleninformatiebank", "cbg"],
    heleWoorden: ["medicine", "medicines", "medication", "prescription", "active ingredient", "active ingredients", "package leaflet", "package leaflets", "patient leaflet", "patient leaflets", "pharmaceuticals"],
    api: { type: "CSV", basis: "https://www.geneesmiddeleninformatiebank.nl/metadata.csv", docs: "https://www.geneesmiddeleninformatiebank.nl", sleutel: "geen" },
    geverifieerd: "live",
    skill: { naam: "geneesmiddelen", tools: "cbg_*", voorbeelden: ["welke medicijnen met een werkzame stof zijn er geregistreerd, met of zonder recept", "wat zit er in een medicijn (hulpstoffen, allergenen) en wie is de houder", "de bijsluiter van een medicijn of RVG-nummer"] },
  },
  {
    id: "dso",
    naam: "Omgevingswet (DSO) en Ruimtelijke plannen",
    beheerder: "Kadaster (DSO-LV)",
    wat: "Welke bouw- en omgevingsregels op een plek gelden: omgevingsplan, omgevings- en waterschapsverordening, omgevingsvisies, ontwerpen ter inzage en de oude bestemmingsplannen met bestemming, bouwvlak en maximale hoogtes. Geen juridisch advies.",
    trefwoorden: ["omgevingswet", "omgevingsplan", "omgevingsplannen", "bestemmingsplan", "bestemmingsplannen", "bestemming", "omgevingsverordening", "waterschapsverordening", "omgevingsvisie", "bouwregels", "bouwvlak", "bouwhoogte", "goothoogte", ...ALLOWED_HEIGHT, "ruimtelijke plannen", "vergunning voor de bouw", "omgevingsloket", "dso"],
    heleWoorden: ["zoning", "zoning plan", "zoning plans", "building height", "building rules", "environment and planning act", "environmental plan", "environmental plans", "land use plan", "land use plans"],
    tellenNiet: [
      { trefwoorden: ["vergunning voor de bouw"], bij: OTHER_SUBJECT },
      { trefwoorden: ALLOWED_HEIGHT, bij: [...RULINGS_AND_LAWS, ...PAPERS] },
    ],
    api: {
      type: "REST (JSON), twee API's",
      basis: "https://service.omgevingswet.overheid.nl/publiek/omgevingsdocumenten/api/presenteren/v8 · https://ruimte.omgevingswet.overheid.nl/ruimtelijke-plannen/api/opvragen/v4",
      docs: "https://developer.omgevingswet.overheid.nl",
      sleutel: "per API een eigen sleutel",
    },
    geverifieerd: "live",
    skill: { naam: "omgevingswet", tools: "dso_*", voorbeelden: ["dso_documents: welke plannen en regels op een adres gelden, ook ontwerpen ter inzage", "dso_rules: welke artikelen van het omgevingsplan op een adres gelden", "dso_zoning: bestemming, bouwvlak en maximale hoogte in oude bestemmingsplannen", "dso_text: de tekst van een artikel of plan lezen"] },
    keyed: dso,
  },
  {
    id: "kadaster",
    naam: "BAG-historie (Kadaster)",
    beheerder: "Kadaster",
    wat: "Wat een adres, pand of straat vroeger was, uit de BAG: eerdere oppervlakte, gebruiksdoel en status, splitsing of samenvoeging, sloop en wat er nu op die plek staat, en eerdere straatnamen, ook op een datum. Voor de gegevens van nu: pdok.",
    // what it says when nothing of the past is asked stays with bag-brk
    trefwoorden: ["vroegere straatnaam", "oude straatnaam", "voormalige straatnaam"],
    heleWoorden: [...PAST, "wat stond hier", "wat stond er eerst", "what stood here", "former street name", "former street names", "old street name"],
    tellenNiet: [{ trefwoorden: PAST, zonder: ADDRESSED, bij: NOT_ONE_PAST }],
    api: { type: "REST (HAL+JSON), BAG API Individuele Bevragingen", basis: "https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2", docs: "https://lvbag.github.io/BAG-API/", sleutel: "eigen sleutel" },
    geverifieerd: "live",
    skill: { naam: "kadaster", tools: "kadaster_*", voorbeelden: ["kadaster_history: wat een adres of pand vroeger was: oppervlakte, gebruik, splitsing, sloop", "kadaster_history met datum: hoe het op die dag geregistreerd stond"] },
    keyed: kadaster,
  },
  {
    id: "bodem",
    naam: "BRO (ondergrond)",
    beheerder: "TNO Geologische Dienst Nederland",
    wat: "Basisregistratie Ondergrond: grondsoort, grondwaterdiepte (model), maaiveldhoogte en de hoogte van een gebouw of boom op een punt, grondboringen met bodemlagen, sonderingen (CPT) met conusweerstand, wrijving en wrijvingsgetal over de diepte, soms ook de elektrische geleidbaarheid, en grondwaterstanden uit meetputten (peilbuizen) bij een plek, de lagen van het 3D-model GeoTOP, per laag hoe goed die water doorlaat (doorlatendheid, kD, weerstand; model REGIS II), en formatieweerstandonderzoek (elektrische weerstand over de diepte langs een put, voor zoet of zout grondwater). Geen advies over fundering, bouwen of verontreiniging.",
    trefwoorden: [
      "maaiveld", "maaiveldhoogte", "sondering", "sonderingen", "drillings", "borehole", "boreholes",
      "in de grond", "onder de grond", "voor ondergrond", ...WHICH_GROUND, "what is underground",
      "klei of veen", "veen of klei", "klei of zand", "zand of klei", "veen of zand", "zand of veen", "zit er veen", "zit er klei", "zit er zand", "is er veen", "is er klei", "veen onder mijn", "klei onder mijn", "zand onder mijn",
      "huis op veen", "huis op klei", "huis op zand", "woning op veen", "woning op klei", "woning op zand", "gebouwd op veen", "gebouwd op klei", "gebouwd op zand",
      "clay or sand", "sand or clay", "clay or peat", "peat or clay", "peat or sand", "sand or peat", "built on peat", "built on clay", "built on sand",
      "stand on peat", "stand on clay", "stand on sand", "is there peat", "is there clay", "is there sand", "peat under", "clay under", "sand under",
      // whole questions that no rule below switches off: a permit or a river beside them does not change what is asked
      "hoe diep is het grondwater", "hoe diep zit het grondwater", "hoe hoog staat het grondwater", "hoe hoog komt het grondwater", "how deep is the groundwater", "groundwater level", "groundwater levels",
      "boringen bij mijn", "boringen in de buurt", "hoe hoog ligt mijn huis", "hoe hoog ligt mijn woning", "hoe hoog ligt mijn straat", "hoe hoog ligt mijn adres", "nap ligt mijn", "elevation of my house", "elevation of my home", "elevation of my street", "elevation of my address",
      "onder het maaiveld", "onder maaiveld", "hoogte van het maaiveld", "ground height", "ground elevation", "terrain elevation", "terrain height",
      "huis boven nap", "huis onder nap", "adres boven nap", ...NAP_HEIGHT, ...OBJECT_HEIGHT, ...POINTS,
      "onder zeeniveau", "onder de zeespiegel", "below sea level", "boven zeeniveau", "boven de zeespiegel", "above sea level", "sea level of an address",
      "water table", "cone penetration", ...CONE.filter((w) => w.includes(" ")), ...CONDUCTIVITY, ...FORMATION_RESISTANCE.filter((w) => w.includes(" ")), "monitoring well", "monitoring wells", "soil type", "soil types", "soil map", "soil maps", "basisregistratie ondergrond",
      ...[...LAYERS, ...GROUND_MODEL, ...HYDRAULIC, ...HYDRAULIC_LOOSE, ...PERMEABLE].filter((w) => w.includes(" ")),
    ],
    // the bare words "bodem", "grond", "ground" and "peil" are the start of these and say too little
    heleWoorden: [
      "grondsoort", "grondsoorten", "bodemsoort", "bodemsoorten", "bodemtype", "bodemtypen", "bodemtypes", "bodemopbouw", "bodemkaart", ...FORMATION_RESISTANCE.filter((w) => !w.includes(" ")), ...SOILS, "soil",
      "grondwater", "grondwaterstand", "grondwaterstanden", "grondwaterpeil", "grondwaterdiepte", "grondwatertrap", "grondwatertrappen", "ghg", "glg", "groundwater", "peilbuis", "peilbuizen",
      "boringen", "grondboring", "grondboringen", "grondonderzoek", "cpt", "cpts", ...CONE.filter((w) => !w.includes(" ")), "geleidbaarheid", "bodemgeleidbaarheid", "maaiveldhoogtes", "ahn", "elevation",
      // as written only: loose, "gebouwhoogte" would match every "gebouw"
      ...OBJECT_HEIGHT_WORDS, ...POINT_WORDS, ...AHN_VERSIONS, "lidar",
      "geotop", ...[...LAYERS, ...GROUND_MODEL, ...HYDRAULIC, ...HYDRAULIC_LOOSE, ...PERMEABLE].filter((w) => !w.includes(" ")),
    ],
    // KLIC, the constitution and a floor of a building
    uitsluiten: ["kabels en leidingen", "grondwet", "grondwettelijk", "begane grond", "ground floor"],
    // other subjects that share a word: only the weak words stop counting, so "grondwaterstand bij de tunnel" stays here
    tellenNiet: [
      // what is in the soil or the groundwater is not in the BRO tools
      {
        trefwoorden: [
          "soil", "in de grond", "onder de grond", ...WHICH_GROUND, "grondwater", "grondwaterstand", "grondwaterpeil", "grondwatertrap", "groundwater", "grondonderzoek", "monitoring well", "monitoring wells", ...LAYERS, ...AQUIFERS,
        ],
        bij: [...POLLUTION, "kwaliteit", "quality"],
      },
      // not beside "quality": a question on the quality of a level series or of the model is still about these
      { trefwoorden: ["groundwater level", "groundwater levels", "hoe diep is het grondwater", "hoe diep zit het grondwater", "is er veen", "is er klei", "zit er veen", "zit er klei", "zit er zand", "is there peat", "is there clay", "is there sand", ...GROUND_MODEL, ...HYDRAULIC, ...HYDRAULIC_LOOSE, ...PERMEABLE], bij: POLLUTION },
      // the resistance of a layer that parts two aquifers needs no other word for the ground
      { trefwoorden: HYDRAULIC_LOOSE, zonder: IN_THE_GROUND, behalve: ["weerstand van de scheidende laag", "weerstand van de scheidende lagen"] },
      { trefwoorden: [...PERMEABLE, ...HYDRAULIC_LOOSE], bij: MATERIALS, behalve: OF_THE_GROUND },
      { trefwoorden: ["soil", ...SOILS], bij: PRICE },
      // not beside "bodemdaling": which layers lie there is a question for the model
      { trefwoorden: LAYERS, bij: [...PRICE, ...PIPES, ...PLAN], behalve: LIES_UNDER },
      { trefwoorden: ["opbouw van de ondergrond"], bij: ["bestemmingsplan", "bestemmingsplannen", "omgevingsplan", "omgevingsplannen"] },
      { trefwoorden: ["grondlaag"], zonder: LIES_BELOW },
      { trefwoorden: ["zandlaag", "sand layer"], bij: ["bestrating", "tegels", "klinkers", "paving"] },
      // paint goes on in "grondlagen" too
      { trefwoorden: ["grondlaag", "grondlagen"], bij: ["verf", "verven", "muurverf", "grondverf", "acrylverf", "olieverf", "lak", "lakken", "lakwerk", "latex", "canvas", "schilder", "schilderwerk", "schilderen", "schilderij", "schilderijen", "primer", "kozijn", "kozijnen"] },
      { trefwoorden: ["cpt"], bij: ["inflation", "inflatie"] },
      // friction between people is no reading of a cone
      { trefwoorden: ["local friction"], bij: ["residents", "neighbours", "neighbors", "council", "municipality", "motion", "motions", "ruling", "rulings"] },
      // salt groundwater as a subject of papers, money, plans or pollution is for those sources; beside papers and money "grondwater" alone still counts
      { trefwoorden: SALT_GROUNDWATER, bij: [...TALKED_ABOUT, ...PLAN, ...POLLUTION, "kwaliteit", "quality"] },
      // the name of the measurement is hardly ever said of anything else: a water board or a source beside it changes nothing
      { trefwoorden: RESISTANCE_NAMES, bij: [...BOUGHT_OR_WRITTEN, ...RULINGS_AND_LAWS] },
      { trefwoorden: [...CONDUCTIVITY, "geleidbaarheid"], bij: NOT_THE_GROUND, behalve: THE_GROUND },
      // the sea, a river or a lake that gets salt is a matter of surface water
      { trefwoorden: ["verzilting", "salinisation", "salinization", "saltwater intrusion", "salt water intrusion"], bij: [...NOT_THE_GROUND, ...SALT_SURFACE_WATER], behalve: THE_GROUND },
      // not the two with "intrusion": they say "water" themselves
      { trefwoorden: ["verzilting", "salinisation", "salinization"], bij: ["water"], behalve: THE_GROUND },
      { trefwoorden: ["geleidbaarheid"], bij: OTHER_CONDUCTIVITY },
      // "electrical" is said: heat or a metal beside the soil is then another part of the question
      { trefwoorden: CONDUCTIVITY, bij: OTHER_CONDUCTIVITY, behalve: ["bodem", "ondergrond", "sondering", "sonderingen", "soil", "subsurface", "subsoil"] },
      { trefwoorden: ["boringen", "drillings", ...LAYERS], bij: ["aardgas", "gaswinning", "natural gas", "gas extraction"] },
      { trefwoorden: ["soil", "in de grond", "in the ground", "under the ground"], bij: ["bodemdaling", "subsidence", "waterbodem", "kabels", "leidingen", "cables"] },
      { trefwoorden: GROUND_MODEL, bij: PIPES, behalve: LIES_UNDER },
      // the bed under a tiled floor or a pitch
      { trefwoorden: ["opbouw van de ondergrond"], bij: ["voetbalveld", "sportveld", "kunstgras", "tegelvloer"] },
      { trefwoorden: ["soil", "in de grond", "in the ground", "under the ground", "in de ondergrond", "grondwaterstand", "boringen", "drillings", "welke bodem", "wat voor bodem", ...LAYERS], bij: ["archeologie", "archeologisch", "archeologische", "opgraving", "opgravingen", "archaeology", "archaeological", "excavation", "excavations"] },
      // what a plan or permit allows is a rule
      {
        trefwoorden: [
          "maaiveld", "maaiveldhoogte", "maaiveldhoogtes", "hoogte van het maaiveld", "onder maaiveld", "onder het maaiveld", "ground height", "grondwater", "grondwaterstand", "grondwaterpeil", "groundwater", "boringen", "grondboringen", "drillings",
        ],
        bij: PLAN,
      },
      { trefwoorden: [...OBJECT_HEIGHT, ...OBJECT_HEIGHT_WORDS], bij: [...PLAN, ...NOT_MEASURED] },
      { trefwoorden: [...POINTS, ...POINT_WORDS, "lidar"], bij: [...PLAN, ...RULINGS_AND_LAWS, ...BOUGHT_OR_WRITTEN] },
      { trefwoorden: ["lidar"], zonder: LIDAR_DATA, bij: ["rapport", "rapporten", "report", "reports"] },
      { trefwoorden: ["elevation"], bij: ["wave", "waves", "sea", "water", "tide", "tides", "tidal", "river", "rivers", "lake", "flood", "bridge", "bridges", "lock", "locks", "dike", "dikes", "dyke", "dykes", "building", "buildings", "roof", "tower"] },
      // heights of water and of works on it are for the water sources
      {
        trefwoorden: [...NAP_HEIGHT, "boven zeeniveau", "boven de zeespiegel", "above sea level"],
        bij: [
          "waterstand", "waterstanden", "waterpeil", "waterhoogte", "peil", "streefpeil", "hoogwater", "getij", "afvoer", "rivier", "rijn", "maas", "waal", "ijssel", "lek", "ijsselmeer", "markermeer", "brug", "sluis", "doorvaarthoogte", "dijk",
          "water level", "water levels", "river", "rhine", "meuse", "bridge", "lock", "dike", "tide", "clearance",
        ],
      },
      // the level of the sea itself; "how high above sea level is my house" stays here
      { trefwoorden: NAP_HEIGHT, bij: ["zeespiegel", "zeeniveau", "sea level"] },
      // one point is answered, not how much of the country or how many people; not all of NAP_HEIGHT: "t.o.v. NAP" still counts
      {
        trefwoorden: ["meter boven nap", "meter onder nap", "above nap", "below nap", "onder zeeniveau", "onder de zeespiegel", "below sea level", "boven zeeniveau", "boven de zeespiegel", "above sea level", ...SOILS],
        // "Nederland" alone is dropped from the words of a question
        bij: ["van nederland", "netherlands", "country", "procent", "woningen", "houses", "steden", "cities", "gemeenten", "municipalities", "provincies", "provinces", "inwoners", "mensen", "people", "inhabitants", "percentage"],
      },
      { trefwoorden: ["boringen", "drillings", "in de grond", "in the ground", "under the ground", "onder de grond", "meter onder nap"], bij: ["tunnel", "tunnels", "maastunnel", "metro", "parkeergarage"] },
      { trefwoorden: ["ghg"], bij: ["emissions", "emissie", "emissies", "uitstoot", "greenhouse", "broeikasgas", "broeikasgassen", "co2"] },
    ],
    api: { type: "REST (XML, CSV) + OGC API Features", basis: "https://publiek.broservices.nl · https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1 · https://www.dinodata.nl/opendap/GeoTOP/geotop.nc and https://www.dinodata.nl/opendap/REGIS/REGIS.nc (GeoTOP and REGIS II, OPeNDAP)", docs: "https://www.broloket.nl", sleutel: "geen" },
    geverifieerd: "live",
    skill: { naam: "bodem", tools: "bodem_*", voorbeelden: ["bodem_place: grondsoort, grondwaterdiepte, maaiveldhoogte en de hoogte van een gebouw of boom op een adres", "bodem_nearby: boringen, sonderingen (ook alleen die met elektrische geleidbaarheid) of peilbuizen bij een adres", "bodem_drilling: de bodemlagen van één boring", "bodem_cpt: conusweerstand, wrijving, wrijvingsgetal en (waar gemeten) elektrische geleidbaarheid over de diepte van één sondering, met de webpagina om die te bekijken", "bodem_resistivity: formatieweerstand op diepte langs een peilput, door de jaren heen (zoet, brak of zout grondwater)", "bodem_geotop: klei, veen en zand per laag volgens het model GeoTOP van TNO (let op de voorwaarden)", "bodem_regis: doorlatendheid (kh, kv), kD en weerstand c per laag volgens het model REGIS II van TNO (let op de voorwaarden)", "bodem_groundwater: grondwaterstanden van één peilbuis per jaar, maand of dag", "bodem_pointcloud: downloadlinks van de AHN-puntenwolk (LAZ) voor een adres of punt"],
      // the first that fits: formation resistance by name; drillings, CPTs, flow or GeoTOP beside salt or fresh; fresh or
      // salt; how high the groundwater is; then measurements, whatever layer they are in, then the models
      voorbeeldBij: [
        { tool: "bodem_resistivity", trefwoorden: RESISTANCE_NAMES },
        { tool: "bodem_nearby", trefwoorden: HOLES, bij: SALT_OR_FRESH },
        { tool: "bodem_regis", trefwoorden: FLOW, bij: SALT_OR_FRESH },
        { tool: "bodem_geotop", trefwoorden: ["geotop"], bij: SALT_OR_FRESH },
        { tool: "bodem_resistivity", trefwoorden: SALT_GROUNDWATER },
        { tool: "bodem_resistivity", trefwoorden: WATER_IN_THE_GROUND, bij: SALT_OR_FRESH },
        { tool: "bodem_place", trefwoorden: ["onder de grond", "grondwaterstand", "grondwaterstanden", "grondwaterpeil", "grondwaterdiepte", "hoe diep is het grondwater", "hoe diep zit het grondwater", "groundwater level", "groundwater levels", "water table"] },
        { tool: "bodem_nearby", trefwoorden: [...HOLES, ...CONE, "peilbuis", "peilbuizen", "monitoring well", "monitoring wells", ...CONDUCTIVITY] },
        // the hydraulic kind has to say so; "geleidbaarheid" alone is the electrical one
        { tool: "bodem_regis", trefwoorden: ["hydraulische geleidbaarheid"] },
        { tool: "bodem_nearby", trefwoorden: ["geleidbaarheid", "bodemgeleidbaarheid"] },
        { tool: "bodem_regis", trefwoorden: [...HYDRAULIC, ...HYDRAULIC_LOOSE, ...PERMEABLE] },
        { tool: "bodem_geotop", trefwoorden: ["geotop", ...LAYERS, ...GROUND_MODEL] },
        { tool: "bodem_pointcloud", trefwoorden: [...POINTS, ...POINT_WORDS] },
      ],
    },
  },
  {
    id: "bag-brk",
    naam: "BAG en kadastrale percelen (Kadaster via PDOK)",
    beheerder: "Kadaster / PDOK",
    wat: "Adressen en gebouwen uit de BAG (bouwjaar, oppervlakte, gebruiksdoel, status), kadastrale percelen uit de BRK kadastrale kaart (aanduiding, grootte), en in welke gemeente, wijk en buurt een adres of punt ligt (Locatieserver). Geen eigenaar of koopprijs: die zijn niet open.",
    trefwoorden: [
      "adres", "adressen", "postcode", "geocoderen", "bag", "pand", "panden", "gebouw", "gebouwen", "bouwjaar", "oppervlakte",
      "gebruiksdoel", "perceel", "percelen", "kadaster", "kadastraal", "kadastrale", "buurtcode", "coordinaten",
    ],
    heleWoorden: ["address", "addresses", "building", "buildings", "year of construction", "construction year", "year built", "floor area", "parcel", "parcels", "land registry", "cadastral", "postal code", "zip code"],
    // a crop parcel is a farm field in another PDOK dataset, not a cadastral parcel
    tellenNiet: [{ trefwoorden: ["parcel", "parcels"], bij: ["crop", "crops", "agricultural", "farmland"] }],
    skill: { naam: "pdok", tools: "pdok_*", voorbeelden: ["bouwjaar, oppervlakte en perceel voor '<woorden>' (adres, postcode of coördinaat)", "in welke gemeente, wijk en buurt ligt een punt (bv. 52.3731,4.8926)", "kadastraal perceel bij een adres (bv. Dam 1 Amsterdam)"] },
    api: {
      type: "Solr (Locatieserver) + OGC API Features (BAG v2, BRK kadastrale kaart)",
      basis: "https://api.pdok.nl/bzk/locatieserver/search/v3_1 · https://api.pdok.nl/kadaster/bag/ogc/v2 · https://api.pdok.nl/kadaster/brk-kadastrale-kaart/ogc/v1",
      docs: "https://www.pdok.nl/datasets",
      sleutel: "geen",
      voorbeeld: "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=Dam%201%20Amsterdam&fq=type:adres&rows=1",
    },
    geverifieerd: "live",
    let: "De pdok_* tools beantwoorden dit: pdok_address (adres → bouwjaar, oppervlakte, gebruiksdoel, panden, percelen, gebied), pdok_locate (punt → gemeente/wijk/buurt/perceel), pdok_parcel (adres, punt of aanduiding → perceel), pdok_features (panden, verblijfsobjecten of percelen in een klein gebied). BAG: Public Domain Mark 1.0; kadastrale kaart: CC BY 4.0 (bron Kadaster). Bouwjaar 1005 in de BAG betekent onbekend. Geen eigenaren of koopprijzen. Wat een adres, pand of straat vroeger was (splitsing, sloop, oude naam): bron kadaster, met een eigen sleutel.",
  },
  {
    id: "pdok",
    naam: "PDOK (geo: BGT, BRT, bestuurlijke grenzen, CBS-gebieden)",
    beheerder: "Kadaster / PDOK",
    wat: "Landelijke geodata als OGC API Features, WFS/WMS en downloads: kaartlagen zoals BGT en BRT (grootschalige en kleinschalige topografie), bestuurlijke gebieden, wijk- en buurtgrenzen, luchtfoto's.",
    trefwoorden: [
      "pdok", "kaart", "kaarten", "geo", "geodata", "geometrie", "geojson", "grenzen", "grens", "bgt", "brt", "topografie",
      "luchtfoto", "wfs", "wms", "bestuurlijke",
    ],
    heleWoorden: ["boundaries", "municipal boundaries", "province boundaries", "provincial boundaries", "topographic map", "topographic maps", "aerial photo", "aerial photos", "base map", "municipal boundary", "province boundary", "provincial boundary"],
    api: {
      type: "OGC API Features / WFS / WMS / Solr",
      basis: "https://api.pdok.nl/<beheerder>/<dataset>/ogc/v1 · https://service.pdok.nl/<beheerder>/<dataset>/wfs/v1_0",
      docs: "https://www.pdok.nl/datasets",
      sleutel: "geen",
      voorbeeld: "https://api.pdok.nl/lv/bgt/ogc/v1/collections?f=json · https://api.pdok.nl/kadaster/location-api/v1/collections?f=json",
    },
    catalogusOrg: "nationaalgeoregister-nl",
    geverifieerd: "live",
    let: "Adres, bouwjaar, oppervlakte of kadastraal perceel van een adres of punt: gebruik de pdok_* tools (pdok_address, pdok_locate, pdok_parcel, pdok_features), niet deze API. Kaartbestand (GeoJSON/TopoJSON-URL) van een CBS-gebiedsindeling (gemeente, provincie, wijk, buurt, regio's): dutch_data_map, niet PDOK. De catalogus (organisatie nationaalgeoregister-nl, ~7 700 datasets) bevat per dataset de exacte WFS/WMS/OGC-URL. brk/bag.basisregistraties.overheid.nl-URL's in oude records zijn uitgefaseerd.",
  },
  {
    id: "rdw",
    naam: "RDW Open Data",
    beheerder: "RDW",
    wat: "Gekentekende voertuigen (merk, model, brandstof, APK-vervaldatum, emissie, gewicht), parkeerdata (garages, P+R, betaald-parkeren- en vergunninggebieden met ligging, actuele vrije plaatsen), erkende bedrijven.",
    trefwoorden: ["rdw", "kenteken", "kentekens", "voertuig", "voertuigen", "auto", "autos", "apk", "brandstof", "elektrisch", ...PARKEREN, "motor", "vrachtwagen"],
    heleWoorden: ["licence plate", "licence plates", "license plate", "license plates", "number plate", "number plates", "vehicle", "vehicles", "car", "cars", ...PARKING],
    tellenNiet: [
      {
        // what a gemeente published or its council said about parking is not in the registry; about vehicles, RDW still answers
        trefwoorden: [...PARKEREN, ...PARKING],
        bij: [
          "gazette", "traffic decision", "traffic decisions", "city council", "motion", "motions",
          "gemeenteblad", "staatscourant", "bekendmaking", "bekendmakingen", "verkeersbesluit", "verkeersbesluiten", "besluit", "besluiten", "verordening",
          "gemeenteraad", "raadsvoorstel", "raadsvoorstellen", "raadsbesluit", "raadsvragen", "motie", "moties", "amendement",
        ],
      },
      // RDW has no figures per inhabitant
      { trefwoorden: ["car", "cars", "vehicle", "vehicles"], bij: ["inhabitant", "inhabitants"] },
    ],
    skill: { naam: "rdw", tools: "rdw_*", voorbeelden: ["voertuigaantallen per merk, brandstof of bouwjaar voor '<woorden>' (rdw_fleet_count)", "voertuig opzoeken op kenteken (rdw_vehicle) of APK-historie en terugroepacties (rdw_apk)", "waar betaald parkeren en vergunninggebieden liggen, parkeergarages en P+R van een gemeente (rdw_parking)", "vrije parkeerplaatsen nu in de garages en P+R van een gemeente (rdw_parking_now)"] },
    api: {
      type: "Socrata SODA (JSON/CSV, SoQL)",
      basis: "https://opendata.rdw.nl/resource/<4x4-id>.json",
      docs: "https://opendata.rdw.nl",
      sleutel: "geen (optioneel app token, RDW_APP_TOKEN: hogere limiet, alleen voor de rdw_* tools)",
      voorbeeld: "https://opendata.rdw.nl/resource/m9d7-ebf2.json?kenteken=XX999X",
    },
    catalogusOrg: "opendata-rdw-nl",
    geverifieerd: "live",
    let: "Kenteken-opzoekingen, voertuigaantallen, APK/terugroepacties en parkeren lopen via rdw_vehicle / rdw_fleet_count / rdw_apk / rdw_parking / rdw_parking_now; overheid_query (dataset = <4x4-id> of catalogusnaam) voor andere RDW-sets. SoQL: $select, $where, $group, $order, $limit (server-side aggregatie in één call). Dataset-id staat in de catalogus-identifier (…/api/views/<id>).",
  },
  {
    id: "knmi-klimatologie",
    naam: "KNMI klimatologie (daggegevens, uurgegevens, neerslagstations)",
    beheerder: "KNMI",
    wat: "Weergeschiedenis per KNMI-weerstation: temperatuur, neerslag, zonneschijn, wind, luchtdruk en meer, per dag (De Bilt sinds 1901) en per uur, plus maand- en jaaroverzichten (ijsdagen, zomerse en tropische dagen, regensom) en de dagelijkse neerslag van ruim 300 neerslagstations.",
    trefwoorden: [
      "weer", "temperatuur", "neerslag", "regen", "zon", "zonneschijn", "wind", "ijsdagen", "vorst", "hittegolf", "weerstation",
      "knmi", "klimaat", "gemiddelde temperatuur", "warmste", "koudste", "windstoten", "tropische",
      "neerslagstation", "regenmeter",
    ],
    heleWoorden: ["weather", "temperature", "rain", "rainfall", "precipitation", "sunshine", "heatwave", "heat wave", "frost", "wind speed", "warmest", "coldest", "climate", "weather station", "weather stations", "rain gauge", "rain gauges"],
    skill: { naam: "knmi", tools: "knmi_*", voorbeelden: ["weergeschiedenis voor '<woorden>' (temperatuur, neerslag, zon, wind per dag, uur, maand of jaar)", "dichtstbijzijnde KNMI-weerstation bij een plaats (bv. Maastricht)", "gemiddelde temperatuur en regensom per maand of jaar bij De Bilt"] },
    api: {
      type: "KNMI klimatologie-scripts (CSV/JSON, GET)",
      basis: "https://www.daggegevens.knmi.nl/klimatologie/daggegevens",
      docs: "https://www.knmi.nl/nederland-nu/klimatologie/daggegevens",
      sleutel: "geen",
      voorbeeld: "https://www.daggegevens.knmi.nl/klimatologie/daggegevens?stns=260&vars=TG:RH&start=20251201&end=20251203&fmt=json",
    },
    geverifieerd: "live",
    let: "De knmi_* tools beantwoorden dit: knmi_stations (stations, wat ze meten, het dichtstbijzijnde bij een plaats), knmi_daily, knmi_hourly en knmi_summary (maand/jaar/seizoen-aggregaten) en knmi_rain (neerslag per plaats van de neerslagstations, tot ongeveer een maand achter). Reeksen zijn niet gehomogeniseerd (geen trendclaims), data loopt ongeveer 2 dagen achter, licentie CC BY 4.0 (bron KNMI). Risico: KNMI heeft aangekondigd dat deze scripts stoppen ('stopt binnenkort'); de data staat dan alleen nog op het KNMI Data Platform (sleutel nodig).",
  },
  {
    id: "knmi",
    naam: "KNMI Data Platform",
    beheerder: "KNMI",
    wat: "Weer en klimaat: radar, modelverwachtingen, 10-minutenwaarnemingen en andere bestanden (NetCDF/HDF5) van het KNMI.",
    trefwoorden: ["knmi", "storm", "radar", "neerslagradar", "verwachting", "verwachtingen", "modelverwachting", "satelliet", "bliksem"],
    heleWoorden: ["weather forecast", "weather forecasts", "rain radar", "satellite images", "lightning", "satellite image"],
    api: {
      type: "REST (bestanden) + OGC EDR",
      basis: "https://api.dataplatform.knmi.nl/open-data/v1/datasets/<dataset>/versions/<versie>/files",
      docs: "https://developer.dataplatform.knmi.nl/open-data-api",
      sleutel:
        "ja: eigen gratis sleutel (de gedeelde anonieme sleutel op de docs-pagina gaf live 429); header Authorization zonder 'Bearer'. dutch-data ondersteunt die sleutel (nog) niet",
    },
    geverifieerd: "docs",
    let: "Weergeschiedenis per station (dag, uur, maand, jaar) loopt via de knmi_* tools (bron knmi-klimatologie), niet via dit platform; het KDP blijft nodig voor radar, verwachtingen en 10-minutendata. Open Data API levert bestanden (NetCDF/HDF5); EDR API voor tijdreeksen per locatie heeft een eigen sleutel. Live 2026-12-15: zonder sleutel 401, de gedeelde anonieme sleutel gaf 429 (limiet van alle gebruikers samen op). dutch-data ondersteunt de eigen gratis sleutel (nog) niet: zeg dat deze data een KNMI-sleutel vraagt in plaats van waarden te raden.",
  },
  {
    id: "rws-water",
    naam: "Rijkswaterstaat WaterWebservices",
    beheerder: "Rijkswaterstaat",
    wat: "Waterstanden, debieten, golfhoogte, watertemperatuur, waterkwaliteit per meetlocatie (Waterinfo).",
    trefwoorden: ["waterstand", "waterstanden", "waterhoogte", "waterpeil", "debiet", "golfhoogte", "getij", "eb", "vloed", "watertemperatuur", "waterkwaliteit", "waterinfo", "rijkswaterstaat"],
    // "water" in the name of a water board is no measurement: only the measuring words count beside it
    tellenNiet: [
      {
        trefwoorden: ["water", "waterstand", "waterstanden", "waterhoogte", "waterpeil", "watertemperatuur", "waterkwaliteit", "waterinfo"],
        bij: ["water board", "water boards"],
      },
      // the water in an aquifer is groundwater; how clean it is, bodem does not know
      { trefwoorden: ["water"], bij: AQUIFERS, behalve: [...POLLUTION, "kwaliteit", "quality"] },
    ],
    heleWoorden: ["water", "water level", "water levels", "tide", "tides", "high tide", "low tide", "river discharge", "wave height", "water temperature", "water quality", "temperatuur van het water", "temperature of the water"],
    skill: { naam: "rws", tools: "rws_*", voorbeelden: ["meting, reeks of verwachting voor '<woorden>' (waterstand, afvoer, golven, temperatuur)", "waterstand nu (bv. Lobith)", "verwachte waterstand en getij (bv. Hoek van Holland)"] },
    api: {
      type: "REST (POST JSON), DD-API 2.0",
      basis: "https://ddapi20-waterwebservices.rijkswaterstaat.nl/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen",
      docs: "https://rijkswaterstaatdata.nl",
      sleutel: "geen",
      voorbeeld: "POST …/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen {\"LocatieLijst\":[{\"Code\":\"hoekvanholland\"}],\"AquoPlusWaarnemingMetadataLijst\":[{\"AquoMetadata\":{\"Compartiment\":{\"Code\":\"OW\"},\"Grootheid\":{\"Code\":\"WATHTE\"}}}]}",
    },
    geverifieerd: "live",
    let: "Gebruik de rws-tools: rws_water_now (laatste meting), rws_water_series (reeks, verwachting, getij), rws_locations (locatiecodes), rws_raw (andere DD-API-diensten). De oude host waterwebservices.rijkswaterstaat.nl (paden met _DBO) is uitgeschakeld (404). DD-API 2.0: paden zonder _DBO, locatiecodes zijn namen (hoekvanholland, lobith.bovenrijn.haven) uit METADATASERVICES/OphalenCatalogus (7,5 MB: te groot voor overheid_get; via de CLI met --full naar een bestand). Met overheid_get: url = …/ONLINEWAARNEMINGENSERVICES/<dienst>, body = de JSON (POST); korte periodes, antwoorden boven 512 KB worden geweigerd. Geodata van RWS staat als WFS/WMS in de catalogus.",
  },
  {
    id: "rws-bron",
    naam: "BRON verkeersongevallen (Rijkswaterstaat)",
    beheerder: "Rijkswaterstaat",
    wat: "Geregistreerde verkeersongevallen: afloop (dodelijk, letsel, schade), aard, partijen, omstandigheden, plaats; per jaar.",
    trefwoorden: ["verkeersongevallen", "verkeersongeval", "ongevallen", "ongeluk", "ongelukken", "aanrijding", "bron", "verkeersveiligheid", "dodelijke ongevallen"],
    heleWoorden: ["accident", "accidents", "road accident", "road accidents", "traffic accident", "traffic accidents", "car accident", "car accidents", "crash", "crashes", "fatal accidents", "road deaths", "road safety", "road casualties", "car crash", "car crashes", "traffic deaths", "road fatalities", "traffic fatalities", "road death", "fatal accident", "road casualty", "verkeersongeluk", "verkeersongelukken", "verkeersdoden"],
    skill: { naam: "rws", tools: "rws_*", voorbeelden: ["aantal geregistreerde ongevallen voor '<woorden>' (2022-2024, per gemeente, provincie of afloop)", "dodelijke ongevallen per provincie in 2024", "lijst van ongevallen in een gemeente (bv. Utrecht)"] },
    api: {
      type: "WFS 2.0 (GeoServer), CQL-filter",
      basis: "https://geo.rijkswaterstaat.nl/services/ogc/gdr/verkeersongevallen_nederland/ows",
      docs: "https://rijkswaterstaatdata.nl",
      sleutel: "geen",
      voorbeeld: "…/ows?service=WFS&version=2.0.0&request=GetFeature&typeNames=ongevallen_2024&resultType=hits&cql_filter=gemeente='Utrecht'",
    },
    geverifieerd: "live",
    let: "Gebruik de rws-tools: rws_accident_count (exacte aantallen, groeperen) en rws_accidents (lijst). WFS heeft 2022-2024; oudere jaren en 2025 als jaarlijkse zip (rws-skill, references/bron.md). Geen datum, tijd of aantal slachtoffers; geen wegnummer.",
  },
  {
    id: "luchtmeetnet",
    naam: "Luchtmeetnet",
    beheerder: "RIVM e.a.",
    wat: "Luchtkwaliteit: metingen NO2, PM10, PM2.5, O3 per meetstation (uurwaarden), luchtkwaliteitsindex.",
    trefwoorden: ["luchtkwaliteit", "fijnstof", "stikstofdioxide", "no2", "pm10", "pm25", "ozon", "smog", "luchtvervuiling", "luchtmeetnet"],
    heleWoorden: ["air quality", "air pollution", "particulate matter", "nitrogen dioxide", "ozone"],
    skill: { naam: "luchtmeetnet", tools: "lucht_*", voorbeelden: ["luchtkwaliteit nu bij '<woorden>' (lucht_now: NO2, PM10, PM2.5, O3, LKI)", "uurwaarden van één meetstation over een periode (lucht_series)", "welke meetstations liggen bij een plaats of meten ozon (lucht_stations)", "verwachte luchtkwaliteit op een adres de komende uren (lucht_forecast)"] },
    api: {
      type: "REST JSON",
      basis: "https://api.luchtmeetnet.nl/open_api",
      docs: "https://api-docs.luchtmeetnet.nl",
      sleutel: "geen (fair use: 100 requests per 5 min)",
      voorbeeld: "https://api.luchtmeetnet.nl/open_api/stations?page=1",
    },
    geverifieerd: "live",
    let: "Gebruik eerst lucht_now, lucht_series, lucht_stations en lucht_forecast; overheid_get alleen voor de rest (bv. /components). Limiet 100 requests per 5 min voor het hele netwerk (overheid_get deelt de throttle van de lucht_*-tools). Alle API-data is ongevalideerd; gevalideerde uurwaarden: data.rivm.nl/data/luchtmeetnet/. /measurements en /lki: meer dan 7 dagen per request geeft een 302 naar iq.luchtmeetnet.nl met een verschoven start (data valt stil weg); zonder start de laatste 7 dagen. Bronvermelding (www.luchtmeetnet.nl) verplicht.",
  },
  {
    id: "rechtspraak",
    naam: "Open Data van de Rechtspraak",
    beheerder: "Raad voor de rechtspraak",
    wat: "Gepubliceerde rechterlijke uitspraken (ECLI-index + volledige tekst).",
    trefwoorden: RECHTSPRAAK.trefwoorden,
    heleWoorden: RECHTSPRAAK.heleWoorden,
    api: {
      type: "REST (Atom/XML)",
      basis: "https://data.rechtspraak.nl/uitspraken/zoeken · https://data.rechtspraak.nl/uitspraken/content?id=<ECLI>",
      docs: "https://www.rechtspraak.nl/uitspraken/open-data",
      sleutel: "geen (max 10 requests/s)",
    },
    skill: { naam: "rechtspraak", tools: "rechtspraak_*", voorbeelden: ["uitspraken zoeken op instantie, rechtsgebied, periode en onderwerp ('<woorden>')", "één uitspraak ophalen per ECLI", "uitspraken tellen per jaar of rechtsgebied", "rechter opzoeken met nevenfuncties (openrechtspraak.nl)"] },
    geverifieerd: "live",
    let: "Twee stappen: ECLI's zoeken in de index, daarna documenten per ECLI ophalen. Geen volledige dump. Rechters en hun nevenfuncties: openrechtspraak.nl (via de rechtspraak_* tools). Gepubliceerd is maar een klein deel van alle uitspraken: aantallen zaken staan niet in deze bron (CBS: strafzaken 85812NED t/m 2023, alle zaken 70229ned t/m 2016; WODC Criminaliteit en Rechtshandhaving).",
  },
  {
    id: "duo",
    naam: "DUO Onderwijsdata",
    beheerder: "Dienst Uitvoering Onderwijs",
    wat: "Scholen en vestigingen (adressen, BRIN), leerlingen- en studentenaantallen, examenresultaten, zittenblijvers, diploma's, per school/gemeente.",
    trefwoorden: ["duo", "school", "scholen", "basisschool", "middelbare", "leerlingen", "studenten", "examen", "examens", "slagingspercentage", "brin", "mbo", "hbo", "universiteit", "onderwijs", "diploma"],
    heleWoorden: ["schools", "primary school", "primary schools", "secondary school", "secondary schools", "pupils", "students", "exam results", "pass rate", "pass rates", "university", "universities", "education", "pupil", "exam result"],
    api: { type: "CKAN datastore + CSV-downloads", basis: "https://onderwijsdata.duo.nl/api/3/action/package_search", docs: "https://onderwijsdata.duo.nl", sleutel: "geen" },
    catalogusOrg: "dienst-uitvoering-onderwijs",
    geverifieerd: "live",
    skill: { naam: "duo", tools: "duo_*", voorbeelden: ["scholen in een gemeente met adres en BRIN (bv. Enschede)", "cijfers van een school: leerlingen, advies, doorstroomtoets, examens", "slagingspercentages per school of gemeente; mbo-/hbo-/wo-studenten per instelling"] },
    let: "Datastore-API per tabel (package_search geeft de resource-id's); examenresultaten als CSV op duo.nl. -1 betekent 1 t/m 4 personen. Onderwijs-statistiek op hoger niveau: CBS.",
  },
  {
    id: "kiesraad",
    naam: "Kiesraad verkiezingsuitslagen",
    beheerder: "Kiesraad",
    wat: "Officiële verkiezingsuitslagen sinds 1918 per gemeente, provincie en waterschap, kandidaatstemmen en stemmen per stembureau; EML-bestanden per verkiezing.",
    trefwoorden: ["verkiezing", "verkiezingen", "verkiezingsuitslag", "uitslag", "uitslagen", "stemmen", "stembureau", "opkomst", "kiesraad", "zetels"],
    heleWoorden: ["election", "elections", "election result", "election results", "turnout", "voter turnout", "polling station", "polling stations", "parliamentary election", "parliamentary elections"],
    api: { type: "CSV en downloads (EML XML, ZIP)", basis: "https://data.overheid.nl/data/api/3/action/package_search?fq=authority:*Kiesraad", docs: "https://www.verkiezingsuitslagen.nl", sleutel: "geen" },
    catalogusOrg: "kiesraad",
    catalogusBron: "Kiesraad",
    geverifieerd: "live",
    skill: { naam: "kiesraad", tools: "kiesraad_*", voorbeelden: ["uitslag van een verkiezing per gemeente, provincie of waterschap (bv. TK2025 Enschede)", "een partij door de jaren heen of per gemeente", "stemmen per stembureau"] },
    let: "De uitslagdatasets (EML-zips per verkiezing, bv. verkiezingsuitslag-tweede-kamer-2021) staan onder catalogus-organisatie data-overheid-nl met bronhouder Kiesraad, niet onder organisatie kiesraad: filter met author: kiesraad. Veel gemeenten publiceren ook eigen uitslagbestanden. Zetelverdeling TK: ook de tk_* tools (fracties).",
  },
  {
    id: "dnb",
    naam: "DNB statistieken",
    beheerder: "De Nederlandsche Bank",
    wat: "Financiële statistiek: rentes, hypotheken, spaartegoeden, betalingsbalans, banken, pensioenfondsen, verzekeraars.",
    trefwoorden: ["dnb", "rente", "hypotheek", "hypotheken", "sparen", "spaargeld", "banken", "pensioenfonds", "pensioen", "verzekeraars", "betalingsbalans", "financieel"],
    heleWoorden: ["interest rate", "interest rates", "mortgage", "mortgages", "savings", "pension fund", "pension funds", "insurers", "balance of payments", "central bank", "insurer"],
    api: { type: "REST (DNB Statistics API)", basis: "via mijn.dnb.nl → DNB API Services", docs: "https://www.dnb.nl/statistieken/statistiekdata-via-api-services/", sleutel: "ja: gratis 'Public'-abonnement na registratie (My DNB); dutch-data ondersteunt die sleutel (nog) niet, zonder sleutel: datasetpagina's op dnb.nl met CSV-export" },
    catalogusOrg: "de-nederlandsche-bank",
    geverifieerd: "docs",
    let: "Zonder sleutel: datasetpagina's op dnb.nl (catalogus-links) met CSV-export.",
  },
  {
    id: "kvk",
    naam: "KVK Handelsregister",
    beheerder: "Kamer van Koophandel",
    wat: "Bedrijven en vestigingen (basisprofiel, zoeken). Open dataset met basisbedrijfsgegevens zonder persoonsgegevens.",
    trefwoorden: ["kvk", "handelsregister", "bedrijf", "onderneming", "vestiging", "kvknummer", "rechtsvorm", "sbi"],
    heleWoorden: ["chamber of commerce", "business register", "trade register", "company register", "company"],
    api: { type: "REST", basis: "https://api.kvk.nl/api/v2/zoeken", docs: "https://developers.kvk.nl", sleutel: "ja, betaald (per bevraging); dutch-data ondersteunt die sleutel (nog) niet, zonder sleutel: open dataset via kvk.nl" },
    geverifieerd: "docs",
    let: "Aantallen bedrijven per regio/SBI: CBS (gratis, geaggregeerd).",
  },
  {
    id: "ori",
    naam: "OpenBesluitvorming (Open Raadsinformatie)",
    beheerder: "Ontola (OpenBesluitvorming), opvolger van Open Raadsinformatie (Open State Foundation / VNG)",
    wat: "Raads-, Staten- en waterschapsdocumenten: vergaderingen, agenda's, moties, raadsvoorstellen, notulen; ~6,6 mln documenten van 309 gemeenten, 8 provincies en 13 waterschappen, volledige tekst.",
    trefwoorden: RAAD.trefwoorden,
    heleWoorden: RAAD.heleWoorden,
    skill: { naam: "raadsinformatie", tools: "raad_*", voorbeelden: ["raadsdocumenten, agenda's en moties over '<woorden>' in een gemeente, provincie of waterschap", "wat besloot of besprak de gemeenteraad van Utrecht over warmtenet", "uitkomst en stemmen per fractie van een motie (bv. Houten)", "welke raden dekt OpenBesluitvorming en hoe actueel (raad_sources)"] },
    api: {
      type: "REST JSON",
      basis: "https://openbesluitvorming.nl/api/search?query=<term>&organization=<bron-key>&sort=date_desc&offset=0",
      docs: "https://openbesluitvorming.nl/docs/api",
      sleutel: "geen",
      voorbeeld: "https://openbesluitvorming.nl/api/search?query=laadpalen&organization=utrecht · /api/sources?implemented=true (bron-keys) · /api/entities/<entityId> (markdownText, pdfUrl)",
    },
    geverifieerd: "live",
    let: "Gebruik eerst raad_search, raad_document en raad_sources; overheid_get alleen voor de rest. Gepubliceerde raadsbesluiten en verordeningen (Gemeenteblad): bekendmakingen_*. De oude API api.openraadsinformatie.nl (v0/v1) is offline; openraadsinformatie.nl verwijst naar OpenBesluitvorming. Limiet 60 eenheden/min (zoeken tot 24 rijen = 1 eenheid); limit 1-100 per pagina (standaard 24), verder met offset; totalCount is een schatting; organization-keys zijn hoofdlettergevoelig (utrecht, provincie-utrecht).",
  },
  {
    id: "eerste-kamer",
    naam: "Eerste Kamer",
    beheerder: "Eerste Kamer der Staten-Generaal",
    wat: "Kamerstukken I, Handelingen I en brieven aan de Eerste Kamer (volledige tekst via officiële publicaties). Geen open data-API voor EK-stemmingen, -agenda of -samenstelling: alleen HTML op eerstekamer.nl (/stemmingen_per_vergaderdag, /stemmingen_fractiegewijs, /wetsvoorstel/<nr>); het Tweede Kamer-gegevensmagazijn kent senatoren alleen als Persoon (Functie Eerste Kamerlid) zonder EK-fractie.",
    trefwoorden: EERSTE_KAMER.trefwoorden,
    heleWoorden: EERSTE_KAMER.heleWoorden,
    skill: { naam: "tweede-kamer", tools: "tk_*", voorbeelden: ["volledige tekst doorzoeken op '<woorden>' met kamer = Eerste Kamer (EK)", "dossier van een wetsvoorstel (Tweede Kamer-kant)"] },
    api: {
      type: "SRU 2.0 (XML/JSON)",
      basis: "https://repository.overheid.nl/sru?query=c.product-area==officielepublicaties AND dt.creator==\"Eerste Kamer der Staten-Generaal\" AND cql.textAndIndexes=\"<term>\"",
      docs: "https://www.eerstekamer.nl",
      sleutel: "geen",
    },
    geverifieerd: "live",
    let: "~66 000 publicaties met creator Eerste Kamer. Aangenomen wet: Staatsblad (w.publicatienaam==Staatsblad, zoek op de titel van de wet), daarna geldende tekst in het Basiswettenbestand (bron wetten).",
  },
  {
    id: "open-overheid",
    naam: "Woo-publicaties (open.overheid.nl)",
    beheerder: "KOOP / ministeries",
    wat: "Actief en op verzoek openbaar gemaakte overheidsdocumenten (Wet open overheid): Woo-besluiten, beslisnota's, adviezen, onderzoeksrapporten, Kamerbrief-bijlagen van ministeries en andere organisaties.",
    trefwoorden: ["woo", "wob", "woo-verzoek", "woo-besluit", "openbaarmaking", "openbaar gemaakt", "beslisnota", "beslisnotas", "plooi"],
    heleWoorden: ["freedom of information", "foi", "open government act", "disclosed documents", "disclosed document"],
    skill: { naam: "woo", tools: "woo_*", voorbeelden: ["Woo-besluiten over '<woorden>' (soort 'Woo-besluit'; bv. warmtenet, Schiphol)", "documenten van een organisatie (bv. gemeente Utrecht, VWS), tekst uit de PDF", "aantallen per organisatie, categorie of documentsoort"] },
    api: {
      type: "REST JSON",
      basis: "https://open.overheid.nl/overheid/openbaarmakingen/api/v0/zoek?zoektekst=<term>&aantalResultaten=10&start=0",
      docs: "https://open.overheid.nl",
      sleutel: "geen",
      voorbeeld: "https://open.overheid.nl/overheid/openbaarmakingen/api/v0/zoek?zoektekst=stikstof&aantalResultaten=10",
    },
    geverifieerd: "live",
    let: "Gebruik eerst woo_search en woo_document; overheid_get alleen voor de rest. Antwoord {totaal, resultaten[], filters{documentsoort, informatiecategorie, organisatie, thema}}; aantalResultaten is 10, 20 of 50, start = 0-based offset, sort=publicatiedatum is nieuwste eerst; onbekende parameters (q) worden genegeerd; filterwaarden exact, een komma dubbel coderen (%252C). Gemeentelijke Woo-lijsten staan los in de catalogus.",
  },
  {
    id: "tenderned",
    naam: "TenderNed aanbestedingen",
    beheerder: "PIANOo / Ministerie van Economische Zaken",
    wat: "Aankondigingen van overheidsopdrachten (aanbestedingen, gunningen, rectificaties) van alle aanbestedende diensten: opdrachtgever, procedure, type opdracht, sluitingsdatum, Europees of nationaal.",
    trefwoorden: AANBESTEDINGEN.trefwoorden,
    heleWoorden: AANBESTEDINGEN.heleWoorden,
    skill: { naam: "tenderned", tools: "tenderned_*", voorbeelden: ["openstaande aanbestedingen over '<woorden>' (bv. software, wegenonderhoud)", "aanbestedingen van een opdrachtgever (bv. gemeente Utrecht)", "aantal Europese aanbestedingen per jaar of CPV-code"] },
    api: {
      type: "REST JSON (Spring pages)",
      basis: "https://www.tenderned.nl/papi/tenderned-rs-tns/v2/publicaties?page=0&size=100",
      docs: "https://www.tenderned.nl",
      sleutel: "geen",
      voorbeeld: "https://www.tenderned.nl/papi/tenderned-rs-tns/v2/publicaties?page=0&size=10&publicatieDatumVanaf=2026-12-01",
    },
    geverifieerd: "live",
    let: "Zoeken, openstaande aanbestedingen, één publicatie (CPV, documenten, gerelateerde aankondigingen, winnaars en bedragen uit eForms), tellingen en opdrachtgevers lopen via de tenderned_* tools (tenderned_search, tenderned_tender, tenderned_count, tenderned_buyers), niet via overheid_get. Experimenteel: onofficiële JSON-API van de TenderNed-site, zonder sleutel, kan zonder bericht wijzigen; CC0. De gedocumenteerde XML-API vraagt inloggegevens per e-mail en wordt niet gebruikt. Max. 10 000 rijen per filter ({content[], totalElements}); compleet vanaf ca. medio 2021 (2021-07-01), oudere jaren slechts deels bewaard. Bulk: halfjaarlijkse datasetbestanden op tenderned.nl/cms/aanbesteden-in-cijfers/datasets-aanbestedingen. Catalogus: aankondigingen-van-overheidsopdrachten---tenderned.",
  },
  {
    id: "algoritmeregister",
    naam: "Algoritmeregister",
    beheerder: "Ministerie van Binnenlandse Zaken en Koninkrijksrelaties",
    wat: "Algoritmes en AI-systemen die overheidsorganisaties (gemeenten, provincies, waterschappen, ministeries, uitvoeringsorganisaties) hebben geregistreerd: ~1 700 algoritmebeschrijvingen met doel, wettelijke grondslag, impacttoetsen (IAMA, DPIA), risico's en menselijke tussenkomst.",
    trefwoorden: ["algoritme", "algoritmes", "algoritmeregister", "ai", "kunstmatige intelligentie", "iama", "dpia", "hoog-risico", "risicoprofilering", "fraudedetectie"],
    heleWoorden: ["algorithm", "algorithms", "artificial intelligence", "ai systems", "fraud detection", "high-risk", "risk profiling", "algorithm register", "ai system"],
    skill: { naam: "algoritmeregister", tools: "algoritmes_*", voorbeelden: ["algoritmes van een organisatie (bv. Belastingdienst, gemeente Utrecht)", "welke gemeenten fraudedetectie of een risicoprofiel gebruiken ('<woorden>')", "tel algoritmes per organisatietype, beleidsterrein of impacttoets (groepeerOp)", "doel, wettelijke grondslag en IAMA van één algoritme (bv. LARS 91425951)"] },
    api: {
      type: "REST JSON (POST search)",
      basis: "https://algoritmes.overheid.nl/api/algoritme/NLD",
      docs: "https://algoritmes.overheid.nl/api/openapi.json",
      sleutel: "geen",
      voorbeeld: "https://algoritmes.overheid.nl/api/algoritme/NLD/91425951",
    },
    geverifieerd: "live",
    let: "Zoeken en tellen lopen via de algoritmes_* tools (algoritmes_search, algoritmes_detail), niet via overheid_get. Onofficiële JSON-API van de site (zoeken is een POST met JSON-body {page, limit ≤ 100, searchtext, organisation, organisationtype, …}; filterwaarden zijn exact en hoofdlettergevoelig; antwoord {results[], total_count, filter_data}). searchtext is full text over alle velden: gebruik voor één organisatie het filter organisation (org-id; gemeente-id's zijn CBS-codes, gm0344 = Utrecht); zonder exacte treffer geeft de API ongemerkt records met gelijkende woorden (algoritmes_search meldt dat). Registratie is deels vrijwillig en onvolledig: geen treffer betekent niet dat een organisatie geen algoritmes gebruikt. Gehele register als CSV: https://algoritmes.overheid.nl/api/downloads/NLD?filetype=csv. Hergebruik van teksten vrij (Copyright-pagina).",
  },
  {
    id: "rijksfinancien",
    naam: "Rijksfinanciën (begrotingen en uitgaven)",
    beheerder: "Ministerie van Financiën",
    wat: "Rijksbegroting en jaarverslagen per hoofdstuk/artikel (budgettaire tabellen), financiële instrumenten (wie kreeg hoeveel subsidie, bijdrage of lening), fiscale regelingen, zbo's.",
    trefwoorden: RIJKSFINANCIEN.trefwoorden,
    heleWoorden: RIJKSFINANCIEN.heleWoorden,
    tellenNiet: [
      // what banks and investors trade in, not what a ministry pays with
      { trefwoorden: ["financiele instrumenten"], bij: ["bank", "banken", "beurs", "beleggen", "beleggers", "handelen", "toezicht", "afm", "dnb", "wft"], behalve: ["ministerie", "ministeries", "ministry", "rijk", "begroting", "subsidie", "subsidies"] },
      { trefwoorden: VAN_HET_RIJK, zonder: BEDRAG },
      { trefwoorden: VAN_HET_RIJK, zonder: ONTVANGST },
      { trefwoorden: VAN_HET_RIJK, bij: GELD_ANDERS },
    ],
    uitsluiten: ["gemeenteraad", "raadsvoorstel", "notulen", "gemeente", "gemeenten", "gemeentelijke", "gemeentebegroting", "provincie", "provinciale", "provinciebegroting", "waterschap", "waterschappen", "aanvragen", "aanvraag", "municipal", "municipality", "municipalities", "city council"],
    skill: { naam: "rijksfinancien", tools: "rijksfin_*", voorbeelden: ["begroting van een ministerie (bv. Defensie 2025), ontwerpbegroting naast jaarverslag", "artikelen van een hoofdstuk, of een artikel/regeling zoeken op naam", "wie kreeg in 2024 hoeveel subsidie (ontvangers, regelingen, hoofdstukken)"] },
    api: {
      type: "REST JSON + CSV",
      basis: "https://www.rijksfinancien.nl/open-data/api/json",
      docs: "https://www.rijksfinancien.nl/open-data/api-documentatie",
      sleutel: "geen",
      voorbeeld: "https://www.rijksfinancien.nl/open-data/api/json/budgettaire_tabellen?year=2025&phase=OWB&chapter=X",
    },
    geverifieerd: "live",
    let: "Begroting- en instrumentvragen lopen via rijksfin_budget (budgettaire tabellen, OWB en JV, x € 1 000) en rijksfin_instruments (realisatie per ontvanger, regeling, hoofdstuk, artikel, hele euro's), niet via overheid_get. Suppletoire begrotingen, begrotingsdebatten en Kamerstukken zitten er niet in: tk_* tools (dossier <begrotingsnummer>-<hoofdstuk>, bv. 36600-VII). Licentie CC0. Fiscale regelingen en zbo's: catalogus (fiscale-regelingen-*).",
  },
  {
    id: "rivm",
    naam: "RIVM data",
    beheerder: "RIVM",
    wat: "Volksgezondheid en milieu: gezondheid en leefstijl per wijk en buurt, vaccinatiegraad, doodsoorzaken, levensverwachting en zorgkosten (StatLine); infectieziekten, geluid, stikstofdepositie, Atlas Leefomgeving-kaarten (downloads, WMS/WFS).",
    trefwoorden: ["rivm", "vaccinatie", "vaccinatiegraad", "infectieziekte", "corona", "covid", "stikstof", "depositie", "geluid", "geluidsoverlast", "milieu", "volksgezondheid", "rokers", "roken", "overgewicht", "obesitas", "eenzaamheid", "eenzaam", "doodsoorzaak", "doodsoorzaken", "levensverwachting", "zorgkosten", "gezondheidsmonitor", "ervaren gezondheid"],
    heleWoorden: ["smokers", "smoking", "loneliness", "lonely", "obesity", "overweight", "vaccination", "vaccination rate", "vaccination coverage", "causes of death", "cause of death", "life expectancy", "healthcare costs", "health care costs", "public health", "infectious diseases", "nitrogen deposition", "smoker", "infectious disease", ...GELUIDHINDER, ...HINDER_VERKEER, ...HINDER],
    skill: { naam: "rivm", tools: "rivm_*", voorbeelden: ["gezondheid, eenzaamheid of roken per gemeente, wijk of buurt (ook trend en ranglijst)", "vaccinatiegraad per gemeente of GGD-regio", "doodsoorzaken, levensverwachting en zorgkosten per gemeente"] },
    api: { type: "Downloads + WMS/WFS (GeoNetwork-catalogus)", basis: "https://data.rivm.nl/geo/<werkruimte>/wfs (bv. alo)", docs: "https://data.rivm.nl/meta/srv/dut/catalog.search", sleutel: "geen" },
    tellenNiet: [
      { trefwoorden: GELUIDHINDER, bij: [...OTHER_SUBJECT, "kamervragen", "raadsvragen"] },
      { trefwoorden: [...HINDER_VERKEER, ...HINDER], bij: HINDER_ANDERS },
      { trefwoorden: HINDER, zonder: HINDER_BRONNEN },
    ],
    geverifieerd: "live",
    let: "Cijfers per gebied: rivm_health, rivm_vaccination, rivm_mortality, rivm_care_costs (modelschattingen bij gezondheid). Milieukaarten: overheid_search_datasets met één zoekwoord (bv. geluid), author 'Rijksinstituut voor Volksgezondheid en Milieu' ('rivm' geeft 0 treffers) en formats WFS, dan overheid_dataset en overheid_query. Luchtkwaliteit: Luchtmeetnet.",
  },
  {
    id: "ndw",
    naam: "NDW verkeersdata",
    beheerder: "Nationaal Dataportaal Wegverkeer",
    wat: "Actuele en historische verkeersintensiteiten, snelheden, files, wegwerkzaamheden, matrixborden (DATEX II) en laadpunten voor elektrische auto's (DOT-NL).",
    trefwoorden: ["verkeer", "files", "file", "verkeersintensiteit", "snelheid", "wegwerkzaamheden", "snelweg", "ndw", "datex", "laadpaal", "laadpalen", "laadpunt", "laadpunten", "oplaadpunt", "oplaadpunten", "oplaadpaal", "oplaadpalen", "laadstation", "laadstations", "laadplein", "laadpleinen", "laadplek", "laadplekken", "laadinfrastructuur", "laadinfrastructuren", "snelladen", "auto opladen", "mijn auto opladen", "elektrische auto opladen", "elektrisch opladen", "auto s opladen", "elektrische auto s opladen", "opladen elektrische", "opladen elektrische auto", "voertuigen opladen", "elektrische voertuigen opladen", "ev opladen", "laadplekken voor", "laadplek elektrische", "snellader", "snelladers"],
    heleWoorden: ["traffic", "traffic jam", "traffic jams", "congestion", "roadworks", "road works", "motorway", "travel time", "travel times", "bridge openings", "charge point", "charge points", "ev charging", "ev charger", "ev chargers", "charge my car", "charge my electric", "charge my ev", "charging point", "charging points", "charging station", "charging stations", "bridge opening"],
    // parking garages with charging capacity are RDW's, a traffic decision about a charging point is a publication
    uitsluiten: ["parkeergarage", "parkeergarages", "verkeersbesluit", "verkeersbesluiten", "parking garage", "parking garages", "traffic decision", "traffic decisions"],
    skill: { naam: "ndw", tools: "ndw_*", voorbeelden: ["verkeerssituatie nu voor '<woorden>' (files, ongevallen, wegwerkzaamheden)", "files op een weg (bv. A2)", "is een brug open (bv. bij Haarlem)", "laadpalen in een gemeente of bij een adres (ook alleen vrij of snelladers)"] },
    api: { type: "Bestanden (DATEX II XML, gz); laadpunten: GeoJSON (dotnl.ndw.nu) en drie downloads (GeoJSON, OCPI-locaties, OCPI-tarieven)", basis: "https://opendata.ndw.nu", docs: "https://docs.ndw.nu", sleutel: "geen" },
    geverifieerd: "live",
    let: "Gebruik de ndw-tools: ndw_traffic_now (files, ongevallen en wegwerkzaamheden nu, per weg, provincie of plaats), ndw_bridge_openings (brugopeningen nu en gepland), ndw_matrix_signs (wat de matrixborden nu tonen), ndw_charging (laadpunten: vrij per vermogen en stekker, tarief-ids), ndw_raw (DATEX II-situaties). Laadpunten landelijk: https://opendata.ndw.nu/charging_point_locations.geojson.gz. Intensiteiten: de bestanden zelf; reistijden en geplande werkzaamheden: de CLI (dutch-data ndw travel-times, roadworks-planned). Verkeersongevallen per jaar: rws_accident_count; verkeersdoden: CBS.",
  },
  {
    id: "kaartlagen",
    naam: "Kaartlagen op één plek (WMS)",
    beheerder: "Overheden (RIVM, PDOK, provincies, gemeenten)",
    wat: "De waarde van een kaartlaag op één plek: hitte-eiland, verkoeling door groen, geluidbelasting en andere WMS-kaarten. Geen rijen, tellingen of gemiddelden.",
    trefwoorden: ["kaartlaag", "kaartlagen"],
    heleWoorden: KAART_WOORDEN,
    // what a plan or the law allows is a rule, not the value on a map
    tellenNiet: [
      { trefwoorden: KAART_WOORDEN, bij: ["omgevingswet", "omgevingsplan", "omgevingsplannen"] },
      { trefwoorden: [...GELUID_WEG, ...GELUID_TOTAAL], bij: GELUID_REGEL },
      { trefwoorden: ["verkoeling"], zonder: [...GROEN, ...VERKOELING_DOOR] },
    ],
    onderwerpen: KAART_ONDERWERPEN,
    api: { type: "WMS (GetFeatureInfo)", basis: "datasets met een WMS-resource in de catalogus, en PDOK-kaartdiensten", sleutel: "geen" },
    geverifieerd: "live",
    let: "overheid_query met `point` (adres, lat,lon of RD): één plek. Eenheid en jaar staan niet in de waarde: haal ze uit de omschrijving. Andere onderwerpen: overheid_search_datasets met formats WMS. Grondsoort, grondwater en maaiveldhoogte: bodem_place.",
  },
  {
    id: "gemeenten",
    naam: "Gemeentelijke dataportalen",
    beheerder: "Gemeenten (Amsterdam, Rotterdam, Den Haag, Utrecht, Groningen, Eindhoven, …)",
    wat: "Lokale data: afvalcontainers, parkeren, bomen, evenementen, subsidies, wijkmonitors, verkiezingsuitslagen per stembureau.",
    trefwoorden: ["afval", "afvalcontainer", "bomen", "boom", "evenementen", "subsidie", "subsidies", "speeltuin", "openbare", "verlichting", "wijkmonitor", "buurtmonitor"],
    heleWoorden: ["waste containers", "garbage", "trees", "playground", "playgrounds", "street lighting", "tree", "waste container"],
    api: { type: "divers (CKAN, ArcGIS Hub, WFS, REST)", basis: "zie catalogus: organisatie gemeente-*/data-*-nl", docs: "https://data.overheid.nl/dataset", sleutel: "meestal geen" },
    geverifieerd: "live",
    let: "Amsterdam heeft een eigen REST/WFS (api.data.amsterdam.nl). Filter de catalogus op org (bv. gemeente-rotterdam, data-utrecht-nl) of author (bronhouder).",
  },
  {
    id: "dataoverheid",
    naam: "data.overheid.nl catalogus",
    beheerder: "KOOP",
    wat: "Centrale catalogus (~21 000 datasets, CKAN 2.8, DCAT-AP-DONL): verwijst naar de bron-API of download van elke dataset.",
    trefwoorden: ["dataset", "datasets", "open data", "catalogus", "dataoverheid"],
    heleWoorden: ["data catalogue", "data catalog", "open data portal"],
    api: { type: "CKAN Action API", basis: "https://data.overheid.nl/data/api/3/action", docs: "https://data.overheid.nl/ondersteuning/data-publiceren/api", sleutel: "geen" },
    geverifieerd: "live",
    let: "Dit is de long tail: gebruik overheid_route of overheid_search_datasets.",
  },
  {
    id: "api-register",
    naam: "developer.overheid.nl API-register",
    beheerder: "Developer Overheid (BZK)",
    wat: "Register van overheids-API's (ook niet-open: BRP, Digikoppeling, DSO) met specs en contactpunten.",
    trefwoorden: ["api-register", "openapi", "api's", "developer"],
    heleWoorden: ["api register", "apis", "api catalogue"],
    api: { type: "REST", basis: "https://api.developer.overheid.nl/api-register/v1/apis", docs: "https://apis.developer.overheid.nl/apis/key-aanvragen", sleutel: "ja: gratis read-only sleutel, header X-Api-Key; dutch-data ondersteunt die sleutel (nog) niet" },
    geverifieerd: "docs",
    let: "Handig om te checken of een API bestaat en wie hem beheert; data zelf komt van de bron.",
  },
];

/** Not open / restricted: answer with the reason instead of routing. */
export const NIET_OPEN: readonly { trefwoorden: string[]; uitleg: string }[] = [
  { trefwoorden: ["brp", "persoonsgegevens", "bsn", "burgerservicenummer"], uitleg: "BRP (personen) is niet open: alleen voor overheidsorganisaties via RvIG/GBA-V. Aantallen inwoners: CBS." },
  { trefwoorden: ["microdata"], uitleg: "CBS-microdata (catalogus-organisatie cbs-microdata) is alleen via Remote Access voor erkende onderzoeksinstellingen, niet open." },
  { trefwoorden: ["belastingaangifte", "inkomen van"], uitleg: "Individuele inkomensgegevens (BRI) zijn niet open; geaggregeerd inkomen per gebied: CBS." },
];

/** Registry lookups, built once. */
export const BRON_BY_ID: ReadonlyMap<string, Bron> = new Map(BRONNEN.map((b) => [b.id, b]));
/** Registry position per id: catalog matching keeps the registry order as tie-breaker. */
export const BRON_INDEX: ReadonlyMap<string, number> = new Map(BRONNEN.map((b, i) => [b.id, i]));
