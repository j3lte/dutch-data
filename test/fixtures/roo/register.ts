/**
 * A cut of the Register van Overheidsorganisaties in the shape of its answers (2026-12-22), with the register's own
 * codes and names (but so9999, which stands for a body registered after the seed). The people, their phone
 * numbers and e-mail addresses are invented: they must never come out of a tool or land in a cache file.
 */
const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";

function org(path: string, type: string, label: string) {
  return { label, type: `${DEF}${type}`, uri: `${ID}${path}` };
}

export const LIST = [
  org("gemeente/gm0153", "Gemeente", "gemeente Enschede"),
  org("gemeente/gm0344", "Gemeente", "gemeente Utrecht"),
  org("gemeente/gm0307", "Gemeente", "gemeente Amersfoort"),
  org("gemeente/gm0363", "Gemeente", "gemeente Amsterdam"),
  org("gemeente/gm0362", "Gemeente", "gemeente Amstelveen"),
  org("gemeente/gm0373", "Gemeente", "gemeente Bergen (NH)"),
  org("gemeente/gm0893", "Gemeente", "gemeente Bergen (LI)"),
  org("gemeente/gm0518", "Gemeente", "gemeente Den Haag"),
  org("gemeente/gm0402", "Gemeente", "gemeente Hilversum"),
  org("gemeente/gm1696", "Gemeente", "gemeente Wijdemeren"),
  org("gemeente/gm1842", "Gemeente", "gemeente Midden-Delfland"),
  org("gemeente/gm0390", "Gemeente", "gemeente 's-Graveland"),
  org("gemeente/gm0457", "Gemeente", "gemeente Weesp"),
  org("gemeente/gm1992", "Gemeente", "gemeente Voorne aan Zee"),
  org("gemeente/gm0501", "Gemeente", "gemeente Brielle"),
  org("gemeente/gm0530", "Gemeente", "gemeente Hellevoetsluis"),
  org("gemeente/gm0614", "Gemeente", "gemeente Westvoorne"),
  org("provincie/pv23", "Provincie", "provincie Overijssel"),
  org("provincie/pv26", "Provincie", "provincie Utrecht"),
  org("provincie/pv27", "Provincie", "provincie Noord-Holland"),
  org("waterschap/ws0372", "Waterschap", "Hoogheemraadschap van Delfland"),
  org("ministerie/mnre1034", "Ministerie", "ministerie van Binnenlandse Zaken en Koninkrijksrelaties"),
  org("ministerie/mnre1058", "Ministerie", "ministerie van Justitie en Veiligheid"),
  org("ministerie/mnre1182", "Ministerie", "ministerie van Klimaat en Groene Groei"),
  org("ministerie/mnre1040", "Ministerie", "ministerie van Economische Zaken"),
  org("ministerie/mnre1045", "Ministerie", "ministerie van Economische Zaken en Klimaat"),
  org("ministerie/mnre1150", "Ministerie", "ministerie van Landbouw, Natuur en Voedselkwaliteit"),
  org("ministerie/mnre1153", "Ministerie", "ministerie van Landbouw, Visserij, Voedselzekerheid en Natuur"),
  org("so/so0868", "Samenwerkingsorganisatie", "Duo+"),
  org("oorg/oorg10148", "Overheidsorganisatie", "Dienst Uitvoering Onderwijs"),
  org("oorg/oorg10102", "Overheidsorganisatie", "Nederlandse Voedsel- en Warenautoriteit"),
  org("oorg/oorg10123", "Overheidsorganisatie", "Rijksinstituut voor Volksgezondheid en Milieu"),
  org("oorg/oorg12368", "Overheidsorganisatie", "Directoraat-generaal Belastingdienst"),
  org("oorg/oorg10003", "Overheidsorganisatie", "Rijksdienst voor het Cultureel Erfgoed"),
  org("zbo/zb000117", "Zbo", "Uitvoeringsinstituut Werknemersverzekeringen"),
  org("so/so0697", "Samenwerkingsorganisatie", "Omgevingsdienst regio Utrecht"),
  // in no seed: a body registered after it was made
  org("so/so9999", "Samenwerkingsorganisatie", "Regeling Nieuwe Utrechtse Werken"),
];

/** Bodies with an active classification: `classificaties?actief=true`. */
const ACTIVE_CODES = ["gm0153", "gm0344", "gm0307", "gm0363", "gm0362", "gm0373", "gm0893", "gm0518", "gm0402", "gm1696", "gm1842", "gm1992", "pv23", "pv26", "pv27", "ws0372", "mnre1034", "mnre1045", "mnre1058", "mnre1153", "so0868", "oorg10148", "oorg10102", "oorg10123", "oorg12368", "zb000117"];

const WNT = new Set(["gm0153", "zb000117"]);

export const ACTIVE = LIST.filter((o) => ACTIVE_CODES.some((c) => o.uri.endsWith(`/${c}`))).map((o) => ({
  ...o,
  classificaties: [{ type: "Woo", startDatum: "2022-05-01" }, ...(WNT.has(o.uri.split("/").at(-1) ?? "") ? [{ type: "WNT-instelling" }] : [])],
}));

/** The register's own abbreviations of these bodies, as the seed keeps them. */
export const AFKORTINGEN: Readonly<Record<string, string>> = { zb000117: "UWV", oorg10148: "DUO", oorg10102: "NVWA", mnre1034: "BZK" };

