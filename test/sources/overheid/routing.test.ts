// Pure routing, text and classification logic (no network).
import { describe, expect, test } from "bun:test";
import { sources } from "../../../src/app/registry.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { classify } from "../../../src/sources/overheid/access.ts";
import { BRON_BY_ID, BRONNEN } from "../../../src/sources/overheid/bronnen.ts";
import { toHit } from "../../../src/sources/overheid/catalog.ts";
import type { PdokHit } from "../../../src/sources/overheid/pdok-match.ts";
import { advise, bronVoor, bronView, hitView, nietOpen, rank, route } from "../../../src/sources/overheid/routing.ts";
import { fmt, label, licentie, sameWord, terms, tokMatch } from "../../../src/sources/overheid/text.ts";

const FT = "http://publications.europa.eu/resource/authority/file-type/";

const CONFIG = loadConfig({});

describe("text", () => {
  test("terms drops stopwords and numbers, keeps years", () => {
    expect(terms("Hoeveel woninginbraken waren er in Utrecht in 2024, top 10?")).toEqual(["woninginbraken", "utrecht", "2024", "top"]);
    expect(terms("Één café")).toEqual(["cafe"]); // accents folded, "een" is a stopword
  });
  test.each([
    ["kenteken", "kenteken", 2],
    ["kentekens", "kenteken", 1],
    ["inbraken", "inbraak", 1],
    ["kamerleden", "kamerlid", 1],
    ["misdrijven", "misdrijf", 1],
    ["woninginbraken", "woningen", 0], // compound ≠ stem
    ["wet", "wetten", 0], // < 4 chars: exact only
  ] as const)("tokMatch(%s, %s) = %d", (t, k, want) => {
    expect(tokMatch(t, k)).toBe(want);
  });
  test("labels, formats, licenses", () => {
    expect(label("http://standaarden.overheid.nl/owms/terms/Openbare_orde_en_veiligheid")).toBe("Openbare orde en veiligheid");
    expect(label("http://standaarden.overheid.nl/owms/terms/Utrecht_(gemeente)")).toBe("Utrecht (gemeente)");
    expect(label("http://standaarden.overheid.nl/owms/terms/Verkeer_(thema)")).toBe("Verkeer");
    expect(label("http://x/terms/bad%zz")).toBe("bad%zz"); // malformed escape does not throw
    expect(fmt(`${FT}WFS_SRVC`)).toBe("WFS");
    expect(fmt(`${FT}RDF_TURTLE`)).toBe("RDF TURTLE");
    expect(fmt("https://data.overheid.nl/format/unknown")).toBe("?");
    expect(licentie("http://creativecommons.org/licenses/by/4.0/deed.nl")).toBe("CC-BY-4.0");
    expect(licentie("http://creativecommons.org/publicdomain/zero/1.0/deed.nl")).toBe("CC0-1.0");
    expect(licentie("http://creativecommons.org/publicdomain/mark/1.0/deed.nl")).toBe("Public Domain Mark");
    expect(licentie("http://standaarden.overheid.nl/owms/terms/geslotenlicentie")).toBe("gesloten licentie");
  });
});

