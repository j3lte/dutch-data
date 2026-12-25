/**
 * The fixed SPARQL templates. Values come in already checked: strings go through `literal`, concept ids are `rm:<uuid>`
 * (`conceptRef`), numbers are numbers. Every query ends in a LIMIT.
 *
 * Choices checked against the data (2026-12-22):
 * - gemeentenaam on the BasisregistratieRelatie is the current gemeente (never the one on the BRK relation, which has
 *   old names, and never one graph only).
 * - province: `heeftProvincie` on the same relation covers 63 131 of 63 132, the gemeente names only 62 793.
 */
import type { Provincie } from "../../lib/provinces.ts";
import { literal, textFilter, wholeWord } from "./sparql.ts";

const PREFIXES = [
  "PREFIX ceo:<https://linkeddata.cultureelerfgoed.nl/def/ceo#>",
  "PREFIX rm:<https://data.cultureelerfgoed.nl/term/id/rn/2/>",
  "PREFIX skos:<http://www.w3.org/2004/02/skos/core#>",
  "PREFIX geo:<http://www.opengis.net/ont/geosparql#>",
  "PREFIX geof:<http://www.opengis.net/def/function/geosparql/>",
  "PREFIX xsd:<http://www.w3.org/2001/XMLSchema#>",
].join(" ");

export const STATUS = {
  rijksmonument: "b2d9a59a-fe1e-4552-9a05-3c2acddff864",
  geen: "3e79bb7c-b459-4998-a9ed-78d91d069227",
  voorbeschermd: "2e93edd1-098f-4f31-ae7e-72cb77f4d2ca",
} as const;

export const AARD = {
  gebouwd: "rm:fc966a68-8863-4970-a83e-110f96006c21",
  archeologisch: "rm:b673c8c1-5d93-496d-8f9e-89133d579d77",
} as const;
export type Aard = keyof typeof AARD;

/** The event "vervaardiging" (construction). */
const BUILT = "rm:a88b115d-ad65-4403-99aa-31210af8bd6d";

const PROVINCE_TERM: Partial<Record<Provincie, string>> = { Friesland: "Fryslan", Groningen: "Groningen_(provincie)", Utrecht: "Utrecht_(provincie)", Zeeland: "Zeeland_(provincie)" };

export function provinceIri(p: Provincie): string {
  return `http://standaarden.overheid.nl/owms/terms/${PROVINCE_TERM[p] ?? p}`;
}

export const REL = "ceo:heeftBasisregistratieRelatie";
const BAG = `${REL}/ceo:heeftBAGRelatie`;
const FUNCTION = "ceo:heeftOorspronkelijkeFunctie/ceo:heeftFunctieNaam";

export interface Filters {
  gemeenten?: readonly string[];
  woonplaatsen?: readonly string[];
  provincie?: Provincie;
  /** Concept refs. */
  functies?: readonly string[];
  words?: readonly string[];
  architect?: readonly string[];
  /** The architect words must be whole words of the name. */
  architectWholeWord?: boolean;
  jaarVan?: number;
  jaarTot?: number;
  aard?: Aard;
  /** Only monuments the register has no BAG address for. */
  zonderAdres?: boolean;
}

function values(variable: string, terms: readonly string[]): string {
  return `VALUES ${variable} { ${terms.join(" ")} }`;
}

/** STR: Virtuoso reorders tests, and a string function on a value that is no string fails the whole query. */
function contains(variable: string, word: string): string {
  return `CONTAINS(LCASE(STR(${variable})), ${literal(word)})`;
}

function textClause(word: string, i: number): string {
  // a join, not FILTER EXISTS: three times as fast. Every count and list is DISTINCT, so two matching texts count once
  return `?s ceo:heeftOmschrijving/ceo:omschrijving|ceo:heeftNaam/ceo:naam ?t${i} . FILTER(${textFilter(`?t${i}`, word)})`;
}

/** Actor and role come as a concept or as text: the text is read. */
function architectClause(words: readonly string[], asWholeWord = false): string {
  // a source often follows the name after ";" ("…; Stad Leeuwarden"): its words are not the architect's
  const name = `STRBEFORE(CONCAT(STR(?actor), ";"), ";")`;
  const all = words.map((w) => (asWholeWord ? wholeWord(`LCASE(${name})`, w) : `CONTAINS(LCASE(${name}), ${literal(w)})`)).join(" && ");
  return `?s ceo:heeftGebeurtenis/ceo:heeftActorEnRol ?act . ?act ceo:heeftActor ?actor ; ceo:heeftRol ?rol . FILTER(isLiteral(?actor) && ${all} && isLiteral(?rol) && ${contains("?rol", "architect")})`;
}

