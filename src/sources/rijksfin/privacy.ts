/**
 * Natural persons among the Rijksfinanciën ontvangers. The instruments list holds eenmanszaken and private people next
 * to organisations and the source does not flag them, so this is a check on the shape of the name. Names that look
 * like a person's are never shown. A wrong "person" hides one organisation; a wrong "organisation" shows a person, so
 * every doubtful case is hidden.
 *
 * Evidence is weighed in this order:
 * 1. strong organisation evidence (a legal form, "stichting", "gemeente", "autobedrijf"): organisation, also when the
 *    name holds a person's name ("Bakkerij J. Jansen" is a trade name);
 * 2. a person signal (initials, a form of address, a common given name or surname): person;
 * 3. weak organisation evidence (an acronym, a number, a word that is also a surname, such as "Bank"): organisation;
 * 4. two or more plain words and nothing else: person.
 *
 * Case is not evidence for a person (the data has names in lower and in upper case).
 */
import { norm } from "../../lib/text.ts";
import { GIVEN_NAMES, SURNAMES, TITLES } from "./names.ts";

function words(s: string): ReadonlySet<string> {
  return new Set(s.split(/\s+/).filter((w) => w !== ""));
}

/** Name particles and connectors that appear inside a person's name. */
const PARTICLES = words("van de der den ter ten te t 't s 's von vom zu du da das do dos di del della la le el al bin ben ibn op in aan het uit en y e und et");

/** The particles that open a surname. */
const SURNAME_PARTICLES = words("van de der den ter ten te t");

/** Whole words that make a name an organisation whatever else it holds. None of them is a surname or a given name. */
const STRONG_WORDS = words(`
  bv nv vof bvba gmbh ltd limited llc llp plc inc corp corporation sarl srl vzw asbl kft pty srp lda
  stichting sticht stg vereniging verenig veren cooperatie cooperatieve maatschap maatschappij gemeente provincie provinsje waterschap wetterskip hoogheemraadschap ministerie
  universiteit university universite universidad universitair rijksuniversiteit hogeschool scholen scholengemeenschap ziekenhuis instituut institute institut instituto centrum centraal centrale center centre diensten
  agentschap autoriteit bureau buro organisatie organisaties organization organisation omroep parochie gemeenschap federatie federation commissie commission commissariaat committee comite council netwerk network
  academie academy museum museo theater theatre orkest harmonie genootschap vakbond faculteit department departement raadhuis stadhuis diakonessenhuis provinciehuis gemeentehuis landschap
  nationaal nationale national nations united internationaal internationale international european europese europees nederlandse nederlands netherlands koninklijke koninklijk landelijk landelijke gemeenschappelijk openbaar openbare
  bestuur bestuurscollege secretariaat politie brandweer wijkraad gemeenteraad archief laboratorium refugee alliance programme program association foundation fondation fondazione fundacion fundashon society trust
  basisschool basisonderw bibliotheek peuterspeelzaal zwembad manege restaurant hotel cafetaria eetcafe brasserie pizzeria snackbar apotheek rechtspraak rechtbank
  garage kapsalon salon studio rederij boerderij catering events holding holdings beheer consultancy consulting service services
  firma gebr gebroeders zn zonen partners associates fanfare drumfanfare fanfarekorps societeit boekhandel juwelier juweliers reizen hairstyling orchestra symphony
  sportcomplex sportcombinatie scouting speelgoed drogisterij optiek opticiens patientenver basketbalver clubgebouw hulpverlening infrastructuur healthcare healthcenter
  hospice ambulance coalition movement campus incubator agency trainingen productions trading warenhuis schouwburg golf petanque aikido schietsport watersport
  government entity initiative ministere asociacion onlus dernegi udruzenje yayasan perkumpulan alapitvany egyesulete stowarzyszenie grupo groupe entreprise
  rkvv rksv rkavv hltc
  travel logistics transport security digital solutions systems software energie energy sport sports fitness techniek retail wonen woningen lyceum gymnasium
`);

/**
 * Parts of compound words ("thuiszorg", "autobedrijf", "schildersbedrijf"), matched per word. Parts that also occur in
 * surnames (bouw in Bouwman, bank in Baasbank, winkel in Boerwinkel, zorg in Zorgdrager, raad in Conraad) are only
 * here with the word that goes with them. Checked against a list of 124 000 Dutch surnames.
 */