describe("routing", () => {
  const top = (q: string) => route(q)[0]?.bron.id;
  test.each([
    ["hoeveel woninginbraken in Utrecht", "politie"],
    ["hoe stemde de VVD over moties", "tweede-kamer"],
    ["wie zitten er in de Tweede Kamer", "tweede-kamer"],
    ["aantal inwoners per gemeente", "cbs"],
    ["APK vervaldatum kenteken", "rdw"],
    ["waterstand Lobith", "rws-water"],
    ["fijnstof Eindhoven", "luchtmeetnet"],
    ["neerslag De Bilt vorige maand", "knmi-klimatologie"],
    ["hoeveel rokers zijn er in Enschede", "rivm"],
    ["eenzaamheid per wijk", "rivm"],
    ["vaccinatiegraad per gemeente", "rivm"],
    ["doodsoorzaken in mijn gemeente", "rivm"],
    ["aantal ziekenhuisopnamen volgens CBS", "cbs"],
    ["KNMI radar verwachting", "knmi"],
    ["uitspraken rechtbank huurrecht", "rechtspraak"],
    ["gemeentegrenzen geojson", "pdok"],
    ["BGT WFS", "pdok"],
    ["bouwjaar Dam 1", "bag-brk"],
    ["kadastraal perceel bij een adres", "bag-brk"],
    ["slagingspercentage examens per school", "duo"],
    ["is dit pand een rijksmonument", "rce"],
    ["lijst van monumenten in een gemeente", "rce"],
    ["welke gemeenten krijgen een herindeling", "roo"],
    ["is dit een zelfstandig bestuursorgaan", "roo"],
    ["wat is het OIN van een waterschap", "roo"],
    ["adres van het ministerie van defensie", "roo"],
    ["adres ministerie van Financiën", "roo"],
    ["fusie van gemeenten", "roo"],
    ["welke medicijnen zijn er met metformine", "cbg"],
    ["waar vind ik de bijsluiter van een geneesmiddel", "cbg"],
    ["gemeenteblad parkeerverordening", "officiele-publicaties"],
    ["In welke zones van Breda geldt betaald parkeren?", "rdw"],
    ["waar liggen de parkeerzones van Zwolle", "rdw"],
    ["parkeervergunning voor vergunninghouders in Apeldoorn", "rdw"],
    ["parkeergebied voor bewoners", "rdw"],
    ["is er een blauwe zone in Ede", "rdw"],
    ["waar is in Delft nog een parkeerplek vrij", "rdw"],
    ["vrije parkeerplaatsen in Zwolle", "rdw"],
    ["bezetting parkeergarage Vrijthof", "rdw"],
    ["Wat publiceerde de gemeente Haarlem het afgelopen jaar in het Gemeenteblad over de uitbreiding van betaald parkeren?", "officiele-publicaties"],
    ["verkeersbesluit parkeervergunningen", "officiele-publicaties"],
    ["besluit invoering betaald parkeren", "officiele-publicaties"],
    ["raadsvoorstel betaald parkeren", "ori"],
    ["gemeenteraad betaald parkeren motie", "ori"],
    ["monumenten in het park", "rce"],
    ["grenzen nationaal park geojson", "pdok"],
    // words of a publication do not take a vehicle question away from RDW
    ["bekendmakingen van de RDW over kentekens", "rdw"],
    ["Staatscourant tarieven RDW kenteken", "rdw"],
    ["hoeveel elektrische auto's staan er geregistreerd volgens de bekendmaking", "rdw"],
    ["woo-besluiten over stikstof", "open-overheid"], // hyphenated word split
    ["aanbestedingen van de gemeente Utrecht", "tenderned"],
    ["algoritmes van de Belastingdienst", "algoritmeregister"],
    ["welke gemeenten gebruiken AI voor fraudedetectie", "algoritmeregister"],
    ["raadsvoorstel laadpalen gemeenteraad Utrecht", "ori"],
    ["waar vind ik laadpalen in Nederland", "ndw"],
    ["hoeveel laadpalen zijn er in Utrecht", "ndw"],
    ["oplaadpunt in de buurt", "ndw"],
    ["charging points in Rotterdam", "ndw"],
    ["waar staat een laadplein", "ndw"],
    ["zijn er laadpleinen in Ede", "ndw"],
    ["vrije laadplek in Delft", "ndw"],
    ["laadinfrastructuur in Zwolle", "ndw"],
    ["laadinfrastructuur per gemeente", "ndw"],
    ["waar kan ik snelladen", "ndw"],
    ["charge point near Dam 1", "ndw"],
    ["charge points in Utrecht", "ndw"],
    ["ev charging in Amsterdam", "ndw"],
    ["ev charger nearby", "ndw"],
    ["where are ev chargers in Breda", "ndw"],
    ["where can I charge my electric car", "ndw"],
    ["elektrische auto opladen", "ndw"],
    ["laadplek elektrische auto", "ndw"],
    ["waar kan ik elektrische auto's opladen", "ndw"],
    ["opladen elektrische auto", "ndw"],
    ["elektrische voertuigen opladen", "ndw"],
    ["laadplekken voor elektrische auto's", "ndw"],
    ["EV opladen in Delft", "ndw"],
    ["Welke parkeergarages zijn er in Utrecht en hoeveel laadpunten hebben ze?", "rdw"],
    ["parkeergarage met laadpunten", "rdw"],
    ["verkeersbesluit laadpaal Utrecht", "officiele-publicaties"],
    ["parkeergarage met laadplekken in Utrecht", "rdw"],
    ["in welke parkeergarage kan ik mijn elektrische auto opladen", "rdw"],
    ["parkeergarage opladen", "rdw"],
    ["verbruik en opladen van kenteken AB-123-C", "rdw"],
    ["waar kan ik mijn auto opladen", "ndw"],
    ["where can I charge my car", "ndw"],
    ["where can I charge my ev", "ndw"],
    ["rijksbegroting defensie uitgaven", "rijksfinancien"],
    ["hoe stemde de eerste kamer over het wetsvoorstel", "eerste-kamer"],
    ["senaat stemming pensioenwet", "eerste-kamer"],
    ["verkiezingsuitslag tweede kamer 2023 per gemeente", "kiesraad"],
    ["uitslag stemming motie stikstof", "tweede-kamer"], // 'uitslag' alone is a vote result
    ["nevenfuncties van rechters", "rechtspraak"],
    ["Hoe stemde de Eerste Kamer?", "eerste-kamer"], // phrases match through punctuation
    ["Eerste Kamer, stemming pensioenwet", "eerste-kamer"],
    ["moties over verkiezingen", "tweede-kamer"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  test.each(["ov-chipkaart opladen", "telefoon opladen", "where can I charge my phone"])("%s is not about charging points", (q) => {
    expect(route(q).map((m) => m.bron.id)).not.toContain("ndw");
  });
  test.each(["welke auto's vallen onder het verkeersbesluit zero-emissiezone", "kenteken verkeersbesluit", "staatscourant apk regeling"])("%s: RDW is still named", (q) => {
    expect(route(q).map((m) => m.bron.id)).toContain("rdw");
  });
  test.each(["bezetting van ziekenhuisbedden in Utrecht", "vrije plaatsen op de basisschool", "bezetting van laadpalen in Ede"])("%s: occupancy alone does not name RDW", (q) => {
    expect(route(q).map((m) => m.bron.id)).not.toContain("rdw");
  });
  test("vergunninghouders are also refugees with a permit to stay: the word alone is not about parking", () => {
    expect(route("hoeveel vergunninghouders zijn gehuisvest in Breda").map((m) => m.bron.id)).not.toContain("rdw");
  });
  test("a publication about parking does not name RDW", () => {
    expect(route("bekendmaking betaald parkeren Breda").map((m) => m.bron.id)).not.toContain("rdw");
  });
  test("budget words of a gemeente don't route to Rijksfinanciën", () => {
    expect(top("begroting gemeente Amsterdam")).not.toBe("rijksfinancien");
    for (const q of ["begroting gemeenteraad", "raadsvoorstel begroting", "notulen gemeenteraad begroting"]) expect(top(q)).toBe("ori");
  });
  test("generic election words don't drop the Tweede Kamer", () => {
    expect(route("kamervragen over de opkomst bij verkiezingen").map((m) => m.bron.id)).toContain("tweede-kamer");
  });
  test("'kamer' alone doesn't route to the Tweede Kamer", () => {
    expect(route("kamerverhuur studenten").some((m) => m.bron.id === "tweede-kamer")).toBe(false);
  });
  test("closed data is flagged", () => {
    expect(nietOpen("BSN van inwoners")[0]).toMatch(/BRP/);
    expect(nietOpen("inkomen van mijn buurman")[0]).toMatch(/BRI/);
    expect(nietOpen("inwoners per gemeente")).toEqual([]);
  });
  test("registry is well-formed; sibling skills name a tool prefix, never a shell command", () => {
    const ids = BRONNEN.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const b of BRONNEN) {
      expect(b.trefwoorden.every((k) => k === k.toLowerCase())).toBe(true);
      expect(b.api.basis.length).toBeGreaterThan(5);
      expect(b.api.sleutel.length).toBeGreaterThan(1);
      const text = JSON.stringify(b);
      expect(text).not.toContain("bun ");
      expect(text).not.toContain(".ts ");
      if (b.skill) expect(b.skill.tools).toMatch(/^(cbs|politie|tk|rechtspraak|rdw|pdok|lucht|knmi|tenderned|bekendmakingen|raad|algoritmes|rijksfin|woo|duo|rivm|kiesraad|rce|roo|cbg|dso|bodem|wetten|rws|ndw)_\*$/);
    }
  });
  test("every data source with its own tools is named by a registry source", () => {
    const named = new Set(BRONNEN.map((b) => b.skill?.tools));
    const missing = sources.map((s) => `${s.id}_*`).filter((t) => t !== "overheid_*" && t !== "dutch-data_*" && !named.has(t));
    expect(missing).toEqual([]);
  });
  test("bronView has one key set for every source", () => {
    const keys = new Set(BRONNEN.map((b) => Object.keys(bronView(b, CONFIG)).join(",")));
    expect(keys.size).toBe(1);
    const knmi = bronView(BRON_BY_ID.get("knmi")!, CONFIG);
    expect(knmi).toMatchObject({ skill: null });
    expect((knmi.api as { sleutel: string }).sleutel).toContain("dutch-data ondersteunt die sleutel (nog) niet");
    expect(Object.keys(knmi).filter((k) => k.startsWith("sleutel"))).toEqual([]); // no key status: dutch-data sends none
  });
});

describe("routing to the BRO (bodem)", () => {
  test.each([
    "welke grondsoort zit onder dit adres",
    "hoe hoog komt het grondwater",
    "hoe veranderde het grondwater bij de dichtstbijzijnde peilbuis sinds 2020",
    "wat zit er in de grond tot 30 meter",
    "welke boringen en sonderingen zijn er in de buurt",
    "what soil type is under this address",
    "how high does the groundwater get",
    "how did groundwater change at the nearest well since 2020",
    "what is in the ground to 30 m",
    "which drillings and CPTs are nearby",
    "sonderingen in de waterbodem van het IJ",
    "grondwaterstand rond de tunnel bij Leidsche Rijn",
    "grondwaterstand bij bodemdaling in Gouda",
    "hoe diep het grondwater zit voordat ik leidingen leg",
    "boringen langs het trace van de kabels bij Borssele",
    "CPT near Dam 1, Amsterdam",
    "grondonderzoek bij het stadhuis van Delft",
    "zit er klei of zand onder het gemeentehuis",
    "welke grondsoort heeft de grond bij de kerk",
    "hoe hoog ligt mijn huis boven NAP",
    "height above sea level of an address",
    "welke bodemsoort is er in Gouda",
    "wat zit er in de ondergrond van Gouda",
    "hoe hoog ligt Dam 1 t.o.v. NAP",
    "hoogte van mijn adres ten opzichte van NAP",
    "grondwaterstand t.o.v. NAP bij de dijk in Lent",
    "Welke grondsoort heeft de grond onder mijn woning?",
    "Wat voor grond zit er onder mijn huis?",
    "Zit er veen onder Dorpsstraat 1 Zegveld?",
    "Sta ik op kleigrond of veengrond?",
    "Is there clay or sand under Dam 1 Amsterdam?",
    "Is my house built on peat?",
    "Ligt mijn huis onder zeeniveau?",
    "Hoeveel meter onder NAP ligt mijn straat?",
    "How far below sea level is Dam 1 Amsterdam?",
    "height above NAP at Dam 1",
    "water table depth at Dam 1 Amsterdam",
    "cone penetration tests near Dam 1",
    "Which monitoring wells are near Zegveld",
    "grondwaterstanden in Zegveld",
    "bodemsoorten in Utrecht",
    "Wat is de bodem bij Dam 1 Amsterdam?",
    "Wat voor bodem heb ik in mijn tuin?",
    "Welke bodem ligt er onder Gouda?",
    "How high above sea level is my house?",
    "height above sea level of Dam 1 Amsterdam",
    "hoogte boven zeeniveau van Dam 1 Amsterdam",
    "Hoe hoog ligt mijn adres boven zeeniveau?",
    "Hoe hoog ligt Dam 1 boven de zeespiegel?",
    "Staat mijn woning op veen?",
    "Is there peat under my house?",
    "Does my house stand on clay?",
    "Welke grond zit er onder mijn huis?",
    "Op welke grond staat mijn huis?",
    "Op welke grond is mijn huis gebouwd?",
    "Welke grond heb ik in de tuin?",
    "Uit welke grond bestaat mijn tuin?",
    "What is under the ground at Domplein 29 Utrecht?",
    "Is het hier een klei- of veenbodem?",
    // a permit, quality, a river or a dike beside the question does not take it away
    "Hoe diep is het grondwater, ik vraag een omgevingsvergunning aan voor een kelder",
    "Zijn er boringen bij mijn huis, volgens de vergunning voor de buren?",
    "quality of the groundwater level series near Zegveld",
    "Hoe hoog ligt mijn huis aan de Maas ten opzichte van NAP?",
    "Hoeveel meter boven NAP ligt mijn huis aan de dijk?",
    "Ligt mijn huis in Nederland onder zeeniveau?",
    "Tot hoe dicht onder het maaiveld staat het water in een natte winter bij het gemeentehuis van Zegveld?",
  ])("%s", (q) => {
    expect(route(q)[0]?.bron.id).toBe("bodem");
  });
  // soil, groundwater and ground height at a place: bodem_place is the first call, and no map call competes with it
  test.each([
    "maaiveldhoogte op een punt",
    "wat is de maaiveldhoogte op Coolsingel 40",
    "hoogte van het maaiveld bij Neude 11",
    "AHN hoogte op Dam 1",
    "ground height at an address",
    "elevation at Dam 1",
    "what is the elevation of my house",
    "surface elevation at Dam 1",
    "elevation of Dam 1 Amsterdam",
    "elevation for Dam 1",
    "What is the elevation in Utrecht?",
    "bodemkaart op mijn adres",
    "bodemtype op Dam 1",
    "what is the soil type at this address",
    "soil type at 52.09, 5.12",
    "soil map at Dam 1",
    "grondwaterstand op mijn adres",
    "groundwater depth at my address",
    "Hoe diep zit het water onder de grond in de polder bij Zegveld, volgens de peilbuizen daar?",
  ])("one place, bodem_place first: %s", (q) => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    const ms = route(q);
    expect(ms[0]?.bron.id).toBe("bodem");
    expect(rank(ms, Array(8).fill(cbsHit))[0]?.bron.id).toBe("bodem");
    const tips = advise(ms, [], [], terms(q), CONFIG);
    expect(tips[0]).toStartWith("Gedekt door skill bodem (tools bodem_*): bodem_place");
    expect(tips.join("\n")).not.toContain("overheid_query");
  });
  test.each([
    "waterstand Lobith",
    "waterbodem kwaliteit van de Maas",
    "bodemverontreiniging op dit perceel",
    "soil pollution near the school",
    "grondprijs per vierkante meter",
    "bouwgrond te koop in Ede",
    "bodemdaling in Gouda",
    "boring van een tunnel onder de Schelde",
    "ondergrondse parkeergarage Utrecht",
    "GHG emissions of industry",
    "greenhouse gas GHG inventory",
    "boringen voor een tunnel onder de Schelde",
    "verontreinigd grondwater bij de fabriek",
    "kabels en leidingen in de grond",
    "artikel 12 van de Grondwet",
    "restaurant op de begane grond van Grote Markt 1",
    "onder welk bestuur valt deze school",
    "PFAS in de grond",
    "PFAS in grondwater",
    "asbest in de grond",
    "verontreinigde grond",
    "soil samples lead",
    "archeologische opgravingen in de grond",
    "waterstand boven NAP bij Lobith",
    "peil van de Rijn bij Lobith boven NAP",
    "peil van de Rijn t.o.v. NAP",
    "doorvaarthoogte brug boven NAP",
    "height of the Rhine above sea level",
    "welke gemeenten liggen boven NAP",
    "inwoners die onder NAP wonen",
    "hoeveel lood zit er in de grond",
    "sanering in de grond olie",
    "ondergrond van het voetbalveld",
    "wave elevation",
    "sea surface elevation",
    "elevation at the bridge",
    "elevation of the bridge over the Maas",
    // the bare words bodem, grond and ground say too little
    "Is de bodem vervuild bij Dam 1 Amsterdam?",
    "Zit er PFAS in de bodem bij mijn huis?",
    "lood in de bodem in Amsterdam",
    "bodem van de Noordzee",
    "erfpacht grond Amsterdam",
    "eigenaar van de grond",
    "ground lease Amsterdam",
    "Hoeveel nitraat zit er in het grondwater?",
    "groundwater quality in Brabant",
    "cpt inflation",
    "boringen naar aardgas",
    "soil prices",
    "soil subsidence in Gouda",
    "archeologische boringen in Utrecht",
    "How much of the Netherlands is below sea level?",
    "Hoeveel mensen wonen onder zeeniveau?",
    "Hoeveel procent van Nederland ligt onder zeeniveau?",
    "Welk deel van Nederland ligt onder zeeniveau?",
    "Hoeveel woningen liggen onder zeeniveau?",
    "How many houses are below sea level?",
    "Hoeveel mensen wonen op kleigrond?",
    "Hoe hoog staat de zeespiegel ten opzichte van NAP?",
    "Hoeveel meter boven NAP staat de zeespiegel bij Vlissingen?",
    "PFAS groundwater levels Dordrecht",
    "Is er veen vervuild met PFAS?",
    // "op welke grond" also asks for a legal ground
    "Op welke grond kan de gemeente mijn aanvraag weigeren?",
    "Welke grond heb ik om bezwaar te maken?",
    "cables under the ground at Dam 1",
    "Hoe hoog ligt mijn inkomen vergeleken met de buurt?",
    "Welke grond verkoopt de gemeente Utrecht?",
    "Welke grond is van de gemeente?",
    "Welke grond heeft Staatsbosbeheer?",
    "Is the soil clean at my address?",
    "heavy metals in the soil Amsterdam",
    "wat zit er in de grond bij mijn huis aan zware metalen",
    "wat voor bodem met PFAS ligt er in Dordrecht",
    "prijs van kleigrond per hectare",
    "archaeology in the ground Dam 1",
    "Hoeveel meter onder NAP ligt de Maastunnel?",
    "parkeergarage onder de grond Utrecht",
    "politiek akkoord veen onder stikstof",
    "Hoeveel zand onder de weg A2",
    "Hoeveel meter boven NAP staat de Rijn bij Lobith",
    "water level above NAP at Lobith",
  ])("not: %s", (q) => {
    expect(route(q).map((m) => m.bron.id)).not.toContain("bodem");
  });
  test.each([
    "maximale bouwhoogte boven maaiveld",
    "maaiveldhoogte in het omgevingsplan",
    "bouwhoogte ten opzichte van het maaiveld volgens het bestemmingsplan",
  ])("a height in a plan is dso's: %s", (q) => {
    expect(route(q)[0]?.bron.id).toBe("dso");
  });
  test.each([
    ["regels voor maaiveld ophogen in de omgevingsverordening", "dso"],
    ["kelder onder grondwaterstand mag dat volgens omgevingsplan", "dso"],
    ["boringen vergunning Waddenzee", "officiele-publicaties"],
    ["groundwater permit", "officiele-publicaties"],
    ["Op welke grond kan de rechter een contract ontbinden?", "rechtspraak"],
    ["hoogte van het gebouw boven maaiveld", "bag-brk"],
  ])("a rule, a permit or a building: %s is for %s", (q, id) => {
    const ms = route(q);
    expect(ms[0]?.bron.id).toBe(id);
    expect(ms.map((m) => m.bron.id)).not.toContain("bodem");
  });
  test("a dataset on publiek.broservices.nl names the bodem tools", () => {
    const d = { name: "x", res_format: [`${FT}JSON`], res_url: ["https://publiek.broservices.nl/gm/gld/v1/objects/GLD000000013726"] };
    expect(classify(d)).toMatchObject({ type: "bro", skill: expect.stringContaining("bodem_*") });
    expect(bronVoor(toHit(d))).toBe("bodem");
  });
  test.each(["https://service.pdok.nl/tno/bro-bodemkaart/wms/v1_0", "https://service.pdok.nl/tno/bro-model-grondwaterspiegeldiepte/wms/v2_0", "https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1"])("the maps and wells at PDOK name them too: %s", (url) => {
    const d = { name: "x", res_format: [`${FT}WMS`], res_url: [url] };
    // the route stays: overheid_query can still read it
    expect(classify(d)).toMatchObject({ type: url.includes("/ogc/") ? "ogc-api" : "wms", endpoint: url, skill: expect.stringContaining("bodem_place") });
    expect(bronVoor(toHit(d))).toBe("bodem");
  });
  test("a BRO map that no bodem tool reads stays with PDOK", () => {
    expect(classify({ name: "x", res_format: [`${FT}WMS`], res_url: ["https://service.pdok.nl/tno/bro-geomorfologischekaart/wms/v2_0"] }).skill).toBeNull();
    expect(classify({ name: "x", res_format: [`${FT}WMS`], res_url: ["https://service.pdok.nl/tno/bro-grondwatermonitoringnetten/wms/v1_0"] }).skill).toBeNull();
  });
});

describe("advise", () => {
  test("prefers a covering sibling and fills in the search words", () => {
    const tips = advise(route("werkloosheid per gemeente"), [], [], ["werkloosheid", "gemeente"], CONFIG);
    expect(tips[0]).toBe("Gedekt door skill cbs-data (tools cbs_*): zoek StatLine-tabellen op 'werkloosheid gemeente' en haal waarden per gemeente op");
  });
  test("Eerste Kamer advice names the source, not a covering skill", () => {
    const tips = advise(route("hoe stemde de eerste kamer over het wetsvoorstel"), [], [], ["wetsvoorstel"], CONFIG);
    expect(tips[0]).toStartWith("Bron: Eerste Kamer");
    expect(tips.join(" ")).not.toContain("Gedekt door skill");
  });
  test("rechtspraak questions route to the rechtspraak tools", () => {
    expect(advise(route("uitspraken van de hoge raad over witwassen"), [], [], [], CONFIG)[0]).toStartWith("Gedekt door skill rechtspraak (tools rechtspraak_*)");
  });
  test.each([
    ["wat zegt artikel 3:4 Awb", "wetten (tools wetten_*)"],
    ["waterstand Lobith", "rws (tools rws_*)"],
    ["dodelijke verkeersongevallen Utrecht", "rws (tools rws_*)"],
    ["file op de A2 nu", "ndw (tools ndw_*)"],
  ])("'%s' is covered by %s, not sent to the raw API", (vraag, skill) => {
    expect(advise(route(vraag), [], [], [], CONFIG)[0]).toStartWith(`Gedekt door skill ${skill}`);
  });
  test("a queryable catalog hit gets overheid_query calls; no hits a search tip", () => {
    const hit = hitView(toHit({ name: "rdw-x", title: "x", identifier: "https://opendata.rdw.nl/api/views/abcd-ef12" }));
    const tips = advise([], [hit], [], [], CONFIG);
    expect(tips[0]).toContain('overheid_query {dataset: "rdw-x", schema: true}');
    expect(advise([], [], ["BRP is niet open"], [], CONFIG).join("\n")).toContain("overheid_search_datasets");
  });
  test("catalog votes lift a source that the words missed", () => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    const ranked = rank(route("fietsenstallingen"), [cbsHit, cbsHit]);
    expect(ranked.some((m) => m.bron.id === "cbs" && m.op.includes("2 catalogus-treffers"))).toBe(true);
  });
  test("an RIVM StatLine hit counts for rivm only when the question already names a RIVM topic", () => {
    const hit = hitView(
      toHit({
        name: "r",
        title: "r",
        identifier: "https://dataderden.cbs.nl/ODataApi/OData/50151NED",
        authority: "http://standaarden.overheid.nl/owms/terms/Rijksinstituut_voor_Volksgezondheid_en_Milieu",
      }),
    );
    expect(rank(route("vaccinatiegraad"), Array(8).fill(hit))[0]?.bron.id).toBe("rivm");
    expect(rank(route("drinkwater"), [hit, hit]).map((m) => m.bron.id)).not.toContain("rivm");
  });

});