function yearClause(from: number | undefined, to: number | undefined): string {
  const tests = [...(from === undefined ? [] : [`YEAR(?begin) >= ${from}`]), ...(to === undefined ? [] : [`YEAR(?begin) <= ${to}`])];
  return `?s ceo:heeftGebeurtenis ?built . ?built ceo:heeftGebeurtenisNaam ${BUILT} ; ceo:heeftDatering/ceo:heeftBeginDatering/ceo:datum ?begin . FILTER(${tests.join(" && ")})`;
}

/** The graph pattern of the protected monuments that pass the filters; ?s is the monument. */
export function where(f: Filters): string {
  const out = [`?s ceo:heeftJuridischeStatus rm:${STATUS.rijksmonument} .`];
  if (f.gemeenten) out.push(`${values("?gm", f.gemeenten.map(literal))} ?s ${REL}/ceo:gemeentenaam ?gm .`);
  if (f.woonplaatsen) out.push(`${values("?wp", f.woonplaatsen.map(literal))} ?s ${BAG}/ceo:woonplaatsnaam ?wp .`);
  if (f.provincie) out.push(`?s ${REL}/ceo:heeftProvincie <${provinceIri(f.provincie)}> .`);
  if (f.functies) out.push(`${values("?fn", f.functies)} ?s ${FUNCTION} ?fn .`);
  if (f.aard) out.push(`?s ceo:heeftMonumentAard ${AARD[f.aard]} .`);
  if (f.architect?.length) out.push(architectClause(f.architect, f.architectWholeWord));
  if (f.jaarVan !== undefined || f.jaarTot !== undefined) out.push(yearClause(f.jaarVan, f.jaarTot));
  out.push(...(f.words ?? []).map(textClause));
  if (f.zonderAdres) out.push(`FILTER NOT EXISTS { ?s ${BAG} ?bag }`);
  return out.join(" ");
}

export const LISTS = {
  gemeenten: `${PREFIXES} SELECT DISTINCT ?a WHERE { ?s ceo:heeftJuridischeStatus rm:${STATUS.rijksmonument} ; ${REL}/ceo:gemeentenaam ?a } LIMIT 2000`,
  // per gemeente too: many woonplaats names occur twice (Laren). DISTINCT inside, as for every group
  woonplaatsen:
    `${PREFIXES} SELECT ?a ?b (COUNT(?s) AS ?n) WHERE { { SELECT DISTINCT ?s ?a ?b WHERE { ?s ceo:heeftJuridischeStatus rm:${STATUS.rijksmonument} ; ${REL} ?r . ` +
    "?r ceo:heeftBAGRelatie/ceo:woonplaatsnaam ?a OPTIONAL { ?r ceo:gemeentenaam ?b } } } } GROUP BY ?a ?b LIMIT 10000",
  functies:
    `${PREFIXES} SELECT DISTINCT ?c (STR(?l) AS ?label) ?b WHERE { { SELECT DISTINCT ?used WHERE { ?s ${FUNCTION} ?used } } ` +
    "?used skos:broader* ?c . ?c skos:prefLabel ?l OPTIONAL { ?c skos:broader ?b } } LIMIT 10000",
};

/** Columns every row query returns: the monument, the kind of fact, up to seven values. */
const COLUMNS = "?nr ?k ?a ?b ?c ?d ?e ?f ?g";

/** One `?k` branch: a pattern binding ?a…?g for the monument ?s. */
function fact(k: string, pattern: string): string {
  return `{ ${pattern} BIND("${k}" AS ?k) }`;
}

/** The address relations of ?s bound to ?x, and their fields as ?a…?g. */
const ADDRESS_FIELDS =
  "OPTIONAL { ?x ceo:openbareRuimte ?a } OPTIONAL { ?x ceo:huisnummer ?b } OPTIONAL { ?x ceo:postcode ?c } OPTIONAL { ?x ceo:woonplaatsnaam ?d } " +
  "OPTIONAL { ?x ceo:huisletter ?e } OPTIONAL { ?x ceo:huisnummerToevoeging ?f } OPTIONAL { ?x ceo:verblijfsobjectIdentificatie ?g }";

/** One address as text, "street|number|postcode|place|letter|addition": what is counted and, for a list, sampled. */
const ADDRESS_KEY = `BIND(CONCAT(${["a", "b", "c", "d", "e", "f"].map((v) => `COALESCE(STR(?${v}), "")`).join(', "|", ')}) AS ?key)`;