const STRONG_PART = new RegExp(
  [
    "onderwijs", "verzeker", "bedrij[fv]", "vereniging", "stichting", "opvang", "apotheek", "advies", "adviseu", "consult",
    "technolog", "techniek", "software", "engineering", "management", "logisti", "transport", "vastgoed", "kinderdag", "huisarts", "tandarts", "praktijk",
    "gezondheid", "corporatie", "coopera", "installatie", "aannemer", "restaurant", "supermarkt", "carrosserie", "uitgeverij", "bakkerij", "slagerij",
    "drukkerij", "kwekerij", "agrarisch", "houderij", "landbouw", "tuinbouw", "akkerbouw", "recycl", "research", "onderzoek", "ontwikkeling", "development", "innovat",
    "ingenieur", "advocaten", "accountan", "makelaar(?!$)", "administratie", "university", "universiteit", "hogeschool", "ziekenhuis", "kliniek", "hospital", "notariss",
    "bibliotheek", "festival", "voetbal", "volleybal", "korfbal", "handbal", "hockey", "gymnast", "rijschool", "rijopleiding", "schildersb", "schilderwerk",
    "timmerwerk", "timmerf", "bouwbe", "bouwgroep", "bouwkund", "bouwmat", "bouwonder", "bouwnijv", "loonwerk", "loonbe", "hoveniersb", "associa", "societ", "organiza", "solidarit", "verpleeg", "verzorging", "begeleiding", "dagbesteding", "reddingsb",
    "atletiek", "schutterij", "textiel", "gereedschap", "tuinproject", "sportfonds", "zwemsport", "vakfeder", "eilandontvanger", "statenp", "bureau$", "brigade$", "hoveniersb", "visserij", "schoolver",
    "gemeente", "provincie", "ministerie", "rijksdienst", "rijkswaterstaat", "rijksmuseum", "rijksinst", "rijksinsp", "metropool", "vervoerregio", "internation", "samenwerk", "gereform", "katholiek", "christelijk", "protestant",
    "groothandel", "exploitatie", "marketing", "photography", "fotografie", "verhuur", "verhuis", "detachering", "uitzend", "schoonmaak", "fysiotherap", "therapie", "opleiding",
    "architect", "interieur", "elektro", "meubel", "schoonheids", "dierenarts", "hygienist", "tandprothe", "auto(?:service|schade)", "horeca", "studenten", "dorpshuis", "wijkteam", "buurthuis",
    "bewoners", "ondernemers", "producties", "entertainment", "communicatie", "recreatie", "industri", "machine", "milieu", "duurzaam", "veiligheid", "jeugd", "speeltuin", "muziek", "toneel",
    "(?<=..)(?<!klein)dienst(?:en)?$", "(?<=..)(?<!ja|de)groep$", "(?<=..)(?<!leer)school$", "(?<=..)(?<!stout)handel$", "...(?:fonds|centrum|centra|club|college|theater|kantoor|gebouw|verband|partij|werken|zaken|scholen|korps|media|winkels|orkest|harmonie|combinatie)$",
    "(?:thuis|mond|ouderen|jeugd|kinder|kraam|uitvaart|verloskundigen|gehandicapten|woon)zorg", "zorg(?:groep|centr|instel|onder|kantoor|bureau|huis|boer)",
    "(?:woning|scheeps|machine|jacht|staal|metaal|wegen|stands)bouw", "(?:voedsel|rabo|spaar|data|krediet|investerings|ontwikkelings|kleding)bank",
    "(?:kringloop|web|wereld|fiets|dieren|speelgoed|natuur|kleding|boek)winkel", "(?:basis|muziek|dans|zwem|volks|brede)school", "schoolver",
    "(?:tennis|sport|hockey|voetbal|fiets|zwem|ijs|bridge|schaak|honkbal|softbal|roei|zeil|ski|golf|wieler|atletiek|motor)(?:club|ver)", "(?:sport|zwem|jeugd|tennis|sociale|gezondheids)(?:centr|hal|dienst|park)",
  ].join("|"),
);

