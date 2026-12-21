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
const SURNAME_PARTICLES = words("van de der den ter ten te t het");

/** Whole words that make a name an organisation whatever else it holds. None of them is a surname or a given name. */
const STRONG_WORDS = words(`
  bv nv vof bvba gmbh ltd limited llc llp plc inc corp corporation sarl srl vzw asbl kft pty srp lda
  stichting sticht stg vereniging verenig cooperatie cooperatieve maatschap maatschappij gemeente provincie provinsje waterschap wetterskip hoogheemraadschap ministerie
  universiteit university universite universidad universitair rijksuniversiteit hogeschool scholen scholengemeenschap ziekenhuis instituut institute institut instituto centrum centraal centrale center centre diensten
  agentschap autoriteit bureau buro organisatie organisaties organization organisation omroep parochie gemeenschap federatie federation commissie commission commissariaat committee comite council netwerk network
  academie academy museum museo theater theatre orkest harmonie genootschap vakbond faculteit department departement raadhuis stadhuis diakonessenhuis provinciehuis gemeentehuis landschap
  nationaal nationale national nations united internationaal internationale international european europese europees nederlandse nederlands netherlands koninklijke koninklijk landelijk landelijke gemeenschappelijk openbaar openbare
  bestuur bestuurscollege secretariaat politie brandweer wijkraad gemeenteraad archief laboratorium refugee alliance programme program association foundation fondation fondazione fundacion fundashon society trust
  basisschool basisonderw bibliotheek peuterspeelzaal zwembad manege restaurant hotel cafetaria eetcafe brasserie pizzeria snackbar apotheek rechtspraak rechtbank
  garage kapsalon salon studio rederij boerderij catering events holding holdings beheer consultancy consulting service services
  firma gebr gebroeders zn zonen partners associates unicef unhcr unaids unesco unops wfp giz gesellschaft kfw drumfanfare fanfare fanfarekorps societeit boekhandel juwelier juweliers reizen hairstyling orchestra symphony
  sportcomplex sportcombinatie scouting speelgoed drogisterij optiek opticiens patientenver basketbalver clubgebouw hulpverlening infrastructuur healthcare healthcenter
  hospice ambulance coalition movement campus incubator agency trainingen productions trading warenhuis schouwburg golf petanque aikido schietsport watersport
  government entity initiative ministere asociacion onlus dernegi udruzenje yayasan perkumpulan alapitvany egyesulete stowarzyszenie grupo groupe entreprise
  onderw rkvv rksv rkavv hltc nato noc nsf nvao oecd ocde nrg tki ua cic coop taalunie habitat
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
    "samenw", "uitvoeringsinst", "interprov", "sectorraad", "auto's$", "studio'?s$",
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
  for of and the to with voor over bij met naar tot onder ons onze it all not by at from
  basis vrienden boeren kinderen jongeren ouderen consumenten vrijwilligers zakelijk actief project projecten vakfi mavo havo vmbo locatie afdeling afd
  plants flowers tulips planten varkens melkvee paarden bikes fietsen wielersport tennis turnen dans dance cultuur kringloop
  expo office support people aid direct access climate rights women youth water zee haven horizon
  meubelen schoenen optiek opticiens juwelier pizza sushi kebab wok intratuin jumbo hema gamma karwei
  veren recreatiepark park parken passage plein
`);

/** Abbreviations of clubs, schools, health services and institutions: capitals that are not initials. */
const ABBREVIATIONS = words(`
  tennet pmc msv fcc vc wvv hvv kvv npv rksv azc usg ong sos bmc bna mts ets
  fc vv sv tv tc ggd ggz ngo roc aoc rtv vvv vvd cnv fnv vng tno nwo knaw umc bso obs cbs rkbs pcbs hbc tsv svv zvv csv csg ltc ttv mhc ltv tpv kfc ckv rkvv mbo hbo vmbo havo swv kdv mfc tu
  abn ing nos npo ntr ncrv kro coa cbr cbg rdw knvb nvm mkb vno zzg abc ibn rav sbo ipo anp hku has dhl kpn asn snv uwv undp ncg nom klm psv ado rud fao imf icc iea cno
`);