describe("classify", () => {
  test("CBS StatLine table → cbs_* tools", () => {
    const t = classify({
      name: "x",
      identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED",
      authority: "http://standaarden.overheid.nl/owms/terms/Centraal_Bureau_voor_de_Statistiek",
      res_format: [`${FT}JSON`],
      res_url: ["https://opendata.cbs.nl/ODataApi/OData/83723NED"],
    });
    expect(t).toEqual({ type: "cbs-odata", tabel: "83723NED", endpoint: "https://datasets.cbs.nl/odata/v1/CBS/83723NED", skill: "cbs-data: cbs_* tools, tabel 83723NED" });
  });
  test("Politie table on dataderden → politie_* tools", () => {
    const t = classify({
      name: "x",
      identifier: "https://dataderden.cbs.nl/ODataApi/OData/47022NED",
      authority: "http://standaarden.overheid.nl/owms/terms/Politie",
      res_url: ["https://data.politie.nl/#/Politie/nl/dataset/47022NED/table"],
      res_format: [`${FT}ATOM`],
    });
    expect(t).toMatchObject({ type: "politie-odata", tabel: "47022NED", skill: "politie-data: politie_* tools, tabel 47022NED" });
  });
  test("RDW → Socrata resource", () => {
    expect(
      classify({ name: "x", identifier: "https://opendata.rdw.nl/api/views/ynha-fuwp", res_url: ["https://opendata.rdw.nl/api/v3/views/ynha-fuwp/export.csv?accessType=DOWNLOAD"], res_format: [`${FT}CSV`] }),
    ).toMatchObject({ type: "socrata", tabel: "ynha-fuwp", endpoint: "https://opendata.rdw.nl/resource/ynha-fuwp.json" });
  });
  test("PDOK: OGC API preferred over WFS/WMS", () => {
    const d = {
      name: "x",
      title: "x",
      identifier: "https://nationaalgeoregister.nl/geonetwork?uuid=x",
      organization: "nationaalgeoregister-nl",
      res_format: [`${FT}WFS_SRVC`, `${FT}WMS_SRVC`, `${FT}HTML`],
      res_url: [
        "https://service.pdok.nl/kadaster/brk-bestuurlijke-gebieden/wfs/v1_0?request=GetCapabilities&service=WFS",
        "https://service.pdok.nl/x/wms/v1_0",
        "https://api.pdok.nl/kadaster/brk-bestuurlijke-gebieden/ogc/v1",
      ],
    };
    expect(classify(d)).toEqual({ type: "ogc-api", endpoint: "https://api.pdok.nl/kadaster/brk-bestuurlijke-gebieden/ogc/v1", tabel: null, skill: null });
    expect(bronVoor(toHit(d))).toBe("pdok");
  });
  test("a dataset served by api.luchtmeetnet.nl routes to the luchtmeetnet source and names the lucht_* tools", () => {
    const d = { name: "x", res_format: [`${FT}JSON`], res_url: ["https://api.luchtmeetnet.nl/open_api/stations"] };
    expect(classify(d)).toEqual({ type: "luchtmeetnet", endpoint: "https://api.luchtmeetnet.nl/open_api", tabel: null, skill: expect.stringContaining("lucht_*") });
    expect(bronVoor(toHit(d))).toBe("luchtmeetnet");
  });
  test("a dataset on repository.overheid.nl or officielebekendmakingen.nl routes to the publications source and names the bekendmakingen_* tools", () => {
    for (const u of ["https://repository.overheid.nl/frbr/officielepublicaties/gmb/2026/gmb-2026-1/1/xml/gmb-2026-1.xml", "https://zoek.officielebekendmakingen.nl/gmb-2026-1.html"]) {
      const d = { name: "x", res_format: [`${FT}HTML`], res_url: [u] };
      expect(classify(d)).toEqual({ type: "bekendmakingen", endpoint: "https://repository.overheid.nl/sru", tabel: null, skill: expect.stringContaining("bekendmakingen_*") });
      expect(bronVoor(toHit(d))).toBe("officiele-publicaties");
    }
  });
  test("a dataset on openbesluitvorming.nl or openraadsinformatie.nl routes to the ori source and names the raad_* tools", () => {
    for (const u of ["https://openbesluitvorming.nl/api/search?query=x", "https://api.openraadsinformatie.nl/v1/elastic"]) {
      const d = { name: "x", res_format: [`${FT}JSON`], res_url: [u] };
      expect(classify(d)).toEqual({ type: "raad", endpoint: "https://openbesluitvorming.nl/api", tabel: null, skill: expect.stringContaining("raad_*") });
      expect(bronVoor(toHit(d))).toBe("ori");
    }
  });
  test("the shared SRU endpoint and the parliamentary papers (kst) are not the bekendmakingen source", () => {
    for (const u of ["https://repository.overheid.nl/sru", "https://repository.overheid.nl/frbr/officielepublicaties/kst/2026/kst-36000-1/1/xml/kst-36000-1.xml"]) {
      const d = { name: "x", res_format: [`${FT}HTML`], res_url: [u] };
      expect(classify(d).type).not.toBe("bekendmakingen");
    }
  });
  test("publications are the primary route with the bekendmakingen skill and a filled-in example", () => {
    const tip = advise(route("gemeenteblad parkeerverordening"), [], [], ["parkeerverordening"], CONFIG)[0];
    expect(tip).toStartWith("Gedekt door skill bekendmakingen (tools bekendmakingen_*)");
    expect(tip).toContain("parkeerverordening");
  });
  test("luchtmeetnet is the primary route with a filled-in skill example", () => {
    expect(advise(route("luchtkwaliteit Rotterdam"), [], [], ["luchtkwaliteit", "rotterdam"], CONFIG)[0]).toStartWith("Gedekt door skill luchtmeetnet (tools lucht_*)");
  });
  test("a dataset served by www.tenderned.nl/papi routes to the tenderned source and names the tenderned_* tools", () => {
    const d = { name: "x", res_format: [`${FT}JSON`], res_url: ["https://www.tenderned.nl/papi/tenderned-rs-tns/publicaties"] };
    expect(classify(d)).toEqual({ type: "tenderned", endpoint: "https://www.tenderned.nl/papi/tenderned-rs-tns/v2", tabel: null, skill: expect.stringContaining("tenderned_*") });
    expect(bronVoor(toHit(d))).toBe("tenderned");
  });
  test("subsidy and begroting questions route to rijksfinancien", () => {
    expect(route("wie kreeg subsidie ontvanger")[0]?.bron.id).toBe("rijksfinancien");
  });
  test("a dataset served by rijksfinancien.nl/open-data/api routes to the rijksfinancien source and names the rijksfin_* tools", () => {
    const d = { name: "x", res_format: [`${FT}JSON`], res_url: ["https://www.rijksfinancien.nl/open-data/api/json/budgettaire_tabellen?year=2025&phase=OWB"] };
    expect(classify(d)).toEqual({ type: "rijksfin", endpoint: "https://www.rijksfinancien.nl/open-data/api/json", tabel: null, skill: expect.stringContaining("rijksfin_*") });
    expect(bronVoor(toHit(d))).toBe("rijksfinancien");
  });
  test("other rijksfinancien.nl pages are not the API route", () => {
    const d = { name: "x", res_format: [`${FT}HTML`], res_url: ["https://www.rijksfinancien.nl/open-data/api-documentatie"] };
    expect(classify(d).type).not.toBe("rijksfin");
  });
  test("rijksfinancien is the primary route with the rijksfinancien skill", () => {
    expect(advise(route("rijksbegroting defensie uitgaven"), [], [], ["defensie"], CONFIG)[0]).toStartWith("Gedekt door skill rijksfinancien (tools rijksfin_*)");
  });
  test("other tenderned.nl pages are not the API route", () => {
    const d = { name: "x", res_format: [`${FT}HTML`], res_url: ["https://www.tenderned.nl/cms/aanbesteden-in-cijfers/datasets-aanbestedingen"] };
    expect(classify(d).type).not.toBe("tenderned");
  });
  test("woo publications are the primary route with the woo skill", () => {
    expect(advise(route("woo-besluiten over stikstof"), [], [], ["stikstof"], CONFIG)[0]).toStartWith("Gedekt door skill woo (tools woo_*)");
  });
  test("school questions are the primary route with the duo skill", () => {
    expect(advise(route("slagingspercentage middelbare scholen Enschede"), [], [], ["enschede"], CONFIG)[0]).toStartWith("Gedekt door skill duo (tools duo_*)");
  });
  test("RIVM health figures are the primary route with the rivm skill", () => {
    expect(advise(route("vaccinatiegraad in Enschede"), [], [], ["vaccinatiegraad"], CONFIG)[0]).toStartWith("Gedekt door skill rivm (tools rivm_*)");
  });
  test("tenderned is the primary route with a filled-in skill example", () => {
    expect(advise(route("openstaande aanbestedingen software"), [], [], ["openstaande", "aanbestedingen", "software"], CONFIG)[0]).toStartWith("Gedekt door skill tenderned (tools tenderned_*)");
  });
  test("BAG, BRK kadastrale kaart and Locatieserver endpoints route to bag-brk", () => {
    for (const url of [
      "https://api.pdok.nl/kadaster/bag/ogc/v2",
      "https://api.pdok.nl/kadaster/brk-kadastrale-kaart/ogc/v1",
      "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free",
    ])
      expect(bronVoor({ toegang: { type: "ogc-api", endpoint: url, tabel: null, skill: null }, organisatie: null, bron: null })).toBe("bag-brk");
  });
  test("knmi-klimatologie is the primary route for weather history, with the knmi skill and tools", () => {
    expect(advise(route("neerslag De Bilt vorige maand"), [], [], ["neerslag", "bilt"], CONFIG)[0]).toStartWith("Gedekt door skill knmi (tools knmi_*)");
  });
  test("bag-brk is the primary route with a filled-in skill example", () => {
    expect(advise(route("bouwjaar Dam 1"), [], [], ["bouwjaar", "dam"], CONFIG)[0]).toStartWith("Gedekt door skill pdok (tools pdok_*)");
  });
  test("non-PDOK geo, ArcGIS, downloads, web pages", () => {
    expect(classify({ name: "x", res_format: [`${FT}WFS_SRVC`], res_url: ["https://geodata.utrecht.nl/geoserver/wfs?request=GetCapabilities"] }).type).toBe("wfs");
    expect(classify({ name: "x", res_format: [`${FT}JSON`], res_url: ["https://services-eu1.arcgis.com/a/arcgis/rest/services/X/FeatureServer/0/query?f=json"] })).toMatchObject({
      type: "arcgis",
      endpoint: "https://services-eu1.arcgis.com/a/arcgis/rest/services/X/FeatureServer/0/query",
    });
    expect(classify({ name: "x", res_format: [`${FT}CSV`], res_url: ["https://data.groningen.nl/x.csv"] })).toMatchObject({ type: "download", endpoint: "https://data.groningen.nl/x.csv" });
    expect(classify({ name: "x", res_format: [`${FT}HTML`], res_url: ["https://www.dnb.nl/x"] }).type).toBe("webpagina");
    expect(classify({ name: "x" }).type).toBe("onbekend");
    const geo = toHit({ name: "x", title: "x", organization: "nationaalgeoregister-nl", res_format: [`${FT}WFS_SRVC`], res_url: ["https://geo.rijkswaterstaat.nl/wfs"] });
    expect(bronVoor(geo)).toBeUndefined(); // NGR ≠ PDOK
  });
  test("a later CSV passes over an earlier file only when its address says csv", () => {
    const of = (csv: string) => classify({ name: "x", res_format: [`${FT}XML`, `${FT}CSV`], res_url: ["https://x.nl/a.xml", csv] }).endpoint;
    expect(of("https://x.nl/a.csv")).toBe("https://x.nl/a.csv");
    expect(of("https://x.nl/download?format=csv")).toBe("https://x.nl/download?format=csv");
    expect(of("https://x.nl/api/organisaties")).toBe("https://x.nl/a.xml");
    expect(of("https://csv.x.nl/organisaties")).toBe("https://x.nl/a.xml");
  });
  test("RDW datasets the rdw tools read name those tools; other RDW sets do not", () => {
    const pinned = classify({ name: "rdw-x", title: "x", identifier: "https://opendata.rdw.nl/api/views/m9d7-ebf2" });
    expect(pinned).toEqual({ type: "socrata", endpoint: "https://opendata.rdw.nl/resource/m9d7-ebf2.json", tabel: "m9d7-ebf2", skill: "rdw: rdw_vehicle, rdw_fleet_count" });
    // one source of truth: each pinned id names the tools of its own family
    expect(classify({ name: "k", identifier: "https://opendata.rdw.nl/api/views/vkij-7mwc" }).skill).toBe("rdw: rdw_apk");
    expect(classify({ name: "p", identifier: "https://opendata.rdw.nl/api/views/mz4f-59fw" }).skill).toBe("rdw: rdw_parking, rdw_parking_now");
    expect(classify({ name: "u", identifier: "https://OpenData.RDW.nl/api/views/M9D7-EBF2" })).toMatchObject({ tabel: "m9d7-ebf2", skill: "rdw: rdw_vehicle, rdw_fleet_count" });
    const other = classify({ name: "rdw-y", title: "y", identifier: "https://opendata.rdw.nl/api/views/aaaa-bbbb" });
    expect(other).toMatchObject({ type: "socrata", tabel: "aaaa-bbbb", skill: null });
  });
  test("Rechtspraak and Tweede Kamer datasets → sibling tools", () => {
    const d = {
      name: "uitspraken-rechtspraak-nl",
      title: "Uitspraken rechtspraak.nl",
      authority: "https://data.overheid.nl/organisatie/raadvoorderechtspraak",
      res_format: [`${FT}HTML`],
      res_url: ["http://uitspraken.rechtspraak.nl/rss"],
    };
    expect(classify(d)).toMatchObject({ type: "rechtspraak", skill: "rechtspraak: rechtspraak_* tools" });
    expect(bronVoor(toHit(d))).toBe("rechtspraak");
    const tk = toHit({ name: "tk", title: "tk", res_url: ["https://gegevensmagazijn.tweedekamer.nl/OData/v5/Persoon"], res_format: [`${FT}JSON`] });
    expect(tk.toegang).toMatchObject({ type: "odata", skill: "tweede-kamer: tk_* tools" });
    expect(bronVoor(tk)).toBe("tweede-kamer");
  });
  test("Kiesraad datasets live under organization data-overheid-nl: matched on bronhouder", () => {
    const h = toHit({
      name: "verkiezingsuitslag-tweede-kamer-2021",
      title: "Verkiezingsuitslag Tweede Kamer 2021",
      organization: { name: "data-overheid-nl" },
      authority: "http://standaarden.overheid.nl/owms/terms/Kiesraad",
      res_format: [`${FT}ZIP`],
      res_url: ["https://data.overheid.nl/x/EML_bestanden_TK2021_deel_1.zip"],
    });
    expect(bronVoor(h)).toBe("kiesraad");
  });
  test("toHit: uniform keys, flags non-public and unavailable datasets", () => {
    const h = toHit({
      name: "x",
      title: "x",
      access_rights: "http://publications.europa.eu/resource/authority/access-right/NON_PUBLIC",
      dataset_status: "http://data.overheid.nl/status/niet_beschikbaar",
    });
    expect(h.niet_open).toBe("niet publiek, status niet beschikbaar");
    const open = toHit({ name: "y", title: "y", dataset_status: "http://data.overheid.nl/status/beschikbaar" });
    expect(open.niet_open).toBeNull();
    expect(Object.keys(h)).toEqual(Object.keys(open));
  });
});