/** The ?s of `subjects`, with their address relations. The subjects come first: an aggregate over all addresses is slow. */
function addressesOfSubjects(subjects: string): string {
  return `{ ${subjects} } ?s ${BAG} ?x . ${ADDRESS_FIELDS}`;
}

/** Some monuments have 500 addresses: a list takes one per monument and their number. */
function oneAddress(subjects: string): string {
  return fact("eenAdres", `{ SELECT ?s (MIN(?key) AS ?a) (COUNT(DISTINCT ?key) AS ?b) WHERE { ${addressesOfSubjects(subjects)} ${ADDRESS_KEY} } GROUP BY ?s }`);
}

export const SHOWN_ADDRESSES = 20;

/** The first addresses of one monument (shorter house numbers first, so 9 comes before 10), and how many there are. */
function firstAddresses(subjects: string): string[] {
  return [
    fact("adres", `{ SELECT DISTINCT ?s ?a ?b ?c ?d ?e ?f ?g WHERE { ${addressesOfSubjects(subjects)} } ORDER BY ?a STRLEN(?b) ?b ?e ?f LIMIT ${SHOWN_ADDRESSES} }`),
    fact("aantalAdressen", `{ SELECT ?s (COUNT(DISTINCT ?key) AS ?a) WHERE { ${addressesOfSubjects(subjects)} ${ADDRESS_KEY} } GROUP BY ?s }`),
  ];
}

/** What a list row and a short answer need. */
const SHORT_FACTS = [
  fact("status", "?s ceo:heeftJuridischeStatus ?a ."),
  fact("naam", "?s ceo:heeftNaam/ceo:naam ?a ."),
  fact("gemeente", `?s ${REL}/ceo:gemeentenaam ?a .`),
  fact("functie", `?s ${FUNCTION}/skos:prefLabel ?l . BIND(STR(?l) AS ?a)`),
  fact("punt", '?s ceo:heeftGeometrie/geo:asWKT ?w . FILTER(STRSTARTS(STR(?w), "POINT")) BIND(STR(?w) AS ?a)'),
];

const BEGIN = fact("begin", "?s ceo:heeftOmschrijving/ceo:omschrijving ?t . BIND(SUBSTR(STR(?t), 1, 200) AS ?a)");

const COMPLEX =
  "?cx ceo:heeftRijksmonument ?s ; ceo:complexnummer ?a . OPTIONAL { ?cx ceo:heeftNaam/ceo:naam ?b } " +
  "OPTIONAL { ?cx ceo:heeftRijksmonument ?part . FILTER(?part != ?s) ?part ceo:rijksmonumentnummer ?c ; ceo:heeftJuridischeStatus ?e . OPTIONAL { ?part ceo:heeftNaam/ceo:naam ?d } }";

/** Everything about one monument. */
const DETAIL_FACTS = [
  ...SHORT_FACTS,
  BEGIN,
  fact("omschrijving", "?s ceo:heeftOmschrijving/ceo:omschrijving ?a ."),
  fact("provincie", `?s ${REL}/ceo:heeftProvincie ?a .`),
  fact("huidig", "?s ceo:heeftHuidigeFunctie/ceo:heeftFunctieNaam/skos:prefLabel ?l . BIND(STR(?l) AS ?a)"),
  fact("aard", "?s ceo:heeftMonumentAard/skos:prefLabel ?l . BIND(STR(?l) AS ?a)"),
  fact("stijl", "?s ceo:heeftStijlEnCultuur/ceo:heeftStijlEnCultuurNaam/skos:prefLabel ?l . BIND(STR(?l) AS ?a)"),
  fact("ingeschreven", "?s ceo:datumInschrijvingInMonumentenregister ?a ."),
  fact(
    "periode",
    "?s ceo:heeftGebeurtenis ?ev . OPTIONAL { ?ev ceo:heeftGebeurtenisNaam/skos:prefLabel ?n . FILTER(LANG(?n) != \"en\") BIND(STR(?n) AS ?a) } " +
      "OPTIONAL { ?ev ceo:heeftDatering/ceo:heeftBeginDatering/ceo:datum ?b } OPTIONAL { ?ev ceo:heeftDatering/ceo:heeftEindDatering/ceo:datum ?c } " +
      "OPTIONAL { ?ev ceo:heeftActorEnRol ?ar . OPTIONAL { ?ar ceo:heeftActor ?d . FILTER(isLiteral(?d)) } OPTIONAL { ?ar ceo:heeftRol ?e . FILTER(isLiteral(?e)) } }",
  ),
  fact("complex", COMPLEX),
];

