/**
 * The closed value lists of the register's filters (OpenAPI `/api/openapi.json` enums and the facets of 2026-12-21).
 * Upstream matches them case-sensitively and exactly, so each is resolved here from what a person types. Categories,
 * ministries and types are not fixed upstream: a value missing here is looked up in the live facets before it is refused.
 */

export const STATUSES = ["In gebruik", "In ontwikkeling", "Buiten gebruik"] as const;
export const PUBLICATION_CATEGORIES = ["Impactvolle algoritmes", "Hoog-risico AI-systeem", "Overige algoritmes"] as const;

export const CATEGORIES: readonly string[] = [
  "Organisatie en bedrijfsvoering",
  "Openbare orde en veiligheid",
  "Sociale zekerheid",
  "Ruimte en infrastructuur",
  "Overheidsfinanciën",
  "Verkeer",
  "Natuur en milieu",
  "Economie",
  "Recht",
  "Wonen",
  "Zorg en gezondheid",
  "Werk",
  "Onderwijs en wetenschap",
  "Migratie en integratie",
  "Internationaal",
  "Cultuur en recreatie",
];

/** A `relatie_ministerie` key (the ministry a non-ministry body relates to) with the ministry's name. */
export interface Ministry {
  key: string;
  label: string;
}

export const MINISTRIES: readonly Ministry[] = [
  { key: "Justitie en Veiligheid", label: "Ministerie van Justitie en Veiligheid" },
  { key: "Economische Zaken", label: "Ministerie van Economische Zaken en Klimaat" },
  { key: "Sociale Zaken en Werkgelegenheid", label: "Ministerie van Sociale Zaken en Werkgelegenheid" },
  { key: "Binnenlandse Zaken en Koninkrijksrelaties", label: "Ministerie van Binnenlandse Zaken en Koninkrijksrelaties" },
  { key: "Financiën", label: "Ministerie van Financiën" },
  { key: "Onderwijs, Cultuur en Wetenschap", label: "Ministerie van Onderwijs, Cultuur en Wetenschap" },
  { key: "Volksgezondheid, Welzijn en Sport", label: "Ministerie van Volksgezondheid, Welzijn en Sport" },
  { key: "Infrastructuur en Waterstaat", label: "Ministerie van Infrastructuur en Waterstaat" },
  { key: "Volkshuisvesting en Ruimtelijke Ordening", label: "Ministerie van Volkshuisvesting en Ruimtelijke Ordening" },
  { key: "Landbouw, Visserij, Voedselzekerheid en Natuur", label: "Ministerie van Landbouw, Natuur en Voedselkwaliteit" },
  { key: "Asiel en Migratie", label: "Asiel en Migratie" },
  { key: "Economische Zaken en Klimaat", label: "Economische Zaken en Klimaat" },
];

/** The `ImpactAssessments` enum, as upstream spells it. */
export const IMPACT_ASSESSMENTS: readonly string[] = [
  "Data Protection Impact Assessment (DPIA)",
  "Impact Assessment Mensenrechten en Algoritmes (IAMA)",
  "Fundamental Rights Impact Assessment (FRIA)",
  "AI Impact Assessment (AIIA)",
  "Fundamentele Rechten en Algoritme Impact Assessment (FRAIA)",
  "De Ethische Data Assistant (DEDA)",
  "Utrecht Uthiek Assessment",
  "Toetsingskader Algemene Rekenkamer",
  "Z-Inspection",
  "De Ethische Bijsluiter",
  "Privacy Quickscan",
  "Pre-scan DPIA",
  "Business Impact Analyse (BIA)",
  "Ethische Impact Assessment (EIA)",
  "Inkoopeisen Cybersecurity Overheid Wizard (ICO Wizard)",
  "Information Risk Analysis Method (IRAM)",
  "Privacy checklist",
  "Quickscan ethiek",
  "Risicoclassificatie",
  "Overig",
  "Geen",
];