describe("routing English and Dutch questions", () => {
  const top = (q: string) => route(q)[0]?.bron.id;

  // one Dutch and one English question on the main topic of every source
  const PAIRS: ReadonlyArray<readonly [id: string, dutch: string, english: string]> = [
    ["cbs", "hoeveel inwoners heeft Utrecht", "what is the population of Utrecht"],
    ["politie", "hoeveel misdrijven waren er in Breda", "how much crime is there in Breda"],
    ["tweede-kamer", "welke moties nam de Tweede Kamer aan", "which motions did the Dutch parliament adopt"],
    ["officiele-publicaties", "welke vergunningen zijn gepubliceerd in het Gemeenteblad", "which permits were published in the municipal gazette"],
    ["wetten", "welke wet regelt de kinderopvang", "which law regulates childcare"],
    ["rce", "is dit huis een rijksmonument", "is this house a listed building"],
    ["roo", "welke herindelingen van gemeenten komen eraan", "which municipal mergers are coming"],
    ["cbg", "welke medicijnen bevatten ibuprofen", "which medicines contain ibuprofen"],
    ["dso", "wat staat er in het bestemmingsplan", "what does the zoning plan allow here"],
    ["bag-brk", "wat is het bouwjaar van dit adres", "what is the construction year of this address"],
    ["pdok", "waar vind ik de gemeentegrenzen als geojson", "where do I find the municipal boundaries"],
    ["rdw", "welk voertuig hoort bij dit kenteken", "which vehicle has this license plate"],
    ["knmi-klimatologie", "hoeveel regen viel er in De Bilt", "how much rain fell in De Bilt"],
    ["knmi", "wat is de verwachting op de neerslagradar", "show me the rain radar"],
    ["rws-water", "wat is de waterstand bij Lobith", "what is the water level at Lobith"],
    ["rws-bron", "hoeveel verkeersongevallen waren er op de A2", "how many traffic accidents happened on the A2"],
    ["luchtmeetnet", "hoe is de luchtkwaliteit in Rotterdam", "how is the air quality in Rotterdam"],
    ["rechtspraak", "welke uitspraken deed de Hoge Raad", "which rulings did the Supreme Court give"],
    ["duo", "welke scholen staan er in Apeldoorn", "which schools are there in Apeldoorn"],
    ["kiesraad", "wat was de verkiezingsuitslag in Hengelo", "what was the election result in Hengelo"],
    ["dnb", "wat is de rente op een hypotheek", "what is the interest rate on a mortgage"],
    ["kvk", "staat dit bedrijf in het handelsregister", "is this firm in the business register"],
    ["ori", "wat besprak de gemeenteraad over warmtenet", "what did the city council discuss about district heating"],
    ["eerste-kamer", "hoe stemde de Eerste Kamer", "how did the Senate vote"],
    ["open-overheid", "welke woo-besluiten gaan over Schiphol", "which freedom of information decisions are about Schiphol"],
    ["tenderned", "welke aanbestedingen staan open voor software", "which public tenders are open for software"],
    ["algoritmeregister", "welke algoritmes gebruikt de Belastingdienst", "which algorithms does the Tax Administration use"],
    ["rijksfinancien", "hoe hoog is de rijksbegroting van Defensie", "what is the government budget for Defence"],
    ["rivm", "hoeveel mensen roken in Enschede", "what is the smoking rate in Enschede"],
    ["ndw", "staat er file op de A12", "is there a traffic jam on the A12"],
    ["kaartlagen", "wat is de geluidbelasting op mijn adres", "what does the noise map show here"],
    ["bodem", "welke grondsoort zit onder dit adres", "what soil type is under this address"],
    ["gemeenten", "waar staan de afvalcontainers", "where are the waste containers"],
    ["dataoverheid", "welke datasets staan in de catalogus", "what is in the Dutch data catalogue"],
    ["api-register", "welke openapi specificaties zijn er voor developers", "which APIs are in the API register"],
  ];

  test("the table covers every registry source", () => {
    expect(PAIRS.map((p) => p[0]).sort()).toEqual(BRONNEN.map((b) => b.id).sort());
  });
  test.each(PAIRS)("%s: %s / %s", (id, dutch, english) => {
    expect([top(dutch), top(english)]).toEqual([id, id]);
  });

  test.each<[string, string]>([
    ["what is the air quality in Utrecht", "luchtmeetnet"],
    ["luchtkwaliteit in Utrecht", "luchtmeetnet"],
    ["building permits near me", "officiele-publicaties"],
    ["omgevingsvergunningen in de buurt", "officiele-publicaties"],
    ["road accidents statistics", "rws-bron"],
    ["verkeersongelukken cijfers", "rws-bron"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });

  test.each<[string, string]>([
    ["crime in Amsterdam", "politie"],
    ["road accidents statistics", "rws-bron"],
  ])("eight CBS hits in the catalog do not outrank the words: %s", (q, want) => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    const ranked = rank(route(q), Array(8).fill(cbsHit));
    expect(ranked[0]?.bron.id).toBe(want);
    expect(ranked.map((m) => m.bron.id)).toContain("cbs");
  });
  test("catalog hits alone give at most 2 points", () => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    expect(rank([], Array(8).fill(cbsHit))).toMatchObject([{ score: 2, op: ["8 catalogus-treffers"] }]);
  });

  // a word of `heleWoorden` counts as a whole word only: each of these merely starts with one, and would name a source by prefix
  test.each(["frosting op de taart", "weathering van gevels", "motionless", "courtage bij verkoop", "treesje en judgemental", "crashtest met poppen"])("%s names no source", (q) => {
    expect(route(q)).toEqual([]);
  });

  test.each<[string, string]>([
    ["where are parking permits required", "rdw"],
    ["what is the maximum building height here", "dso"],
    ["city council motion on parking", "ori"],
    ["water temperature in the Rhine", "rws-water"],
    ["address of the ministry of Defence", "roo"],
    ["election results of the House of Representatives", "kiesraad"],
    ["where is municipal waste collected, which garbage containers", "gemeenten"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  test.each(["municipal budget of Amsterdam", "government spending of the municipality"])("%s does not name rijksfinancien", (q) => {
    expect(route(q).map((m) => m.bron.id)).not.toContain("rijksfinancien");
  });
  test.each(["city council motion on parking", "traffic decision about paid parking", "municipal gazette parking permits"])("%s: parking in a publication does not name RDW", (q) => {
    expect(route(q).map((m) => m.bron.id)).not.toContain("rdw");
  });
  test("whole-word keywords are lowercase, not listed twice and reported in op", () => {
    for (const b of BRONNEN) {
      expect((b.heleWoorden ?? []).every((k) => k === k.toLowerCase())).toBe(true);
      expect((b.heleWoorden ?? []).filter((k) => b.trefwoorden.includes(k))).toEqual([]);
    }
    expect(route("air quality")[0]?.op).toContain("air quality");
  });

  // singular and plural of a permit word count once, so the source the question is about wins
  test.each<[string, string]>([
    ["rechtbank vernietigt omgevingsvergunning", "rechtspraak"],
    ["uitspraken over omgevingsvergunningen", "rechtspraak"],
    ["omgevingsvergunning en het omgevingsplan", "dso"],
    ["vergunningen voor een rijksmonument", "rce"],
    ["vergunningen voor laadpalen", "ndw"],
    ["kamervragen over vergunningen", "tweede-kamer"],
    ["omgevingsvergunningen in de buurt", "officiele-publicaties"],
    // a 2:2 tie with the publications, won by the order of the registry
    ["hoeveel woningen kregen een bouwvergunning in 2023", "cbs"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  test.each(["vergunningverlening", "vergunningaanvraag", "vergunningaanvragen"])("%s names the publications", (q) => {
    expect(top(q)).toBe("officiele-publicaties");
  });

  test.each<[string, string]>([
    ["car crash statistics", "rws-bron"],
    ["traffic deaths per province", "rws-bron"],
    ["road fatalities 2024", "rws-bron"],
    ["water board documents about dikes", "ori"],
    ["who won the parliamentary elections", "kiesraad"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  test("cars per household is a CBS figure once the catalog agrees", () => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    expect(rank(route("cars per household"), Array(8).fill(cbsHit))[0]?.bron.id).toBe("cbs");
  });
  test("a figure per huishouden is a CBS figure once the catalog agrees", () => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    expect(rank(route("afval per huishouden"), Array(8).fill(cbsHit))[0]?.bron.id).toBe("cbs");
  });
  test.each<[string, string]>([
    ["car crashes", "rws-bron"],
    ["traffic fatalities", "rws-bron"],
    ["road death", "rws-bron"],
    ["fatal accident", "rws-bron"],
    ["parliamentary election", "kiesraad"],
    ["household", "cbs"],
    ["inhabitant", "cbs"],
    ["resident", "cbs"],
    ["immigrant", "cbs"],
    ["birth", "cbs"],
    ["bankruptcy", "cbs"],
    ["house price", "cbs"],
    ["consumer price", "cbs"],
    ["missing person", "politie"],
    ["wanted person", "politie"],
    ["parliamentary question", "tweede-kamer"],
    ["official announcement", "officiele-publicaties"],
    ["official publication", "officiele-publicaties"],
    ["municipal boundary", "pdok"],
    ["provincial boundary", "pdok"],
    ["province boundary", "pdok"],
    ["satellite image", "knmi"],
    ["road casualty", "rws-bron"],
    ["pupil", "duo"],
    ["student", "duo"],
    ["exam result", "duo"],
    ["insurer", "dnb"],
    ["council document", "ori"],
    ["disclosed document", "open-overheid"],
    ["government contract", "tenderned"],
    ["ai system", "algoritmeregister"],
    ["subsidy recipient", "rijksfinancien"],
    ["smoker", "rivm"],
    ["infectious disease", "rivm"],
    ["bridge opening", "ndw"],
    ["tree", "gemeenten"],
    ["waste container", "gemeenten"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });

  test.each<[string, string]>([
    ["verkeer en files rond Utrecht", "ndw"],
    ["verkeer op de snelweg", "ndw"],
    ["wegwerkzaamheden en verkeer in Gelderland", "ndw"],
    ["snelheid van het verkeer op de A2", "ndw"],
    ["verkeersongelukken cijfers", "rws-bron"],
    ["vergunningsvrij", "officiele-publicaties"],
    ["vergunningplicht", "officiele-publicaties"],
    ["vergunningstelsel", "officiele-publicaties"],
    ["omgevingsvergunningaanvraag", "officiele-publicaties"],
    ["jurisprudentie over vergunningen", "rechtspraak"],
    ["omgevingswet en vergunningen", "dso"],
    ["erfgoed en vergunningen", "rce"],
    ["wetgeving over vergunningen", "wetten"],
    ["raadsvragen over vergunningen", "ori"],
    ["water board documents about dikes", "ori"],
    ["permits in Utrecht", "officiele-publicaties"],
    ["omgevingsvergunningplichtig", "officiele-publicaties"],
    ["omgevingsvergunningsvrij", "officiele-publicaties"],
    ["omgevingsvergunningsaanvragen", "officiele-publicaties"],
    ["bouwvergunningplichtig", "officiele-publicaties"],
    ["vonnis over omgevingsvergunningen", "rechtspraak"],
    ["vonnis over bouwvergunningen", "rechtspraak"],
    ["wetgeving over omgevingsvergunningen", "wetten"],
    ["raadsvragen over omgevingsvergunningen", "ori"],
    ["omgevingsvergunningen in de buurt", "officiele-publicaties"],
    ["vergunningen in de buurt", "officiele-publicaties"],
    ["inkomen van een student", "cbs"],
    ["wet over huishouden", "wetten"],
    ["uitspraken over omgevingsvergunningen in de buurt", "rechtspraak"],
    ["moties over omgevingsvergunningen in de buurt", "tweede-kamer"],
    ["omgevingsvergunningen in de buurt van een rijksmonument", "rce"],
    ["vergunning voor de bouw van een schuur", "dso"],
    ["parcels in Ede", "bag-brk"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  const named = (q: string) => route(q).map((m) => m.bron.id);
  test("a water board question about a water level still names Rijkswaterstaat", () => {
    expect(named("which water board manages the water level in Friesland")).toContain("rws-water");
  });
  test.each<[string, string]>([
    ["economic forecast 2026", "knmi"],
    ["how many residence permits were issued in 2023", "officiele-publicaties"],
    ["how many work permits were issued", "officiele-publicaties"],
    ["30%-ruling voor expats", "rechtspraak"],
    ["crop parcels", "bag-brk"],
  ])("%s does not name %s", (q, not) => {
    expect(named(q)).not.toContain(not);
  });
});

describe("one word of the question counts once per source", () => {
  const match = (q: string, id: string) => route(q).find((m) => m.bron.id === id);
  const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));

  test.each<[string, string]>([
    ["gemeenteblad", "officiele-publicaties"],
    ["bekendmaking", "officiele-publicaties"],
    ["verkeersbesluiten", "officiele-publicaties"],
    ["verkiezing", "kiesraad"],
    ["laadplek", "ndw"],
  ])("%s: 2 points for %s, from one keyword", (q, id) => {
    expect(match(q, id)).toMatchObject({ score: 2, op: [expect.any(String)] });
  });
  test("no single-word keyword scores more than 2 for its own source", () => {
    const over = BRONNEN.flatMap((b) =>
      [...b.trefwoorden, ...(b.heleWoorden ?? [])]
        .filter((k) => !k.includes(" ") && (match(k, b.id)?.score ?? 0) > 2)
        .map((k) => `${b.id}: ${k}`),
    );
    expect(over).toEqual([]);
  });

  test.each<[string, string, number, string[]]>([
    ["betaald parkeren", "rdw", 3, ["betaald parkeren"]],
    ["elektrische auto opladen", "ndw", 3, ["elektrische auto opladen"]], // "auto opladen" is nested in it
    ["court rulings", "rechtspraak", 4, ["court rulings"]], // its words give 2 + 2 apart: the phrase never lowers that
    ["city council meeting", "ori", 3, ["city council"]], // "council meeting" overlaps it
    ["betaald parkeren met kenteken", "rdw", 5, ["betaald parkeren", "kenteken"]],
    ["kenteken en apk", "rdw", 4, ["kenteken", "apk"]],
  ])("%s: %s scores %d", (q, id, score, op) => {
    expect(match(q, id)).toMatchObject({ score, op });
  });
  test.each<[string, string, number]>([
    ["algoritme of algoritmes", "algoritmeregister", 2],
    ["vergunningverlening en vergunningaanvraag", "officiele-publicaties", 1], // two words, one keyword
    ["election results of the elections", "kiesraad", 3],
    ["woo-besluiten", "open-overheid", 2], // a hyphenated word is one word
  ])("%s: %s has one hit of %d", (q, id, score) => {
    expect(match(q, id)).toMatchObject({ score, op: [expect.any(String)] });
  });

  test.each<[rule: string, q: string, want: string]>([
    ["points from words that are not general", "omgevingsvergunning voor laadpalen", "ndw"],
    ["the higher best single match", "kenteken en apk volgens court rulings", "rechtspraak"],
    ["what the question names first", "moties over werkloosheid", "tweede-kamer"],
    ["what the question names first", "werkloosheid en moties", "cbs"],
  ])("equal scores, %s: %s → %s", (_rule, q, want) => {
    const [first, second] = route(q);
    expect(second?.score).toBe(first!.score);
    expect(first?.bron.id).toBe(want);
  });

  test.each<[string, string]>([
    ["laadplek elektrische auto", "ndw"],
    ["vergunning voor de bouw van een schuur", "dso"],
    ["cars per inhabitant", "cbs"],
    ["parkeerzones bij het park", "rdw"],
  ])("%s → %s", (q, want) => {
    expect(route(q)[0]?.bron.id).toBe(want);
  });

  test.each<[string, string]>([
    ["welke gemeenten krijgen een herindeling", "roo"],
    ["moties over woningbouw", "tweede-kamer"],
  ])("eight CBS hits do not take %s from %s", (q, want) => {
    const ranked = rank(route(q), Array(8).fill(cbsHit));
    expect(ranked[0]?.bron.id).toBe(want);
    expect(ranked.find((m) => m.bron.id === "cbs")?.score).toBeLessThanOrEqual(2);
  });
  test("catalog hits add fully to a source with a word of its own", () => {
    expect(rank(route("cars per household"), Array(8).fill(cbsHit))[0]).toMatchObject({ bron: { id: "cbs" }, score: 4 });
  });

  test.each([
    ["vergunningverlening", 0], // one stem match: the PDOK tip goes first
    ["gemeenteblad", 1], // one exact word: the source goes first
  ])("advice for %s has the PDOK tip at %d", (q, at) => {
    const hit = { titel: "Natura 2000", endpoint: "https://api.pdok.nl/rvo/natura2000/ogc/v1", volledig: false } as PdokHit;
    const tips = advise(route(q), [], [], [], CONFIG, { hit, bronhouder: false });
    expect(tips.findIndex((t) => t.startsWith("Landelijke PDOK-API"))).toBe(at);
  });

  test("the answer carries score and op, not what only breaks ties", () => {
    const m = route("kenteken")[0]!;
    const view = bronView(m.bron, CONFIG, m);
    expect(view).toMatchObject({ score: 2, op: ["kenteken"] });
    for (const key of ["eigen", "sterkste", "positie"]) expect(view).not.toHaveProperty(key);
  });
});

describe("one word in more forms, and words that only say where or who", () => {
  const match = (q: string, id: string) => route(q).find((m) => m.bron.id === id);
  const top = (q: string) => route(q)[0]?.bron.id;

  test.each<[string, string]>([
    ["school", "scholen"],
    ["boom", "bomen"],
    ["car", "cars"],
    ["wet", "wetten"],
    ["law", "laws"],
    ["mp", "mps"],
    ["plan", "plannen"],
    ["inbraak", "inbraken"],
    ["misdrijf", "misdrijven"],
    ["huis", "huizen"],
    ["burglary", "burglaries"],
    ["kamerlid", "kamerleden"],
    ["vermist", "vermiste"],
    ["gemeente", "gemeenten"],
  ])("sameWord(%s, %s), in both orders", (a, b) => {
    expect([sameWord(a, b), sameWord(b, a)]).toEqual([true, true]);
  });
  test.each<[string, string]>([
    ["rechter", "rechtbank"],
    ["kamer", "kamerlid"],
    ["vergunning", "vergunningverlening"],
    ["wet", "water"],
  ])("not sameWord(%s, %s)", (a, b) => {
    expect([sameWord(a, b), sameWord(b, a)]).toEqual([false, false]);
  });

  test.each<[string, string]>([
    ["Welke rechter van de rechtbank Utrecht behandelt diefstal en geweld?", "rechtspraak"],
    ["Welk Kamerlid in de Tweede Kamer gaat over scholen en onderwijs?", "tweede-kamer"],
    ["building permits near my address", "officiele-publicaties"],
    ["monumenten in de buurt van mijn adres", "rce"],
    ["Hoe hoog staat het water bij Lobith?", "rws-water"],
    ["Hoe warm is het water in Zeeland?", "rws-water"],
    ["students per inhabitant", "duo"],
    ["burglaries per inhabitant in Utrecht", "politie"],
    ["cars per inhabitant", "cbs"],
    ["motie over vergunning voor de bouw van windmolens", "tweede-kamer"],
    ["Is there an open data portal with crime and burglary figures?", "politie"],
    ["moties over school en scholen", "tweede-kamer"],
    // 4 each: duo has more points from words that are not general
    ["inkomen van leerlingen en scholen in gemeenten", "duo"],
    // decision words say what is asked for: they add up in full
    ["Welk besluit is er genomen over de omgevingsvergunning voor de basisschool?", "officiele-publicaties"],
    ["besluit op de aanvraag omgevingsvergunning voor het kappen van een boom", "officiele-publicaties"],
    ["temperatuur van het water", "rws-water"],
    ["temperature of the water in Zeeland", "rws-water"],
    ["cars per 1000 inhabitants in Utrecht", "cbs"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });

  test.each<[string, string, number]>([
    ["open data portal", "dataoverheid", 3], // "open data" lies inside it
    ["school en scholen", "duo", 2],
    ["wet en wetten", "wetten", 2],
    ["car and cars", "rdw", 2],
    ["court rulings of the courts", "rechtspraak", 4], // a word beside a phrase that has another form of it
    ["parliamentary elections and election results", "kiesraad", 3], // two phrases that share one word in two forms
    ["vergunningaanvraag en vergunning", "officiele-publicaties", 2], // the higher of the two hits stays
    ["schools in Utrecht", "duo", 2], // the whole word before the stem "school"
  ])("%s: %s has one hit of %d", (q, id, score) => {
    expect(match(q, id)).toMatchObject({ score, op: [expect.any(String)] });
  });
  test("general words give 2 points together, and op still names them", () => {
    expect(match("building permits near my address", "bag-brk")).toMatchObject({ score: 2, op: ["building", "address"] });
  });
  test("catalog hits never lower a score, and a word is general as asked, not by the keyword it hits", () => {
    const q = "gemeentelijk wijken buurten"; // a stem of its own (1) plus two words that say where (2)
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    expect(match(q, "cbs")?.score).toBe(3);
    expect(rank(route(q), [cbsHit]).find((m) => m.bron.id === "cbs")?.score).toBe(3);
  });
  test("the water of a water board is no measurement", () => {
    const ids = route("which water board manages the water in Friesland").map((m) => m.bron.id);
    expect(ids).not.toContain("rws-water");
  });

  const PARK = "Which park-and-ride sites in Amsterdam still have free spaces right now?";
  test(`${PARK} → rdw, also with eight CBS hits`, () => {
    const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
    expect(top(PARK)).toBe("rdw");
    expect(rank(route(PARK), Array(8).fill(cbsHit))[0]?.bron.id).toBe("rdw");
  });
});

describe("one place on a map: the ready call", () => {
  const HEAT = 'dataset: "30398-stedelijk-hitte-eiland-effect--uhi--in-nederland", point:';
  const COOL = 'dataset: "30399-verkoelend-effect-van-groen-en-blauw", point:';
  const NOISE = 'dataset: "7133-geluid-in-nederland--lden-", layer: "rivm_Geluid_lden_allebronnen_actueel", point:';
  const ROAD = 'dataset: "5589-geluid-in-nederland-van-wegverkeer--lden-", layer: "rivm_20250101_Geluid_lden_wegverkeer_2022", point:';
  const tips = (q: string) => advise(route(q), [], [], terms(q), CONFIG);

  test.each<[string, string]>([
    ["heat island at my address", HEAT],
    ["hitte-eiland op mijn adres", HEAT],
    ["hitte-eilandeffect op dit punt", HEAT],
    ["cooling effect of green near my house", COOL],
    ["verkoelend effect van groen op mijn adres", COOL],
    ["geluidbelasting op mijn adres", NOISE],
    ["how many decibel is it at this address", NOISE],
    ["how loud is road traffic noise at my house", ROAD],
    ["geluidbelasting van wegverkeer op mijn adres", ROAD],
  ])("%s", (q, call) => {
    expect(tips(q)[0]).toContain(`overheid_query {${call} "<adres of lat,lon>"}`);
  });
  test.each([
    "hittegolf juli 2019",
    "geluidsoverlast van buren per gemeente",
    "building height allowed at my address",
    "files op de A2",
    "grondwaterstand",
    "geluidsregels in het omgevingsplan",
    "welke geluidbelasting mag volgens de omgevingswet",
    "noise nuisance reports per neighbourhood",
  ])("%s gets none", (q) => {
    expect(tips(q)[0] ?? "").not.toContain("point:");
  });
  test("directly after a sibling the catalog puts first", () => {
    const ws = terms("geluidbelasting op mijn adres");
    const ms = route("geluidbelasting op mijn adres");
    const rivm = { bron: BRON_BY_ID.get("rivm")!, score: 9, op: [] };
    const out = advise([rivm, ...ms.filter((m) => m.bron.id !== "rivm")], [], [], ws, CONFIG);
    expect(out[0]).toContain("skill rivm");
    expect(out[1]).toContain(NOISE);
  });
  test("no second, bare map call for the dataset of the ready one", () => {
    const hit = hitView(toHit({ name: "7133-geluid-in-nederland--lden-", title: "t" }));
    const q = "geluidbelasting op mijn adres";
    const out = advise(route(q), [hit], [], terms(q), CONFIG, undefined, new Set([hit.naam]));
    expect(out.filter((t) => t.includes(`"${hit.naam}", point`))).toEqual([]);
    expect(out.filter((t) => t.startsWith("Kaartlaag (WMS)"))).toHaveLength(1);
  });
  test.each([
    "wat is de geluidbelasting in decibel door wegverkeerslawaai op mijn adres",
    "Hoeveel decibel verkeerslawaai is er op de geluidkaart bij Neude 11?",
    "noise map: how many decibel of traffic noise at my house",
  ])("the narrower topic wins over more words of the wider one: %s", (q) => {
    expect(tips(q)[0]).toContain(ROAD);
  });
  test("the tip for noise of all sources says it is the total", () => {
    expect(tips("geluidbelasting op mijn adres")[0]).toContain("totaal van alle bronnen");
  });
  test.each(["overstromingsdiepte op mijn adres", "waterdiepte bij een overstroming bij Neude 11", "flood depth at my address"])("%s goes to the map search", (q) => {
    expect(route(q)[0]?.bron.id).toBe("kaartlagen");
    expect(tips(q)[0]).toContain('overheid_search_datasets {query: "');
    expect(tips(q)[0]).toContain('formats: ["WMS"]');
  });
});

describe("a map word in a question about another subject", () => {
  const tips = (q: string) => advise(route(q), [], [], terms(q), CONFIG);
  const cbsHit = hitView(toHit({ name: "t", title: "t", identifier: "https://opendata.cbs.nl/ODataApi/OData/83723NED" }));
  const ids = (ms: readonly { bron: { id: string } }[]) => ms.map((m) => m.bron.id);

  test.each<[string, string]>([
    ["hoeveel mensen ervaren hinder van geluid van wegverkeer", "rivm"],
    ["ernstige geluidhinder door verkeerslawaai per wijk", "rivm"],
    ["raadsvoorstel geluidbelasting wegverkeer Utrecht", "ori"],
    ["uitspraken over geluidbelasting wegverkeer", "rechtspraak"],
    ["parliament questions about road noise", "tweede-kamer"],
    ["wet geluidbelasting wegverkeer", "wetten"],
    ["Woo documents on traffic noise", "open-overheid"],
    ["tenders for noise maps", "tenderned"],
    ["algoritme voor geluidbelasting wegverkeer", "algoritmeregister"],
    ["How much traffic noise does the environmental plan allow at Dam 1?", "dso"],
    ["temperature in the urban heat island last summer", "knmi-klimatologie"],
    ["files A2 en geluid van wegverkeer", "ndw"],
  ])("%s → %s, the map call second", (q, want) => {
    const ms = route(q);
    expect(ids(ms).slice(0, 2)).toEqual([want, "kaartlagen"]);
    expect(tips(q)[1]).toContain('overheid_query {dataset: "');
    expect(tips(q)[1]).toContain("point:");
    const ranked = rank(ms, Array(8).fill(cbsHit));
    expect(ids(ranked)).toContain("kaartlagen");
    expect(ids(ranked).indexOf("kaartlagen")).toBeGreaterThan(ids(ranked).indexOf(want));
  });

  test("the map stays among the four when the catalog lifts others above it", () => {
    const q = "uitspraken over geluidbelasting wegverkeer";
    const bron = (id: string, score: number) => ({ bron: BRON_BY_ID.get(id)!, score, op: [], eigen: 0, buiten: 0, sterkste: 0, positie: 0 });
    const ranked = rank([...route(q), bron("cbs", 9), bron("politie", 8), bron("duo", 7)], []);
    expect(ids(ranked)).toEqual(["cbs", "politie", "duo", "kaartlagen"]);
  });

  test.each<[string, string]>([
    ["hitte-eiland op Dam 1", "30398"],
    ["urban heat at Coolsingel 40", "30398"],
    ["Hoeveel verkoeling geven groen en water rond Domplein 1 in Utrecht", "30399"],
    ["cooling effect of green and water at Dam 1", "30399"],
    ["geluidbelasting op Dam 1", "7133"],
    ["noise level at Dam 1 Amsterdam", "7133"],
    ["noise levels at Coolsingel 40", "7133"],
    ["geluidniveau op Dam 1", "7133"],
    ["hoeveel geluid is er op Dam 1", "7133"],
    ["Wat is de geluidbelasting van het wegverkeer op Coolsingel 40?", "5589"],
    ["geluidsbelasting door wegverkeer op Dam 1", "5589"],
    ["geluidsbelasting wegverkeer op Dam 1", "5589"],
    ["road noise at Dam 1", "5589"],
  ])("one place, the map first: %s", (q, dataset) => {
    expect(ids(route(q))[0]).toBe("kaartlagen");
    expect(ids(rank(route(q), Array(8).fill(cbsHit)))[0]).toBe("kaartlagen");
    expect(tips(q)[0]).toContain(dataset);
  });

  test("the flood search uses the words the catalog has", () => {
    expect(tips("flood depth at Dam 1")[0]).toContain('overheid_search_datasets {query: "overstromingsdiepte", ');
    expect(tips("waterdiepte bij een overstroming bij Neude 11")[0]).toContain('{query: "overstromingsdiepte", ');
  });
  test.each(["kaartlaag bomenkap", "kaartlagen over bomenkap"])("%s: the search uses the other words, not 'kaartlaag'", (q) => {
    expect(route(q)[0]?.bron.id).toBe("kaartlagen");
    expect(tips(q)[0]).toContain('overheid_search_datasets {query: "bomenkap", ');
  });
});

describe("words that are about a map only in some questions", () => {
  const top = (q: string) => route(q)[0]?.bron.id;
  const tips = (q: string) => advise(route(q), [], [], terms(q), CONFIG);

  test.each<[string, string]>([
    ["hinder door wegwerkzaamheden op de A12", "ndw"],
    ["hinder door file op de A2", "ndw"],
    ["onrechtmatige hinder artikel 5:37 BW", "wetten"],
    ["hinder van drugs en overlast", "politie"],
    ["hinder van bouwwerkzaamheden vergunning", "officiele-publicaties"],
    ["geluidshinder windturbines Kamervragen", "tweede-kamer"],
    ["nuisance from road noise", "rivm"],
    ["nuisance from traffic noise in Utrecht", "rivm"],
    ["how many people are annoyed by road noise", "rivm"],
    ["geluidbelasting vergunning evenement", "officiele-publicaties"],
    ["besluit geluidbelasting wegverkeer", "officiele-publicaties"],
    ["Besluit hogere waarden geluidsbelasting Utrecht", "officiele-publicaties"],
    ["geluidkaart bouwvergunning", "officiele-publicaties"],
    ["noise level limits for a festival permit", "officiele-publicaties"],
    ["waar kan ik verkoeling zoeken in het water", "rws-water"],
    ["verkoeling arbeidsmarkt cijfers", "cbs"],
    ["wanneer komt er verkoeling na de hitte", "knmi-klimatologie"],
    ["hoeveel geluid mag een warmtepomp maken", "rivm"],
  ])("%s → %s", (q, want) => {
    expect(top(q)).toBe(want);
  });
  test.each(["elevation of the bridge over the Maas", "wave elevation", "verkoeling in de kantine", "hoeveel geluid mag een warmtepomp maken"])("%s gets no map call", (q) => {
    expect(tips(q).join("\n")).not.toContain("point:");
  });
  test.each<[string, string]>([
    ["Hoeveel verkoeling geven de bomen en het water rond Domplein 1 in Utrecht volgens de landelijke kaart?", "30399"],
    ["verkoeling door bomen op Dam 1", "30399"],
    ["how much verkoeling from trees at Dam 1", "30399"],
  ])("one place, the map first: %s", (q, dataset) => {
    expect(top(q)).toBe("kaartlagen");
    expect(tips(q)[0]).toContain(dataset);
  });

  test.each<[string, string]>([
    ["Welke kaartlaag toont de bomenkap op Stadsplateau 1 in Utrecht?", "toont bomenkap"],
    ["kaartlaag bomenkap bij 52.09, 5.12 en 3511 CE 's-Hertogenbosch", "bomenkap"],
    ["Bomenkap kaartlaag", "bomenkap"],
  ])("%s searches without the address", (q, words) => {
    const tip = tips(q).find((t) => t.startsWith("Kaartlaag (WMS), zoek"));
    expect(tip).toContain(`overheid_search_datasets {query: "${words}", `);
  });
});

describe("the skill's table of known maps", () => {
  test("lists the same dataset and layer pairs as the route's topics", async () => {
    const skill = await Bun.file(new URL("../../../skills/overheid-data/SKILL.md", import.meta.url)).text();
    const table = skill.slice(skill.indexOf("| Topic | `dataset` | `layer` |"));
    const rows = table.slice(0, table.indexOf("\n\n")).split("\n").slice(2);
    const listed = rows.map((r) => r.split("|").slice(2, 4).map((c) => c.trim().replaceAll("`", "")).join(" "));
    const topics = (BRON_BY_ID.get("kaartlagen")?.onderwerpen ?? []).map((o) => `${o.dataset} ${o.layer ?? ""}`);
    expect(listed.sort()).toEqual(topics.sort());
  });
});
