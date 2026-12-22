/**
 * The ingredients "without" can be asked for, each with the names of the register that hold it (`has`) and those that
 * may (`unclear`, with the reason). Names are written as the file writes them, and every one is in assessed.ts, where
 * the names of unknown content and of biological origin are marked. A name in none of these lists is "not listed".
 *
 * The excipients follow the annex to the European Commission guideline "Excipients in the labelling and package leaflet
 * of medicinal products for human use" (EMA/CHMP/302620/2017 Rev. 2, revised 2022): arachis oil, aspartame, azo
 * colours, benzalkonium, benzoic acid, benzyl alcohol, castor oil, ethanol, fructose (with sorbitol, sucrose, invert
 * sugar, isomalt, maltitol and lactitol), galactose, glucose, lactose, parahydroxybenzoates, phenylalanine, propylene
 * glycol and its esters, sesame oil, sorbic acid, sorbitol, soya oil, sucrose, sulphites, wheat starch, wool fat.
 * https://www.ema.europa.eu/en/documents/scientific-guideline/annex-european-commission-guideline-excipients-labelling-package-leaflet-medicinal-products-human-use-sante-2017-11668-revision-2_en.pdf
 * Milk, egg, fish, tree nuts, gelatin and titanium dioxide are not in that annex; people ask for them. When in doubt a
 * name is unclear: a wrong "not listed" can harm somebody with an allergy.
 */

/** Reason, then the names it holds for. */
type Unclear = readonly (readonly [string, readonly string[]])[];

export interface Ingredient {
  /** The Dutch name, then every other word it is asked by: lower case, E numbers as one word. */
  namen: readonly string[];
  /** A food allergen: any substance of biological origin may hold it. */
  food?: true;
  has: readonly string[];
  unclear?: Unclear;
  /** For families too long to write out: the reason and the pattern. */
  pattern?: readonly [string, RegExp];
}