/**
 * The organisation types that occur in the register. The `OrgType` enum has 30 values; the others give 0 hits, and
 * `ggdregio` and `regionaal_samenwerkingsverband` a 500, so they are not offered.
 */
export const ORGANISATION_TYPES: readonly string[] = [
  "gemeente",
  "provincie",
  "waterschap",
  "ministerie",
  "agentschap",
  "zelfstandig_bestuursorgaan",
  "organisatieonderdeel",
  "organisatie_met_overheidsbemoeienis",
  "veiligheidsregio",
  "gemeenschappelijke_regeling",
  "politie",
  "inspectie",
  "adviescollege",
  "overig",
];

/** Types people name that the register files under `veiligheidsregio` (label "Regionaal samenwerkingsorgaan"). */
export const REGIONAL_TYPES: ReadonlySet<string> = new Set(["omgevingsdienst", "ggdregio", "ggd", "regionaal_samenwerkingsverband", "regionaal_samenwerkingsorgaan"]);
export const REGIONAL = "veiligheidsregio";

/**
 * Abbreviations people use → the register's name (as `words` normalises it), for bodies whose registered name does not
 * hold the abbreviation. "acm" would otherwise find nothing, and "ocw" the Inspectie van het Onderwijs (OCW).
 */
export const ABBREVIATIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  uwv: "uitvoeringsinstituut werknemersverzekeringen",
  svb: "sociale verzekeringsbank",
  duo: "dienst uitvoering onderwijs",
  rvo: "rijksdienst voor ondernemend nederland",
  rvig: "rijksdienst voor identiteitsgegevens",
  rvb: "rijksvastgoedbedrijf",
  rws: "rijkswaterstaat",
  acm: "autoriteit consument en markt",
  ap: "autoriteit persoonsgegevens",
  cbs: "centraal bureau voor de statistiek",
  cbr: "centraal bureau rijvaardigheidsbewijzen",
  cjib: "centraal justitieel incassobureau",
  coa: "centraal orgaan opvang asielzoekers",
  dji: "dienst justitiele inrichtingen",
  dnb: "de nederlandsche bank",
  knmi: "koninklijk nederlands meteorologisch instituut",
  kvk: "kamer van koophandel",
  ncsc: "nationaal cyber security centrum",
  nfi: "nederlands forensisch instituut",
  nipv: "nederlands instituut publieke veiligheid",
  rivm: "rijksinstituut voor volksgezondheid en milieu",
  igj: "inspectie gezondheidszorg en jeugd",
  az: "ministerie van algemene zaken",
  bz: "ministerie van buitenlandse zaken",
  bzk: "ministerie van binnenlandse zaken en koninkrijksrelaties",
  ez: "ministerie van economische zaken en klimaat",
  ezk: "ministerie van economische zaken en klimaat",
  ienw: "ministerie van infrastructuur en waterstaat",
  "i w": "ministerie van infrastructuur en waterstaat",
  jenv: "ministerie van justitie en veiligheid",
  "j v": "ministerie van justitie en veiligheid",
  lnv: "ministerie van landbouw natuur en voedselkwaliteit",
  lvvn: "ministerie van landbouw natuur en voedselkwaliteit",
  ocw: "ministerie van onderwijs cultuur en wetenschap",
  szw: "ministerie van sociale zaken en werkgelegenheid",
  vro: "ministerie van volkshuisvesting en ruimtelijke ordening",
  vws: "ministerie van volksgezondheid welzijn en sport",
}));

/** The grouping dimensions of the search tool → the facet each reads. */
export const GROUPS = {
  organisatietype: "organisationtype",
  organisatie: "organisation",
  ministerie: "relatie_ministerie",
  categorie: "category",
  status: "status",
  publicatiecategorie: "publicationcategory",
  impacttoets: "impact_assessment",
  leverancier: "provider",
} as const;

export type GroupBy = keyof typeof GROUPS;
export const GROUP_VALUES = Object.keys(GROUPS) as [GroupBy, ...GroupBy[]];