/** Rows about the monuments that the subquery `subjects` (binding ?s ?nr) selects. */
function facts(subjects: string, branches: readonly string[]): string {
  return `{ ${subjects} } { ${branches.join(" UNION ")} }`;
}

/** The facts of a list: the short ones and one address. */
function listFacts(subjects: string): string {
  return facts(subjects, [...SHORT_FACTS, BEGIN, oneAddress(subjects)]);
}

/**
 * The monuments with these numbers. A number is on several subjects (18883 on four), only one of which has a status:
 * the monument. No LIMIT here, the numbers bound it and a short one dropped whole monuments.
 */
function byNumbers(numbers: readonly string[]): string {
  return `SELECT DISTINCT ?s ?nr WHERE { ${values("?nr", numbers.map(literal))} ?s ceo:rijksmonumentnummer ?nr ; ceo:heeftJuridischeStatus ?any }`;
}

/** The parts of the complex with this number, each with its status. */
export function complexQuery(nummer: string): string {
  return (
    `${PREFIXES} SELECT DISTINCT ?nr ("onderdeel" AS ?k) ?a ?b ?c WHERE { ?cx ceo:complexnummer ${literal(nummer)} ; ceo:heeftRijksmonument ?s . ` +
    "?s ceo:rijksmonumentnummer ?nr ; ceo:heeftJuridischeStatus ?c . OPTIONAL { ?cx ceo:heeftNaam/ceo:naam ?a } OPTIONAL { ?s ceo:heeftNaam/ceo:naam ?b } } LIMIT 3000"
  );
}

export function detailQuery(nummer: string): string {
  const subjects = byNumbers([nummer]);
  return `${PREFIXES} SELECT DISTINCT ${COLUMNS} WHERE { ${facts(subjects, [...DETAIL_FACTS, ...firstAddresses(subjects)])} } LIMIT 3000`;
}

export function shortQuery(numbers: readonly string[]): string {
  return `${PREFIXES} SELECT DISTINCT ${COLUMNS} WHERE { ${listFacts(byNumbers(numbers))} } LIMIT 10000`;
}

export interface AddressKeys {
  postcode?: string;
  /** Digits only. */
  huisnummer: string;
  straat?: string;
  woonplaats?: string;
  vbo?: string;
}

export const MAX_AT_ADDRESS = 20;

/**
 * The register addresses at an address, with the number of their monument (any status): found by postcode, by street
 * and place, or by BAG object. Only the addresses at this house number, not all of a monument's.
 */
export function addressQuery(a: AddressKeys): string {
  // the register's huisnummer may carry the letter and toevoeging ("2 A"); the number is digits only, so safe in a regex
  const number = `?x ceo:huisnummer ?h . FILTER(REGEX(STR(?h), "^${Number(a.huisnummer)}([^0-9]|$)"))`;
  const ways = [
    ...(a.postcode ? [`{ ?x ceo:postcode ${literal(a.postcode)} . ${number} }`] : []),
    ...(a.straat && a.woonplaats ? [`{ ?x ceo:openbareRuimte ${literal(a.straat)} ; ceo:woonplaatsnaam ${literal(a.woonplaats)} . ${number} }`] : []),
    ...(a.vbo ? [`{ ?x ceo:verblijfsobjectIdentificatie ${literal(a.vbo)} }`] : []),
  ];
  return `${PREFIXES} SELECT DISTINCT ?nr ("adres" AS ?k) ?a ?b ?c ?d ?e ?f ?g WHERE { ${ways.join(" UNION ")} ?r ceo:heeftBAGRelatie ?x . ?s ${REL} ?r ; ceo:rijksmonumentnummer ?nr . ${ADDRESS_FIELDS} } LIMIT 500`;
}

/** One more than is listed, so the answer knows whether there are more. */
export const SHOWN_ARCHITECTS = 8;

/**
 * The architects whose name matched, with their number of monuments: several people can share a surname. Grouped over
 * DISTINCT pairs: Virtuoso repeats groups otherwise.
 */
function architectsBranch(f: Filters, count: string): string {
  if (!f.architect?.length) return "";
  const pairs = `{ SELECT DISTINCT ?s ?actor WHERE { ${where(f)} } }`;
  return ` UNION { SELECT ("architect" AS ?k) (?actor AS ?a) (COUNT(DISTINCT ?s) AS ${count}) WHERE { ${pairs} } GROUP BY ?actor ORDER BY DESC(${count}) LIMIT ${SHOWN_ARCHITECTS + 1} }`;
}