/** Whole words that point to an organisation but are also surnames, given names or parts of one. */
const WEAK_WORDS = words(`
  fonds bank raad club kamer unie union bond platform team lab labs kerk kerken koor kring kasteel huis huize villa hof winkel markt handel dienst partij regio kantoor stad stadsdeel college
  school hoeve bouw groep group camping cafe directie fabriek makelaar makelaardij tours kappers keukens media welzijn zorg overheid parket verbond kunststof ver kon taxi hoven
  hc cf ac sc av cv sa sas ag kg oy se ev spa sl st sint nederland holland dutch europe africa african american church health finance capital invest investment fund funds film films
  music motion design fashion mode store stores shop trade trading company foods food care clinic clinics world global new green house home hair beauty bistro bar grill lounge
  for of and the to with voor over bij met naar tot onder ons onze it all not by at from per
  basis vrienden boeren kinderen jongeren ouderen consumenten vrijwilligers zakelijk actief project projecten vakfi mavo havo vmbo locatie afdeling afd
  plants flowers tulips planten varkens melkvee paarden bikes fietsen wielersport tennis turnen dans dance cultuur kringloop
  expo office support people aid direct access climate rights women youth water zee haven horizon
  meubelen schoenen optiek opticiens juwelier pizza sushi kebab wok intratuin jumbo hema gamma karwei
  recreatiepark park parken passage plein
`);

/** Abbreviations of clubs, schools, health services and institutions: capitals that are not initials. */
const ABBREVIATIONS = words(`
  tennet pmc msv fcc vc wvv hvv kvv npv rksv azc usg ong sos bmc bna mts ets
  fc vv sv tv tc ggd ggz ngo roc aoc rtv vvv vvd cnv fnv vng tno nwo knaw umc bso obs cbs rkbs pcbs hbc tsv svv zvv csv csg ltc ttv mhc ltv tpv kfc ckv rkvv mbo hbo vmbo havo swv kdv mfc tu
  abn ing nos npo ntr ncrv kro coa cbr cbg rdw knvb nvm mkb vno zzg abc ibn rav sbo ipo anp hku has dhl kpn asn snv uwv undp ncg nom klm psv ado rud fao imf icc iea cno
`);