const STARCH = [
  "ALUMINIUM ZETMEEL OCTENYLSUCCINAAT (E 1452)",
  "NATRIUMZETMEELGLYCOLAAT",
  "NATRIUMZETMEELGLYCOLAAT (TYPE A)",
  "NATRIUMZETMEELOCTENYLSUCCINAAT (E 1450)",
  "STARCH,  HYDROLYSED",
  "SUIKERZETMEELBOLLETJES",
  "ZETMEEL",
  "ZETMEEL, GEDEELTELIJK GEHYDROLYSEERD",
  "ZETMEEL, GEMODIFICEERD (MODIFICATIE ONBEKEND) (E 1440)",
  "ZETMEEL, GEPREGELATINEERD",
  "ZETMEEL, OPLOSBAAR",
];
/** Made from a starch whose plant is not named. */
const FROM_STARCH = [
  "AMYLOPECTIN (RI)",
  "CARAMEL (E 150a)",
  "DEXTRATEN",
  "DEXTRINE",
  "GLUCOSE, VLOEIBAAR",
  "GLUCOSESIROOP, GEDROOGD",
  "GLUCOSESTROOP, GEDEHYDRATEERD",
  "ICODEXTRINE",
  "MALTITOL (E 965)",
  "MALTITOL, VLOEIBAAR (E 965)",
  "MALTODEXTRINE",
  "MALTOSE (HYDRATATIEVORM ONBEKEND)",
  "MALTOSE 0-WATER",
  "MALTOSE 1-WATER",
];
const PLANT_OIL = ["PLANTAARDIGE OLIE", "PLANTAARDIGE OLIE, GEDEELTELIJK GEHYDREERD", "PLANTAARDIGE OLIE, GEHYDREERD", "PLANTAARDIGE VETTEN", "VEGETABLE OIL ADSORBATE (RI)", "STEROTEX K (RI)"];
const LECITHIN = "LECITHINE (E 322)";
const JUICE = ["FRAMBOZENSAP, GECONCENTREERD", "VLIERBESSENSAPCONCENTRAAT", "ZWARTEBESSENSIROOP"];
const CARAMEL = ["AMMONIA CARAMEL (E 150c)", "CARAMEL (E 150a)"];
const MILK_PROTEIN = ["CASEÏNE HYDROLYSAAT", "FORMALDEHYD-CASEIN (RI)", "MELK EIWITTEN CONCENTRAAT"];
const LACTOSE = ["LACTOSE (HYDRATE FORM UNKNOWN) (RI)", "LACTOSE 0-WATER", "LACTOSE 1-WATER", "lactose"];
/** Homeopathic triturations are ground in lactose. */
const TRITURATION = [
  "ARSENUM IODATUM Trit. D6",
  "AURUM CHLORATUM NATRONATUM Trit. D6",
  "CALCIUM CARBONICUM Trit. D6",
  "CALCIUM FLUORATUM Trit. D12",
  "CALCIUM PHOSPHORICUM Trit. D6",
  "CALCIUM SULFURATUM Trit. D6",
  "CALCIUM SULFURICUM Trit. D6",
  "CUPRUM ARSENICOSUM Trit. D6",
  "FERRUM PHOSPHORICUM Trit. D12",
  "KALIUM ALUMINIUM SULFURICUM Trit. D6",
  "KALIUM ARSENICOSUM Trit. D6",
  "KALIUM BICHROMICUM Trit. D6",
  "KALIUM BROMATUM Trit. D6",
  "KALIUM CHLORATUM Trit. D6",
  "KALIUM IODATUM Trit. D6",
  "KALIUM PHOSPHORICUM Trit. D6",
  "KALIUM SULFURICUM Trit. D6",
  "LITHIUM CHLORATUM Trit. D6",
  "MAGNESIUM PHOSPHORICUM Trit. D6",
  "MANGANUM SULFURICUM Trit. D6",
  "NATRIUM BICARBONICUM Trit. D6",
  "NATRIUM CHLORATUM Trit. D6",
  "NATRIUM PHOSPHORICUM Trit. D6",
  "NATRIUM SULFURICUM Trit. D6",
  "SELENIUM Trit. D6",
  "SILICEA Trit. D12",
  "ZINCUM CHLORATUM Trit. D6",
];
const GLUCOSES = [
  "GLUCOSE (HYDRATATIEVORM ONBEKEND)",
  "GLUCOSE 0-WATER",
  "GLUCOSE 1-WATER",
  "GLUCOSE, VLOEIBAAR",
  "GLUCOSESIROOP, GEDROOGD",
  "GLUCOSESTROOP, GEDEHYDRATEERD",
];
const MALTOSES = ["MALTOSE (HYDRATATIEVORM ONBEKEND)", "MALTOSE 0-WATER", "MALTOSE 1-WATER"];
const SUCROSES = ["INVERTSUIKER", "POEDERSUIKER", "SACCHAROSE", "SUIKERZETMEELBOLLETJES"];
const SUGAR_ESTERS = ["SACCHAROSELAURAAT (E 473)", "SACCHAROSEMONOPALMITAAT (E 473)", "SUCROSESTEARAAT (E 473)", "SUCROSOFAAT"];
const SUCROSE_COMPLEXES = [
  "FACTOR VIII, rDNA HUMAAN COAGULATIEFACTOR VIII, SUCROSE GEFORMULEERD (rFVIII-FS)(Bayer)",
  "FERRIHYDROXIDE SUCROSE COMPLEX",
  "SUCROFERRI-OXYHYDROXIDEHYDRAAT",
];
const SORBITOLS = [
  "ANIDRISORB 85/70 (RI)",
  "SOLIDS FROM SORBITOL 70 PER CENT (NON - CRYSTALLISING) (RI)",
  "SORBITOL (E 420)",
  "SORBITOL VLOEIBAAR, GEDEELTELIJK GEDEHYDRATEERD",
  "SORBITOL, VLOEIBAAR (KRISTALLISEERBAAR of NIET-KRISTALLISEERBAAR (E 420)",
  "SORBITOL, VLOEIBAAR, KRISTALLISEERBAAR (E 420)",
  "SORBITOL, VLOEIBAAR, NIET-KRISTALLISEERBAAR (E 420)",
];
const DERIVED = "made from a sugar, not the sugar itself";
const GELATINS = [
  "GELATIN, HYDROLYZED (RI)",
  "GELATINE (E 441)",
  "GELATINE, AFKOMSTIG VAN VIS",
  "GELATINE, GEHYDROLYSEERD",
  "GELATINE, GEHYDROLYSEERD, AFKOMSTIG VAN VARKEN",
  "GELATINE, GEMODIFICEERD, GESUCCINYLEERD (MOLECUULGEWICHT ONBEKEND)",
  "GELATINE, GESUCCINYLEERD (32500 Da)",
];
const COLLAGEN = ["COLLAGEEN, EQUINE", "LAURILDIMONIUM HYDROXYPROPYL GEHYDROLYSEERD COLLAGEEN", "POLYGELINE"];
const PARABENS = [
  "BUTYLPARAHYDROXYBENZOAAT",
  "ETHYLPARAHYDROXYBENZOAAT (E 214)",
  "METHYLPARAHYDROXYBENZOAAT (E 218)",
  "NATRIUMETHYLPARAHYDROXYBENZOAAT (E 215)",
  "NATRIUMMETHYLPARAHYDROXYBENZOAAT (E 219)",
  "NATRIUMPROPYLPARAHYDROXYBENZOAAT",
  "PARABENENMENGSEL",
  "PROPYLPARAHYDROXYBENZOAAT",
];
const AZO = [
  "ALLURAROOD AC (E 129)",
  "ALLURAROOD AC ALUMINIUM LAK (E 129)",
  "AZORUBINE (E 122)",
  "AZORUBINE ALUMINIUM LAK (E 122)",
  "BRILJANTZWART BN (E 151)",
  "COCHENILLE ROOD (E 124)",
  "PIGMENT GEEL 95",
  "PIGMENT ROOD 144",
  "PIGMENT ROOD 166",
  "PONCEAU 4R (E 124)",
  "PONCEAU 4R ALUMINIUMLAK (E 124)",
  "TARTRAZINE (E 102)",
  "TARTRAZINE ALUMINIUMLAK (E 102)",
  "ZONNEGEEL FCF (E 110)",
  "ZONNEGEEL FCF ALUMINIUMLAK (E 110)",
];
const SOLVENT = "an extract made with ethanol: how much is left is not given";