function totalBranch(f: Filters): string {
  return `{ SELECT ("totaal" AS ?k) (COUNT(DISTINCT ?s) AS ?a) WHERE { ${where(f)} } }`;
}

/**
 * The total and the numbers of the first `limit` monuments. Their facts come from `shortQuery`: repeating the filters
 * inside the fact branches took up to 28 s for words with construction years.
 */
export function searchQuery(f: Filters, limit: number): string {
  const page = `SELECT ("nr" AS ?k) (?nr AS ?a) WHERE { { SELECT DISTINCT ?nr WHERE { ${where(f)} ?s ceo:rijksmonumentnummer ?nr } ORDER BY xsd:integer(?nr) LIMIT ${limit} } }`;
  return `${PREFIXES} SELECT ?k ?a ?b WHERE { ${totalBranch(f)}${architectsBranch(f, "?b")} UNION { ${page} } } LIMIT 3000`;
}

const MAX_IN_BOX = 20_000;

/**
 * One point per monument inside the box `[minLon, minLat, maxLon, maxLat]`; the caller measures the distance. With an
 * architect filter ?b holds the matched names, "|" between them: the caller counts them within the radius.
 */
export function boxQuery(f: Filters, [w, s, e, n]: readonly [number, number, number, number]): string {
  const corners = [[w, s], [e, s], [e, n], [w, n], [w, s]].map(([x = 0, y = 0]) => `${x.toFixed(6)} ${y.toFixed(6)}`);
  const box = `"POLYGON((${corners.join(",")}))"^^geo:wktLiteral`;
  const matched = f.architect?.length ? ` (GROUP_CONCAT(DISTINCT STR(?actor); SEPARATOR="|") AS ?b)` : "";
  return (
    `${PREFIXES} SELECT ?nr (SAMPLE(STR(?pt)) AS ?a)${matched} WHERE { ${where(f)} ?s ceo:rijksmonumentnummer ?nr ; ceo:heeftGeometrie/geo:asWKT ?pt . ` +
    `FILTER(STRSTARTS(STR(?pt), "POINT")) FILTER(geof:sfWithin(?pt, ${box})) } GROUP BY ?nr LIMIT ${MAX_IN_BOX}`
  );
}

export type Per = "gemeente" | "provincie" | "functie" | "aard";

/** What binds the group value ?a, inside an OPTIONAL: a monument without one forms the group without ?a. */
const GROUPS: Record<Per, string> = {
  gemeente: `?s ${REL}/ceo:gemeentenaam ?a .`,
  provincie: `?s ${REL}/ceo:heeftProvincie ?a .`,
  // one group per name: "Boerderij (M)" and "Boerderij(M)" are two concepts for one function. The outer STR() is needed:
  // with a bare REPLACE() as key of a subquery, Virtuoso gives a row per monument and name for some filters
  functie: `?s ${FUNCTION} ?fn . ?fn skos:prefLabel ?l . BIND(STR(REPLACE(STR(?l), "\\\\s*\\\\([^)]*\\\\)\\\\s*$", "")) AS ?a)`,
  aard: "?s ceo:heeftMonumentAard/skos:prefLabel ?l . BIND(STR(?l) AS ?a)",
};

/**
 * Groups with their counts, the total, and how many monuments have no gemeente: one request. Groups are counted over
 * DISTINCT pairs: Virtuoso repeats groups otherwise. The filters stand in each branch: selecting the monuments once and
 * spreading them over the three fails nationally per function (HTTP 500, "Max row length is exceeded").
 */
export function countQuery(f: Filters, per: Per): string {
  const w = where(f);
  return (
    `${PREFIXES} SELECT ?k ?a ?n WHERE { ` +
    `{ SELECT ("rij" AS ?k) ?a (COUNT(DISTINCT ?s) AS ?n) WHERE { { SELECT DISTINCT ?s ?a WHERE { ${w} OPTIONAL { ${GROUPS[per]} } } } } GROUP BY ?a } ` +
    `UNION { SELECT ("totaal" AS ?k) (COUNT(DISTINCT ?s) AS ?n) WHERE { ${w} } } ` +
    `UNION { SELECT ("zonderGemeente" AS ?k) (COUNT(DISTINCT ?s) AS ?n) WHERE { ${w} FILTER NOT EXISTS { ?s ${REL}/ceo:gemeentenaam ?any } } }` +
    `${architectsBranch(f, "?n")} } LIMIT 3000`
  );
}