/** Detail answers where they differ from the list entry. */
export const DETAILS: Record<string, Record<string, unknown>> = {
  gm0153: { ligtInProvincie: `${ID}provincie/pv23` },
  gm0390: { einddatum: "2001-12-31", ligtInProvincie: `${ID}provincie/pv27` },
  gm1696: { begindatum: "2002-01-01", einddatum: "2026-12-31" },
  gm0457: { einddatum: "2022-03-23" },
  mnre1182: { begindatum: "2024-07-02", einddatum: "2026-02-22", afkorting: "KGG" },
  so9999: { einddatum: "2026-01-31" },
};

export const PEOPLE = ["Pietje Verzonnen", "j.verzonnen@enschede.nl", "klaas.bedacht@enschede.nl", "kbedacht@enschede.nl", "Klaas Bedacht", "06-12345678", "Ingrid Fictief", "ingrid.fictief@enschede.nl", "Domeinhouder Denkbeeld"];

export const CONTACT = {
  contactformulieren: [{ label: "Omgevingsloket", taalcode: "nl-NL", url: "https://www.enschede.nl/contact" }],
  emailadressen: [
    { email: "j.verzonnen@enschede.nl", label: "algemeen" },
    { email: "klaas.bedacht@enschede.nl", label: "Klaas Bedacht" },
    { email: "kbedacht@enschede.nl", label: "Klaas Bedacht" },
    { email: "postbus20@enschede.nl", label: "algemeen" },
  ],
  internetadressen: [{ url: "https://www.enschede.nl", label: "algemeen" }],
  socialmedia: [{ gebruikersnaam: "Pietje Verzonnen", platform: "X", url: "https://x.com/verzonnen" }],
  telefoonnummers: [
    { label: "Pietje Verzonnen", nummer: "06-12345678" },
    { label: "algemeen", nummer: "14 053" },
  ],
};

export const ADRESSEN = [
  { adresType: "Postadres", postbus: "20", postcode: "7500 AA", woonplaats: "ENSCHEDE", terAttentieVan: "Pietje Verzonnen", toelichting: "t.a.v. Ingrid Fictief" },
  { adresType: "Woo-Adres", postbus: "99", postcode: "7500 ZZ", woonplaats: "Enschede", terAttentieVan: "Ingrid Fictief" },
  { adresType: "Bezoekadres", openbareRuimte: "Hengelosestraat", huisnummer: "51", postcode: "7514 AD", woonplaats: "ENSCHEDE", terAttentieVan: "Ingrid Fictief" },
];

export const BESCHRIJVING = {
  beschrijving: "De gemeenteraad is het hoogste bestuursorgaan. Vragen? Mail ingrid.fictief@enschede.nl of bel 06-12345678.",
  url: "https://www.enschede.nl/organisatie",
};

export const IDENTIFICATIE = {
  label: "Gemeente Enschede",
  kvkNummer: "08215195",
  oin: "00000001001589623000",
  organisatiecode: "gm0153",
  systeemId: "25100",
  uri: `${ID}gemeente/gm0153`,
  rsin: "001589623",
};

export const WOO = {
  label: "Gemeente Enschede",
  uri: `${ID}gemeente/gm0153`,
  wooInformatie: { overzichtUrl: "https://organisaties.overheid.nl/woo/25100/Gemeente_Enschede", url: "https://www.enschede.nl/woo-verzoek" },
  wooIndex: [
    { informatiecategorie: "Agenda’s en besluitenlijsten bestuurscolleges", url: "https://enschede.bestuurlijkeinformatie.nl/Calendar" },
    { informatiecategorie: "Raadsstukken", url: "https://enschede.bestuurlijkeinformatie.nl/Reports" },
  ],
  wooContactpersonen: [{ naam: "Ingrid Fictief", email: "ingrid.fictief@enschede.nl", telefoon: "06-12345678" }],
  wooVerzoek: { contactpersoon: "Pietje Verzonnen", email: "j.verzonnen@enschede.nl" },
};

export const REGELINGEN = [
  { label: "Centrumregeling Enschede – Losser", type: "", uri: "", contactpersoon: "Pietje Verzonnen" },
  { label: "Gemeenschappelijke regeling Omgevingsdienst Twente", bijbehorendRegionaalSamenwerkingsorgaan: { label: "Omgevingsdienst Twente", uri: `${ID}so/so0892` } },
];

export const CLASSIFICATIES = [
  { type: "WNT-instelling", startDatum: "2018-01-01", url: "https://www.topinkomens.nl" },
  { type: "Woo", startDatum: "2022-05-01" },
];

export const DOMEINEN = [
  { domein: "www.enschede.nl", gebruiksdoel: "Website", omschrijving: "beheer: Ingrid Fictief" },
  { domein: "twentemilieu.nl", gebruiksdoel: "Website" },
  { domein: "oud.enschede.nl", gebruiksdoel: "Doorverwijzing" },
];

export function byDomain(label: string, path: string, domein: string) {
  return { domein, gebruiksdoel: "Website", organisatie: { label, uri: `${ID}${path}` } };
}

export const REGISTRATIES = [{ naam: "enschede.nl", houder: "Domeinhouder Denkbeeld", registrar: "x" }];