/** Abbreviations that only open an organisation's name: "Ver. voor …", "Min. van …", "Fa. …". */
const LEADING_ABBREVIATION = /^(?:ver|min|gem|fa)\.\s/i;
/** `T.C. "De Vijfhuizen"`: capitals and then only a quoted name is a club. */
const CLUB_IN_QUOTES = /^(?:\p{L}\.? ?){2,}["“'‘][^"”'’]+["”'’]$/u;
const DIGIT = /\d/;
/** A quoted part ("S.V. 'De Zwaluw'") or a leading article ("'t Regthuys"). */
const QUOTED = /["“”]|(?:^|\s)['‘’](?!t\s|s[\s-])[^'‘’]+['‘’]|^(?:['‘’]?t|het)\s/i;
const ANONYMISED = /^geanonimiseerde\b/;
/** "J. Jansen h.o.d.n. Bakkerij X": the trade name follows, the ontvanger is what stands before it. */
const TRADE_NAME = /[\s,]+(?:h\/o|(?:t\.?\s?)?h\.?\s?o\.?\s?d\.?\s?n\.?|(?:tevens )?handelend onder)(?=\s|$).*$/i;
/** A dotted legal form counts at the end or after a word ("Jansen B.V. te Ede"), not in front: "B.V. Jansen" can be initials. */
const DOTTED_LEGAL_FORM = /\S[\s,.]+(?:b ?\. ?v\.?|n ?\. ?v\.?|v\. ?o\. ?f\.?)$|\p{L}[\p{L}'’&)]+[\s,.]+(?:b\. ?v\.?|n\. ?v\.?|v\. ?o\. ?f\.?)(?=[\s,)/])/iu;
/** Whole-name shapes that are organisations, as strong evidence. */
const NAME_SHAPES = [DOTTED_LEGAL_FORM, CLUB_IN_QUOTES, LEADING_ABBREVIATION] as const;
/** A year or date at the end ("… 1961", "… 12-3-1961") can be a birth date, so its digits are no organisation hint. */
const END_DATE = /[\s,(]+(?:\d{1,2}[-/.]\d{1,2}[-/.])?(?:19|20)\d\d\)?$/;
const SEPARATORS = /[\s/+&,;:()"“”|]+/;
/** Dotted capitals of four letters or more ("R.K.V.V.") are also read as one word, for the club names in STRONG_WORDS. */
const DOTTED_CAPITALS = /(?<![\p{L}\p{N}])(?:\p{L}\.){4,}/gu;
/** "J.Jansen", "Th.J. Jansen": the letter or short name before a glued dot is a token of its own ("bol.com" is not split). */
const GLUED_INITIAL = /(?<![\p{L}\p{N}])(\p{L}\.(?=\p{L})|\p{Lu}\p{Ll}{1,2}\.(?=\p{Lu}))/gu;
const EDGE = /^[.'’`-]+|[.'’`-]+$/g;
const SINGLE_LETTER = /^\p{L}$/u;
/** A plain word, accents and all; an inner dot ("bol.com") is not one. */
const PLAIN_WORD = /^\p{L}[\p{L}'’`´-]*$/u;
const CAPITALS = /^\p{Lu}{2,}$/u;
const HAS_LOWER = /\p{Ll}/u;
/** Capitals inside a word (ActioCura), except after a surname prefix (McDonald, DeVries). */
const CAMEL = /^(?!(?:Mc|Mac|De|Van|Le|La|Di|Du|O['’])\p{Lu})\p{L}*\p{Ll}\p{Lu}/u;

interface Token {
  /** As written, without edge punctuation. */
  raw: string;
  /** Folded: lower case, no diacritics. */
  word: string;
}

/** `J.W.Jansen` becomes three tokens, `Jansen/De Vries` too: glued initials must not pass as one word. */
function tokensOf(name: string): Token[] {
  const spaced = name.replace(GLUED_INITIAL, "$1 ").replace(GLUED_INITIAL, "$1 ");
  const tokens: Token[] = [];
  for (const part of spaced.split(SEPARATORS)) {
    const raw = part.replace(EDGE, "");
    if (raw !== "") tokens.push({ raw, word: norm(raw) });
  }
  return tokens;
}

function hasClubCapitals(name: string): boolean {
  return (name.match(DOTTED_CAPITALS) ?? []).some((c) => STRONG_WORDS.has(norm(c).replaceAll(".", "")));
}

function isStrong(t: Token): boolean {
  return STRONG_WORDS.has(t.word) || STRONG_PART.test(t.word);
}

/** A weak word right after a particle is part of a surname: "van der Molen", "van 't Hof". */
function isWeak(t: Token, before: Token | undefined): boolean {
  if (CAMEL.test(t.raw) || !PLAIN_WORD.test(t.raw)) return true;
  return WEAK_WORDS.has(t.word) && !(before !== undefined && SURNAME_PARTICLES.has(before.word));
}

function isInitial(t: Token): boolean {
  return SINGLE_LETTER.test(t.raw) && !PARTICLES.has(t.word);
}

/** Two or three capitals in front of a word ("JH Jansen"), unless they are a known abbreviation ("FC Utrecht"). */
function isCapitalInitials(t: Token, allCapitals: boolean): boolean {
  return !allCapitals && CAPITALS.test(t.raw) && t.raw.length <= 3 && !ABBREVIATIONS.has(t.word);
}

function hasPersonSignal(tokens: readonly Token[], allCapitals: boolean): boolean {
  const first = tokens[0] as Token;
  if (isCapitalInitials(first, allCapitals)) return true;
  if (TITLES.has(first.word)) return true;
  return tokens.some((t) => isInitial(t) || GIVEN_NAMES.has(t.word) || SURNAMES.has(t.word));
}

/** Acronyms say nothing in a name written in capitals: "DE VRIES JAN". */
function hasAcronym(tokens: readonly Token[], allCapitals: boolean): boolean {
  return tokens.some((t) => ABBREVIATIONS.has(t.word) || (!allCapitals && CAPITALS.test(t.raw)));
}

/**
 * Whether `name` may be a natural person's name (see the file comment for the rules). A single word and the source's own
 * "Geanonimiseerde ontvanger(s)…" rows are not.
 */
export function looksLikePerson(name: string): boolean {
  const own = name.trim().replace(TRADE_NAME, "").replace(END_DATE, "");
  if (ANONYMISED.test(norm(own))) return false;
  const tokens = tokensOf(own);
  if (tokens.length < 2) return false;
  if (NAME_SHAPES.some((re) => re.test(own)) || hasClubCapitals(own) || tokens.some(isStrong)) return false;
  const allCapitals = !HAS_LOWER.test(own);
  if (hasPersonSignal(tokens, allCapitals)) return true;
  return !(DIGIT.test(own) || QUOTED.test(own) || hasAcronym(tokens, allCapitals) || tokens.some((t, k) => isWeak(t, tokens[k - 1])));
}
