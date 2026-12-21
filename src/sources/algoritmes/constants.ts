/**
 * The closed value lists of the register's filters (OpenAPI `/api/openapi.json` enums and the facets of 2026-12-21).
 * Upstream matches them case-sensitively and exactly, so each is resolved here from what a person types.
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

/** `relatie_ministerie` keys (the ministry a non-ministry body relates to) with the ministry's name. */
export const MINISTRIES: readonly { key: string; label: string }[] = [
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

/** The `OrgType` enum (30 values; 14 occur in the register today). */
export const ORGANISATION_TYPES: readonly string[] = [
  "adviescollege",
  "agentschap",
  "brandweer",
  "caribisch_openbaar_lichaam",
  "gemeenschappelijke_regeling",
  "gemeente",
  "grensoverschrijdend_gemeenschappelijke_regeling",
  "grensoverschrijdend_regionaal_samenwerkingsorgaan",
  "hoog_college_van_staat",
  "inspectie",
  "interdepartementale_commissie",
  "kabinet_van_de_koning",
  "koepelorganisatie",
  "ministerie",
  "omgevingsdienst",
  "openbaar_lichaam_voor_beroep_en_bedrijf",
  "organisatie_met_overheidsbemoeienis",
  "organisatieonderdeel",
  "politie",
  "provinciale_rekenkamer",
  "provincie",
  "regionaal_samenwerkingsverband",
  "rechtspraak",
  "regionaal_samenwerkingsorgaan",
  "veiligheidsregio",
  "waterschap",
  "ggdregio",
  "zelfstandig_bestuursorgaan",
  "overig",
  "nationaal_overig",
];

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

export const GROUP_VALUES = ["organisatietype", "organisatie", "ministerie", "categorie", "status", "publicatiecategorie", "impacttoets", "leverancier"] as const;