export const INGREDIENTS: readonly Ingredient[] = [
  {
    namen: ["gluten", "coeliakie", "tarwe", "wheat"],
    food: true,
    has: ["TARWEZETMEEL"],
    unclear: [
      ["starch of an unnamed plant may come from wheat", STARCH],
      ["made from starch of an unnamed plant, which may be wheat or barley", FROM_STARCH],
    ],
  },
  {
    namen: ["lactose", "melksuiker", "lactose monohydraat", "lactose monohydrate", "milk sugar"],
    has: LACTOSE,
    unclear: [
      ["made from milk, which holds lactose", [...MILK_PROTEIN, "LACTOBIONZUUR", "LAC VACCINIUM DEFLORATUM", "LACTULOSE", "LACTULOSE, VLOEIBAAR"]],
      ["a homeopathic trituration is ground in lactose", TRITURATION],
      ["caramel may be made from milk sugar", CARAMEL],
      ["made from lactose", ["ERYTROMYCINELACTOBIONAAT", "LACTITOL 1-WATER (E 966)"]],
    ],
  },
  {
    namen: ["melk", "koemelk", "melkeiwit", "koemelkeiwit", "milk", "cow milk"],
    food: true,
    has: [...LACTOSE, ...MILK_PROTEIN, "LAC VACCINIUM DEFLORATUM"],
    unclear: [
      ["a homeopathic trituration is ground in lactose", TRITURATION],
      ["made from milk or possibly so", [...CARAMEL, "LACTOBIONZUUR", "LACTULOSE", "LACTULOSE, VLOEIBAAR"]],
    ],
  },
  {
    namen: ["soja", "soya", "soy", "soybean", "soybeans", "sojaolie", "soybean oil", "soya oil", "soy lecithin", "sojalecithine"],
    food: true,
    has: [
      "FOSFATIDYLCHOLINE, SOJA, GEHYDREERD",
      "FOSFATIDYLCHOLINE, SOYA",
      "GEFRACTIONEERDE SOJAOLIE",
      "LECITHINE, SOYA (E 322)",
      "LECITHINE, SOYA, GEHYDREERD",
      "PHOSAL 53 MCT",
      "POLYSACCHARIDEN VAN SOJA",
      "SOJABOONOLIE (E 479b)",
      "SOJABOONOLIE, GEDEELTELIJK GEHYDREERD  (E 479b)",
      "SOJABOONOLIE, GEHYDREERD  (E 479b)",
      "SOJAOLIE, GEZUIVERD",
      "SOJAPOLYSACCHARIDEN",
      "SOJAVETZUREN",
      "SOYA BEAN OIL, FRACTIONATED (RI)",
    ],
    unclear: [
      ["lecithin of unnamed origin may come from soya or egg", [LECITHIN]],
      ["a vegetable oil of an unnamed plant", PLANT_OIL],
      ["vitamin E is often made from soya oil", ["TOCOFEROL (E 306)", "TOCOFEROL, ALFA (OPTISCHE ROTATIE ONBEKEND)", "TOCOFEROL, D-ALFA (E 307)", "TOCOFEROL, D-ALFA ACETAAT", "TOCOFEROL, D-ALFA WATERSTOFSUCCINAAT", "TOCOFERSOLAN"]],
    ],
  },
  {
    namen: ["ei", "eieren", "kippenei", "egg", "eggs"],
    food: true,
    has: [
      "EI FOSFATIDEN, GEZUIVERD",
      "FOSFATIDYLCHOLINE, EI",
      "KIPPENEI-EXTRACT \"BENCARD\"",
      "LECITHINE, EI (E 322)",
      "LEVEND VERZWAKT GELE KOORTSVIRUSVACCIN, STAM 17D-204 GEPRODUCEERD IN GESPECIFICEERDE PATHOGEENVRIJE KIPPENEMBRYO'S",
    ],
    unclear: [["lecithin of unnamed origin may come from soya or egg", [LECITHIN]]],
  },
  {
    namen: ["pinda", "pindas", "arachide", "aardnoot", "pindaolie", "arachideolie", "peanut", "peanuts", "peanut oil", "arachis"],
    food: true,
    has: ["ARACHIDEOLIE", "ARACHIS HYPOGAEA SEMEN LICHT GEROOSTERD GEDEELTELIJK ONTVET, GEPOEDERD"],
    unclear: [["a vegetable oil of an unnamed plant", PLANT_OIL], ["arachidic acid may be made from peanut oil", ["CALCIUM ARACHINATE (RI)"]]],
  },
  {
    namen: ["sesam", "sesamzaad", "sesamolie", "sesame", "sesame oil"],
    food: true,
    has: ["SESAMOLIE, GEZUIVERD"],
    unclear: [["a vegetable oil of an unnamed plant", PLANT_OIL]],
  },
  {
    namen: ["noten", "noot", "boomnoten", "nuts", "nut", "tree nuts"],
    food: true,
    has: ["AMANDELOLIE", "ANACARDIUM OCCIDENTALE"],
    unclear: [
      ["a vegetable oil of an unnamed plant", PLANT_OIL],
      ["from coconut or a nut-bearing plant", ["KOKOSNOOTOLIE, GERAFFINEERD", "TRIGLYCERID OF COCONUT (IN)", "MASTIEK", "ANACARDIUM ORIENTALE"]],
    ],
  },
  {
    namen: ["vis", "fish", "visgelatine", "visolie", "fish oil"],
    food: true,
    has: [
      "GELATINE, AFKOMSTIG VAN VIS",
      "IECORIS NEGAPRIONIS OLEUM",
      "OMEGA-3-ZUREN ETHYLESTERS 90",
      "TRIGLYCERIDEN MET OMEGA-3-VETZUREN",
      "VISOLIE, HOOG GERAFFINEERD",
      "VISOLIE, RIJK AAN OMEGA-3-ZUREN",
    ],
    unclear: [
      ["gelatin or collagen of unnamed origin may come from fish", [...GELATINS.filter((n) => !/VARKEN|VIS$/.test(n)), ...COLLAGEN]],
      ["protamine is made from fish sperm", ["INSULINE ASPART, PROTAMINE", "INSULINE ISOFAAN, HUMAAN", "INSULINE LISPRO PROTAMINE COMPLEX", "PROTAMINEHYDROCHLORIDE", "PROTAMINESULFAAT"]],
      ["may be made from fish or fish oil", ["CALCITONINE, ZALM", "DOCOSAHEXAEENZUUR", "DOCOSAHEXAEENZUURETHYLESTER", "EICOSAPENTAEENZUUR", "EICOSAPENTAEENZUURETHYLESTER", "ETHYLICOSAPENT", "SQUALEEN"]],
    ],
  },
  {
    namen: ["gelatine", "gelatin", "varkensgelatine", "rundergelatine", "e441"],
    food: true,
    has: GELATINS,
    unclear: [["collagen or a product made from it", COLLAGEN]],
  },
  {
    namen: ["lanoline", "lanolin", "wolvet", "wool fat", "wool wax", "wolalcoholen", "wool alcohols"],
    has: ["WOLVET", "WOLVET,  GEHYDREERD", "WOLVETALCOHOLEN", "WOLVETALCOHOLENZALF"],
    unclear: [["may be made from wool fat", ["CHOLECALCIFEROL", "CHOLECALCIFEROL CONCENTRAAT, POEDERVORM", "CHOLESTEROL"]]],
  },
  { namen: ["parabenen", "paraben", "parabens", "methylparaben", "ethylparaben", "propylparaben", "butylparaben", "parahydroxybenzoaten", "e214", "e215", "e216", "e217", "e218", "e219"], has: PARABENS },
  {
    namen: ["sulfiet", "sulfieten", "sulfite", "sulfites", "sulphite", "sulphites", "metabisulfiet", "e220", "e221", "e222", "e223", "e224", "e226", "e227", "e228"],
    has: ["KALIUMMETABISULFIET (E 224)", "NATRIUMMETABISULFIET (E 223)", "NATRIUMSULFIET 0-WATER (E 221)", "SULFIET (SO3)2-", "SULFIETEN INCLUSIEF METABISULFIETEN", "ZWAVELDIOXIDE (E 220)"],
    unclear: [
      ["a compound that can give off sulphite", ["NATRIUMFORMALDEHYDESULFOXYLAAT", "NATRIUMTHIOSULFAAT 5-WATER"]],
      ["a fruit juice or syrup may hold a preservative", JUICE],
    ],
  },
  {
    namen: ["benzoaat", "benzoaten", "benzoezuur", "benzoate", "benzoates", "benzoic acid", "natriumbenzoaat", "sodium benzoate", "e210", "e211", "e212", "e213"],
    has: ["BENZOËZUUR (E 210)", "BENZYLBENZOAAT", "DENATONIUMBENZOAAT 1-WATER", "NATRIUMBENZOAAT (E 211)"],
    unclear: [
      ["a fruit juice or syrup may hold a preservative", JUICE],
      ["a salt or relative of benzoic acid", ["ALOGLIPTINEBENZOAAT", "BENZALDEHYDE", "BENZOICUM ACIDUM", "DEXAMETHASON NATRIUMMETASULFOBENZOAAT", "METRONIDAZOLBENZOAAT", "RIZATRIPTANBENZOAAT", "PERUBALSEM"]],
    ],
  },
  { namen: ["benzylalcohol", "benzyl alcohol", "e1519"], has: ["BENZYLALCOHOL (E 1519)"], unclear: [["can hold or give off benzyl alcohol", ["BENZYLBENZOAAT", "DICHLOORBENZYLALCOHOL", "PERUBALSEM"]]] },
  { namen: ["benzalkonium", "benzalkoniumchloride", "benzalkonium chloride"], has: ["BENZALKONIUM BROMIDE (RI)", "BENZALKONIUMCHLORIDE", "BENZODODECINIUMBROMIDE", "CETALKONIUMCHLORIDE"] },
  {
    namen: ["sorbinezuur", "sorbaat", "sorbaten", "sorbic acid", "sorbate", "sorbates", "kaliumsorbaat", "potassium sorbate", "e200", "e202", "e203"],
    has: ["KALIUMSORBAAT (E 202)", "SORBINEZUUR (E 200)"],
    unclear: [["a fruit juice or syrup may hold a preservative", JUICE]],
  },
  {
    namen: ["propyleenglycol", "propylene glycol", "e1520"],
    has: [
      "DARUNAVIRPROPYLEENGLYCOLAAT",
      "PROPYLEENGLYCOL (E 1520)",
      "PROPYLEENGLYCOLALGINAAT (E 405)",
      "PROPYLEENGLYCOLDICAPRYLOCAPRAAT",
      "PROPYLEENGLYCOLMONO-DISTEARAAT (E 477)",
      "PROPYLEENGLYCOLMONOCAPRILAAT",
      "PROPYLEENGLYCOLMONOPALMITOSTEARAAT (E 477)",
    ],
    unclear: [["a propylene glycol solvate", ["DAPAGLIFLOZINEPROPAANDIOL 1-WATER"]]],
  },
  {
    namen: ["alcohol", "ethanol"],
    has: [
      "AROMATIC ELIXER FLAVOUR 82 % VOL. E.25848 (RI)",
      "CHAMOMILE TINCTURE (RI)",
      "ETHANOL",
      "ETHANOL 96 %",
      "ETHANOL, GEDENATUREERD MET METHANOL",
      "GEMBERWORTELEXTRACT (ETHANOL-WATER 50-50 V,V) (3-5 = 1)",
      "HOPSTROBULUS, TINCTUUR (ETHANOL-WATER 65-35 v,v)(1 = 12-13)",
      "OPIUM, TINCTUUR (ETHANOL-WATER 33-67 V,V)(1 = 10-13)",
      "TINCTURA MELROSI",
      "TINCTURA PRIMULAE COMPOSITUM",
      "TINCTURA THYMI COMPOSITUM",
      "VALERIAANWORTEL, TINCTUUR (ETHANOL-WATER 58-42 v,v)(1 = 10-11)",
    ],
    unclear: [[SOLVENT, ["ZOETHOUTWORTELEXTRACT", "TUCATINIB HEMI-ETHANOLAAT", "DARUNAVIRETHANOLAAT"]]],
    pattern: [SOLVENT, /\bETHANOL(ISCH)?\b/i],
  },
  { namen: ["azokleurstoffen", "azokleurstof", "azo", "azo dyes", "azo dye", "azo colours", "e102", "e110", "e122", "e123", "e124", "e129", "e151"], has: AZO },
  {
    namen: ["aspartaam", "aspartame", "e951"],
    has: ["ASPARTAAM (E 951)"],
  },
  { namen: ["saccharine", "saccharin", "sacharine", "e954"], has: ["SACCHAROIDE (E 954)", "SACCHAROIDE NATRIUM X-WATER (E 954)"] },
  {
    namen: ["fenylalanine", "phenylalanine"],
    has: ["ASPARTAAM (E 951)", "FENYLALANINE, (L-)"],
    unclear: [
      ["may give or hold phenylalanine", ["NEOTAAM (E 961)", "AMINOZUREN (AANTAL 12)", "AMINOZUREN (AANTAL 15)", "CALCIUM DI (2-OXO-3-FENYLPROPIONAAT)"]],
      ["a culture medium holds amino acids", ["BASAAL MEDIUM EAGLE", "DULBECCO'S GEMODIFICEERD EAGLES MEDIUM", "MEDIUM 199", "MEDIUM 199 MET HANKS ZOUTEN", "MINIMAAL ESSENTIEEL MEDIUM EAGLE", "MULTI-COMPONENT MEDIUM 199"]],
    ],
  },
  {
    namen: ["suiker", "suikers", "sugar", "sugars"],
    has: [...SUCROSES, ...GLUCOSES, ...MALTOSES, "DEXTRATEN", "FRUCTOSE", "HONING", "ISOMALTULOSE"],
    unclear: [
      ["a juice, syrup or caramel holds sugar in an amount not given", [...JUICE, ...CARAMEL]],
      [DERIVED, [...SUGAR_ESTERS, "POLYDEXTROSE (E 1200)"]],
      ["a sucrose compound or formulation", SUCROSE_COMPLEXES],
      ["made from starch, holding some sugar", ["DEXTRINE", "MALTODEXTRINE", "STARCH,  HYDROLYSED", "ZETMEEL, GEDEELTELIJK GEHYDROLYSEERD", "MAÏSZETMEEL, GEHYDROLYSEERD"]],
      ["a sugar or breaks down into one", ["DEMANNOSE", "TREHALOSE (Alpha, Alpha-)  2-WATER"]],
    ],
  },
  {
    namen: ["saccharose", "sucrose"],
    has: SUCROSES,
    unclear: [
      ["a juice, syrup, honey or caramel may hold sucrose", [...JUICE, ...CARAMEL, "HONING"]],
      ["a sucrose compound or formulation", SUCROSE_COMPLEXES],
      [DERIVED, SUGAR_ESTERS],
    ],
  },
  {
    namen: ["glucose", "dextrose", "druivensuiker"],
    has: [...GLUCOSES, ...MALTOSES, ...SUCROSES, "DEXTRATEN", "HONING"],
    unclear: [
      ["a sucrose compound or formulation", SUCROSE_COMPLEXES],
      ["a juice, syrup or caramel holds sugar in an amount not given", [...JUICE, ...CARAMEL]],
      [DERIVED, [...SUGAR_ESTERS, "POLYDEXTROSE (E 1200)"]],
      ["made from starch or breaks down into glucose", ["DEXTRINE", "ICODEXTRINE", "ISOMALTULOSE", "MALTODEXTRINE", "STARCH,  HYDROLYSED", "ZETMEEL, GEDEELTELIJK GEHYDROLYSEERD", "MAÏSZETMEEL, GEHYDROLYSEERD", "TREHALOSE (Alpha, Alpha-)  2-WATER"]],
    ],
  },
  {
    namen: ["fructose", "fruit sugar", "vruchtensuiker"],
    has: [
      ...SUCROSES,
      ...SORBITOLS,
      "ANIDULAFUNGINE, FRUCTOSE MENGSEL",
      "FRUCTOSE",
      "HONING",
      "ISOMALT (E 953)",
      "ISOMALTULOSE",
      "LACTITOL 1-WATER (E 966)",
      "LACTULOSE",
      "LACTULOSE, VLOEIBAAR",
      "MALTITOL (E 965)",
      "MALTITOL, VLOEIBAAR (E 965)",
    ],
    unclear: [
      ["a sucrose compound or formulation", SUCROSE_COMPLEXES],
      ["a juice, syrup or caramel holds sugar in an amount not given", [...JUICE, ...CARAMEL]],
      [DERIVED, SUGAR_ESTERS],
    ],
  },
  {
    namen: ["galactose"],
    has: [...LACTOSE, "LACTULOSE", "LACTULOSE, VLOEIBAAR"],
    unclear: [
      ["made from milk or lactose", [...MILK_PROTEIN, "ERYTROMYCINELACTOBIONAAT", "LACTITOL 1-WATER (E 966)", "LACTOBIONZUUR", "LAC VACCINIUM DEFLORATUM", ...CARAMEL]],
      ["a homeopathic trituration is ground in lactose", TRITURATION],
    ],
  },
  { namen: ["sorbitol", "e420"], has: SORBITOLS },
  {
    namen: ["ricinusolie", "wonderolie", "castorolie", "castor oil"],
    has: [
      "CASTOROLIE",
      "CASTOROLIE,  NATRIUMZOUT",
      "CASTOROLIE, GEHYDROGENEERD",
      "CASTOROLIE, GEZUIVERD",
      "CASTOROLIE, POLYETHYLENGLYCOLETHER",
      "GLYCERYLMONORICINOLAAT (E 471)",
      "GLYCERYLRICINOLEAAT",
      "MACROGOLGLYCEROLHYDROXYSTEARAAT",
      "MACROGOLGLYCEROLRICINOLEAAT",
      "RICINUSOLIE",
    ],
    unclear: [["a vegetable oil of an unnamed plant", PLANT_OIL]],
  },
  {
    namen: ["titaandioxide", "titaniumdioxide", "titanium dioxide", "titaan dioxide", "e171"],
    has: ["TITAANDIOXIDE (E 171)", "TITANII DIOXIDUM (LN)", "VOORVERPAKTE KOLOM GEVULD MET TITANIUMDIOXIDE EN AFGEDICHT MET POLYMEER AFSLUITERS"],
    unclear: [["may be pigmented with titanium dioxide", ["POLYESTERFOLIE BEKLEED MET GEPIGMENTEERD POLYETHYLEEN, THERMOPLASTISCH POLYMEER EN ALLUMINIUM", "TITANIC HYDROXIDE (IN)"]]],
  },
];