/** Abbreviations that only open an organisation's name: "Ver. voor …", "Min. van …", "Fa. …". */
const LEADING_ABBREVIATION = /^(?:ver|min|gem|fa)\.\s/i;
/** `T.C. "De Voorbeelden"`: capitals and then only a quoted name is a club. */
const CLUB_IN_QUOTES = /^(?:\p{L}\.? ?){2,}["“'‘][^"”'’]+["”'’]$/u;
const DIGIT = /\d/;
/** A name that starts or ends with a quoted part ("S.V. 'De Zwaluw'"); a nickname in the middle is no evidence. */
const QUOTED = /^["“”'‘’][^"“”'‘’]{2,}["“”'‘’]|["“”'‘’][^"“”'‘’]{2,}["“”'‘’]$/;
/** "Het" in front, or "'t" and one word: "Het Goede Voorbeeld", "'t Regthuys" (but "'t Hoen Jan" is a person). */
const LEADING_ARTICLE = /^(?:['‘’`]?t\s+\S+$|het\s)/i;
/** An acronym in brackets ("Voorbeeld Instituut (VIN)") belongs to an organisation. */
const BRACKETED_ACRONYM = /\((?!ZZP|EMZ|MSC|PHD|MBA)\p{Lu}[\p{Lu}&]{2,7}\)/u;
/** Well-known organisations whose name has the shape of a person's. */
const KNOWN = /\brode kruis\b|\bleger (?:des )?heils\b|\bartsen zonder grenzen\b|\boxfam novib\b|\btata steel\b|\bmax havelaar\b|\bpax christi\b|\bterre des hommes\b|\bwar child\b|\b(?:ing|bng|nwb) bank\b|\bzilveren kruis\b|\b(?:eerste|tweede) kamer\b|\balgemene rekenkamer\b|\berasmus mc\b|^per saldo$|\bkennisland\b|\bsociaal[- ]economische raad\b/;
const ANONYMISED = /^geanonimiseerde\b/;
/**
 * The lookbehinds in front of the unanchored runs below and in SECOND_NAME and LEGAL_FORM_AT_END change no match: the
 * leftmost one starts at the head of a run anyway. They stop a long run of spaces, commas or brackets from being
 * scanned again from each of its characters.
 *
 * "J. Jansen h.o.d.n. Bakkerij X": the trade name follows, the ontvanger is what stands before it.
 */
const TRADE_NAME = /(?<![\s,(])[\s,(]+(?:h\/o|p\/a|c\/o|t\.?a\.?v\.?|(?:t\.?\s?)?h\.?\s?o\.?\s?d\.?\s?n\.?|(?:tevens )?handelend onder)(?=\s|$).*$/i;
/** "J. Jansen, huisarts", "J. Jansen adviseur zorg": a profession behind a name is still that person, unless a legal form follows. */
const PROFESSION = /(?<![\s,(])[\s,(]+(?:(?:huis|tand|dieren|oog|bedrijfs)arts|notaris|advocaat|architect|fysiotherapeut|logopedist|psycholoog|psychiater|verloskundige|apotheker|makelaar|fotograaf|journalist|kunstenaar|schrijver|vertaler|tolk|adviseur|consultant|orthodontist|tandprotheticus|dietist|diëtist|onderzoeker|onderzoekster|docent|docente)(?=[\s,)]|$)(?!.*\b(?:b\.? ?v|n\.? ?v|v\.? ?o\.? ?f)\b).*$/i;
/**
 * A dotted legal form is evidence at the end of a name ("Jansen B.V.", "M.N.T. B.V.") or after a word of two letters or
 * more ("Jansen B.V. te Ede"). Not behind a comma, a form of address or a surname with an initial, and not in front:
 * there it can be initials ("Jansen, B.V.", "Mevr. B.V. Jansen", "Jansen A. B.V.", "B.V. Jansen").
 */
const LEGAL_FORM_AT_END = /(?<!,|[^,]\s)\s+(?:b\. ?v\.?|n\. ?v\.?|v\. ?o\. ?f\.?)\)?$/iu;
/** What stands before that legal form when it is not one: a surname and an initial, or only a form of address. */
const PERSON_BEFORE_END = /\p{L}{2}.*\s\p{L}\.$|^(?:mevr|mw|dhr|hr|dr|drs|mr|ir|ing|prof|ds|fam)\.?$/iu;
const LEGAL_FORM_INSIDE = /(?:^|[\s(.&-])(?!(?:mevr|mw|dhr|hr|dr|drs|mr|ir|ing|prof|ds|fam)\b)[\p{L}\p{N}'’&)-]*[\p{L}\p{N})]{2,}\s+(?:b\. ?v\.?|n\. ?v\.?|v\. ?o\. ?f\.?)(?=[\s,)/])/iu;
/** Whole-name shapes that are organisations, as strong evidence. */
const NAME_SHAPES = [LEGAL_FORM_INSIDE, CLUB_IN_QUOTES, LEADING_ABBREVIATION] as const;
/** "Huisarts J. Jansen": a profession in front of initials. */
const PROFESSION_IN_FRONT = /^(?:huisarts|tandarts|dierenarts|notaris|advocaat|architect|fysiotherapeut|logopedist|psycholoog|psychiater|verloskundige|apotheker|makelaar|fotograaf|kunstenaar)\s+(?=(?:\p{L}\.\s*)+\p{L}{2})/iu;
/** A list number in front ("1. Jan Jansen"), and a postcode or a range of years at the end. */
const LIST_NUMBER = /^\d{1,3}[.)]\s+/;
const END_POSTCODE = /(?<![\s,(])[\s,(]+(?:[1-9]\d{3}\s?[A-Z]{2}|(?:19|20)\d\d\s?[-/]\s?(?:19|20)?\d\d)\)?$/;
/** The whole name in one pair of quotes (not "'De Zwaluw'"), or one quoted word in front ("'Jan' Jansen"): quotes that say nothing. */
const WHOLE_IN_QUOTES = /^["“”'‘’](?!(?:de|het)\s)([^"“”'‘’]+)["“”'‘’]$/i;
const QUOTED_FIRST_WORD = /^["“”'‘’]([^"“”'‘’\s]+)["“”'‘’](?=\s)/;
/** Where a second name can start: "J. Jansen | Bakkerij X", "J. Jansen (Bakkerij X)", "J. Jansen, Universiteit X". */
const SECOND_NAME = /(?<!\s)\s*[|(,]/;
/** The legal form behind everything makes the whole name one company: "J. Jansen, Transport B.V.". */
const COMPANY_AT_END = /\b(?:b\.? ?v|n\.? ?v|v\.? ?o\.? ?f|ltd|lda|ua|ug|gmbh)\b[.)]*$/iu;
/** One name with a comma in it: "Jong Leren, Stichting voor", "N.V. NOM, Investerings-…", "Het College van B&W, Gemeente …". */
const ONE_NAME = /, ?(?:Stichting|Vereniging) (?:voor|van)$|^[NB]\.V\. \p{Lu}{2,},|^Het /u;
/** "J. Jansen, Stichting voor" is a person in spite of ONE_NAME; "N.V. NOM, …" is not. */
const STARTS_WITH_INITIAL = /^(?![NB]\.V\. \p{Lu}{2,}$)\p{L}\./u;
/** What follows is who the payment is for: "Voorbeeld t.a.v. J. Jansen". */
const CARE_OF = /[\s,(](?:p\/a|c\/o|t\.?a\.?v\.?)\s+(.+)$/i;
/** Initials that the bracket spells out: "V.V. Voorbeeld (Voetbalvereniging Voorbeeld)". */
const INITIALS_IN_FULL = /^(\p{L})\.? ?\p{L}\.?.*\(\s*["“'‘]?\1\p{L}/iu;
/** A year or date at the end ("… 1961", "… 12-3-1961") can be a birth date and a small number anything: no organisation hint. */
const END_DATE = /(?<![\s,(])[\s,(]+(?:(?:\d{1,2}[-/.]\d{1,2}[-/.])?(?:19|20)\d\d|\d{1,3})\)?$/;
const SEPARATORS = /[\s/+&,;:()[\]{}<>*_"“”|]+/;
/** Hyphens and dashes that are not "-", and characters without a width. */
const DASHES = /[\u2010-\u2015\u2212]/g;
const INVISIBLE = /\p{Cf}/gu;
/** Two words glued by a dot ("jan.jansen") are two words, except in a web address ("bol.com"). */
const GLUED_WORDS = /(?<=\p{L}{2})\.(?=\p{L}{2,}(?!\p{L}))(?!(?:com|nl|org|net|eu|io|be|de|info|nu)(?!\p{L}))/giu;
/** Dotted capitals of four letters or more ("R.K.V.V.") are also read as one word, for the club names in STRONG_WORDS. */
const DOTTED_CAPITALS = /(?<![\p{L}\p{N}])(?:\p{L}\.){4,}/gu;
/** "J.Jansen", "Th.J. Jansen": the letter or short name before a glued dot is a token of its own ("bol.com" is not split). */
const GLUED_INITIAL = /(?<![\p{L}\p{N}])(\p{L}\.(?=\p{L})|\p{Lu}\p{Ll}{1,2}\.(?=\p{Lu}))/gu;
const EDGE = /^[.'’`-]+|[.'’`-]+$/g;
const SINGLE_LETTER = /^\p{L}$/u;
/** A plain word, accents and all, also with a letter the source lost ("Mu?oz"); an inner dot ("bol.com") is not one. */
const PLAIN_WORD = /^\p{L}[\p{L}\p{M}'’`´?\uFFFD-]*$/u;
const CAPITALS = /^\p{Lu}{2,}$/u;
const HAS_LOWER = /\p{Ll}/u;
/** Capitals inside a word (ActioCura), except after a surname prefix (McDonald, DeVries). */
const CAMEL = /^(?!(?:Mc|Mac|Fitz|Van|Vande|Vander|Vanden|Uit|Uitden|Uitde|Opde|Opden|Op|De|Den|Der|Des|Ter|Ten|Le|La|Di|Da|Du|Dos|Del|Della|Al|El|Ben|Bin|Abu|San|O['’])\p{Lu})\p{L}*\p{Ll}\p{Lu}/u;

/** Letters behind a name: titles, and how the source marks a one-person business. */
const POST_NOMINALS = words("phd msc bsc bba mba llm llb ra aa rb md eur zzp zzper emz eo cs eenmanszaak");
/** Words in WEAK_WORDS that are also common enough as a surname: "Xandrine Park". */
const WEAK_SURNAMES = words("park kerk green church house bond winkel kamer hof kasteel huis villa haven water school parket hoeve markt dutch world young sas raad");
/** In ABBREVIATIONS, but also a surname or given name: only an abbreviation in capitals. */
const NAME_LIKE_ABBREVIATIONS = words("ong has tu ado abc per");
/** Legal forms that are initials when they open the name. */
const LEGAL_OR_INITIALS = words("bv nv ua cic");

interface Token {
  /** As written, without edge punctuation. */
  raw: string;
  /** Folded: lower case, no diacritics. */
  word: string;
}

/** `J.W.Jansen` becomes three tokens, `Jansen/De Vries` too: glued initials must not pass as one word. */
function tokensOf(name: string): Token[] {
  const spaced = name.replace(GLUED_INITIAL, "$1 ").replace(GLUED_INITIAL, "$1 ").replace(GLUED_WORDS, " ");
  const tokens: Token[] = [];
  for (const part of spaced.split(SEPARATORS)) {
    const raw = part.replace(EDGE, "");
    const word = norm(raw);
    if (raw !== "" && !(tokens.length > 1 && POST_NOMINALS.has(word))) tokens.push({ raw, word });
  }
  return tokens;
}

function hasClubCapitals(name: string): boolean {
  return (name.match(DOTTED_CAPITALS) ?? []).some((c) => STRONG_WORDS.has(norm(c).replaceAll(".", "")));
}

function endsInLegalForm(own: string): boolean {
  const before = own.replace(LEGAL_FORM_AT_END, "");
  return before !== own && !PERSON_BEFORE_END.test(before);
}

/** "BV Jansen" can be a person's initials; "Jansen BV" cannot. */
function isStrong(t: Token, k: number): boolean {
  if (k === 0 && LEGAL_OR_INITIALS.has(t.word)) return false;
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

function isAbbreviation(t: Token): boolean {
  return ABBREVIATIONS.has(t.word) && !(NAME_LIKE_ABBREVIATIONS.has(t.word) && !CAPITALS.test(t.raw));
}

/** Up to three capitals in front of or behind the words ("JH Jansen", "Jansen JH"), unless a known abbreviation ("FC Utrecht"). */
function isCapitalInitials(t: Token): boolean {
  return CAPITALS.test(t.raw) && t.raw.length <= 3 && !ABBREVIATIONS.has(t.word);
}

/** "Xandrine Park": one plain word and a word that is a surname as often as a park. */
function isNameWithWeakSurname(words: readonly Token[]): boolean {
  const [first, last] = words;
  return words.length === 2 && WEAK_SURNAMES.has((last as Token).word) && !isWeak(first as Token, undefined) && !isAbbreviation(first as Token);
}

function hasPersonSignal(tokens: readonly Token[], allCapitals: boolean): boolean {
  const own = tokens.filter((t) => !PARTICLES.has(t.word));
  const first = own[0];
  const last = own[own.length - 1];
  if (first === undefined || last === undefined) return false;
  if (TITLES.has(first.word) || isNameWithWeakSurname(own)) return true;
  if (!allCapitals && (isCapitalInitials(first) || (isCapitalInitials(last) && !own.some((t) => WEAK_WORDS.has(t.word))))) return true;
  return tokens.some((t) => isInitial(t) || GIVEN_NAMES.has(t.word) || SURNAMES.has(t.word));
}

/**
 * Capitals of four or five letters at either end can be initials ("JPMA Jansen"), so they say nothing; nor do
 * acronyms in a name written in capitals: "DE VRIES JAN".
 */
function hasAcronym(tokens: readonly Token[], allCapitals: boolean): boolean {
  return tokens.some((t, k) => {
    if (isAbbreviation(t)) return true;
    const atEnd = k === 0 || k === tokens.length - 1;
    return !allCapitals && CAPITALS.test(t.raw) && !(atEnd && t.raw.length <= 5);
  });
}

/** The name in one normal form, without what may stand behind a person: trade name, date, profession. */
function ownName(name: string): string {
  const plain = name.normalize("NFC").replace(INVISIBLE, "").replace(DASHES, "-").trim();
  const bare = plain.replace(LIST_NUMBER, "").replace(WHOLE_IN_QUOTES, "$1").replace(QUOTED_FIRST_WORD, "$1").replace(PROFESSION_IN_FRONT, "");
  const own = bare.replace(TRADE_NAME, "").replace(END_POSTCODE, "").replace(END_DATE, "");
  // "J. Schrijver" is a surname, "J. Jansen, schrijver" a profession
  const rest = own.replace(PROFESSION, "");
  return tokensOf(rest).length < 2 ? own : rest;
}

function hasWeakEvidence(own: string, tokens: readonly Token[], allCapitals: boolean): boolean {
  if (DIGIT.test(own) || QUOTED.test(own) || LEADING_ARTICLE.test(own) || BRACKETED_ACRONYM.test(own)) return true;
  return hasAcronym(tokens, allCapitals) || tokens.some((t, k) => isWeak(t, tokens[k - 1]));
}

function isOrganisation(own: string, tokens: readonly Token[]): boolean {
  return endsInLegalForm(own) || NAME_SHAPES.some((re) => re.test(own)) || hasClubCapitals(own) || tokens.some(isStrong);
}

/**
 * A person in front of a second name. Behind "|" any person-like name counts; in front of a bracket or a comma only one
 * with a person signal, because "Sociaal Werk, Stichting" is one name.
 */
function opensWithPerson(own: string): boolean {
  const at = SECOND_NAME.exec(own);
  if (at === null || at.index === 0 || COMPANY_AT_END.test(own) || INITIALS_IN_FULL.test(own)) return false;
  const front = own.slice(0, at.index);
  const tokens = tokensOf(front);
  if (KNOWN.test(norm(front)) || (ONE_NAME.test(own) && !STARTS_WITH_INITIAL.test(front))) return false;
  if (tokens.length < 2 || isOrganisation(front, tokens)) return false;
  const allCapitals = !HAS_LOWER.test(front);
  return hasPersonSignal(tokens, allCapitals) || (at[0].endsWith("|") && !hasWeakEvidence(front, tokens, allCapitals));
}

/**
 * Whether `name` may be a natural person's name (see the file comment for the rules). A single word and the source's own
 * "Geanonimiseerde ontvanger(s)…" rows are not.
 */
export function looksLikePerson(name: string): boolean {
  const behind = CARE_OF.exec(name)?.[1];
  if (behind !== undefined && looksLikePerson(behind)) return true;
  const own = ownName(name);
  const folded = norm(own);
  if (ANONYMISED.test(folded)) return false;
  if (opensWithPerson(own)) return true;
  const tokens = tokensOf(own);
  if (tokens.length < 2 || KNOWN.test(folded)) return false;
  if (isOrganisation(own, tokens)) return false;
  const allCapitals = !HAS_LOWER.test(own);
  return hasPersonSignal(BRACKETED_ACRONYM.test(own) ? tokens.slice(0, -1) : tokens, allCapitals) || !hasWeakEvidence(own, tokens, allCapitals);
}
