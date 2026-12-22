/**
 * Fake CBS tables for the tool tests. Values are chosen so that sums and shares are easy to check by hand.
 */
import type { FakeCode, FakeTable, Obs } from "./fake.ts";

// ---------- 03759ned: population by sex, age, marital status, region ----------

const AGES: FakeCode[] = [{ id: "10000", title: "Totaal" }];
for (let a = 0; a <= 104; a++) AGES.push({ id: `a${a}`, title: `${a} jaar` });
AGES.push({ id: "a105", title: "105 jaar of ouder" });
// overlapping open-ended code next to the single years (03759ned has it): must never be summed into a band
AGES.push({ id: "p95", title: "95 jaar of ouder" });
const AGE_OF = new Map<string, number>();
for (let a = 0; a <= 105; a++) AGE_OF.set(`a${a}`, a);

/** Region weight; GM0001 is an abolished gemeente without values. */
const REGION: Record<string, number> = { NL01: 100, PV26: 10, PV29: 5, CR17: 7, GM0344: 4, GM0307: 3, GM0363: 8, GM0518: 6, GM1695: 1, GM1714: 2 };

/** Units per age code: one per single year, ×2 for 65+ in Noord-Beveland (an older gemeente); total = sum of singles. */
function ageUnits(region: string, age: string): number {
  const old = region === "GM1695" ? 2 : 1;
  if (age === "10000") return 65 + 41 * old; // 0..64 → 65, 65..104 + 105+ → 41 codes
  if (age === "p95") return 999;
  const a = AGE_OF.get(age) ?? 0;
  return a >= 65 ? old : 1;
}

/**
 * Units in years like 1988–2014 of the real table: no single years 95..104 / 105+ (null), only "95 jaar of ouder"
 * (the 11 codes it replaces). Here 2024 plays that part. 's-Gravenhage misses age 50 in 2025 (a missing cell).
 */
function units(region: string, age: string, period: string): number | null {
  if (period === "2024JJ00") {
    if (age === "p95") return 11 * (region === "GM1695" ? 2 : 1);
    if ((AGE_OF.get(age) ?? 0) >= 95) return null;
  }
  if (period === "2025JJ00" && region === "GM0518" && age === "a50") return null;
  return ageUnits(region, age);
}

export function bevValue(o: Obs): number | null {
  const r = REGION[o.RegioS as string];
  if (r === undefined) return null;
  const sex = o.Geslacht === "T001038" ? 2 : 1;
  const year = Number((o.Perioden as string).slice(0, 4)) - 2023;
  const bs = o.BurgerlijkeStaat === "T001019" ? 1 : 0;
  const u = units(o.RegioS as string, o.Leeftijd as string, o.Perioden as string);
  if (u === null) return null;
  const v = r * sex * u * year * bs;
  return o.Measure === "M000365" ? v + 0.5 : v;
}

export const BEVOLKING: FakeTable = {
  id: "03759ned",
  title: "Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio",
  backend: "v4",
  summary: "Bevolking op 1 januari",
  description:
    "<p>INHOUDSOPGAVE</p>\n1. Toelichting\n2. Definities\n\n1. TOELICHTING\nBevolking naar geslacht &amp; leeftijd. Zie <a href='https://www.cbs.nl/x'>CBS</a>.\n2. DEFINITIES EN VERKLARING VAN SYMBOLEN\nBevolking: alle ingezetenen.\n",
  dims: [
    { id: "BurgerlijkeStaat", kind: "Dimension", codes: [{ id: "T001019", title: "Totaal burgerlijke staat" }, { id: "1010", title: "Ongehuwd" }] },
    { id: "Geslacht", kind: "Dimension", codes: [{ id: "T001038", title: "Totaal mannen en vrouwen" }, { id: "3000", title: "Mannen" }, { id: "4000", title: "Vrouwen" }] },
    { id: "Leeftijd", kind: "Dimension", codes: AGES },
    {
      id: "RegioS",
      kind: "GeoDimension",
      title: "Regio's",
      // merged into Amersfoort: the herindeling below counts it only with this
      ended: [{ id: "GM0999", title: "Oud", description: "Opgeheven per 01-01-2026, overgegaan naar:\r\n- Amersfoort (GM0307),\r\n" }],
      codes: [
        { id: "NL01", title: "Nederland", group: "NL" },
        { id: "PV26", title: "Utrecht (PV)", group: "PV" },
        { id: "PV29", title: "Zeeland (PV)", group: "PV" },
        { id: "CR17", title: "Utrecht (CR)", group: "CRPV26" },
        { id: "GM0344", title: "Utrecht (gemeente)", group: "GMPV26" },
        { id: "GM0307", title: "Amersfoort", group: "GMPV26", description: "Gemeentelijke herindeling per 01-01-2026, ontvangen van:\r\n- Amersfoort (GM0307),\r\n- Oud (GM0999),\r\n" },
        { id: "GM0363", title: "Amsterdam", group: "GMPV27" },
        { id: "GM0518", title: "'s-Gravenhage (gemeente)", group: "GMPV28" },
        { id: "GM1695", title: "Noord-Beveland", group: "GMPV29" },
        { id: "GM1714", title: "Sluis", group: "GMPV29" },
        // abolished gemeente named like the provincie, as GM0877 Zeeland in the real table
        { id: "GM0001", title: "Zeeland", group: "GMPV29", description: "Opgeheven per 01-01-1994, overgegaan naar:\r\n- Landerd (GM1685)" },
      ],
      groups: [
        { id: "NL", title: "Nederland" },
        { id: "PV", title: "Provincies" },
        { id: "CRPV", title: "COROP gebieden per provincie" },
        { id: "CRPV26", title: "Utrecht (PV)", parent: "CRPV" },
        { id: "GMPV", title: "Gemeenten per provincie" },
        { id: "GMPV26", title: "Utrecht (PV)", parent: "GMPV" },
        { id: "GMPV27", title: "Noord-Holland (PV)", parent: "GMPV" },
        { id: "GMPV28", title: "Zuid-Holland (PV)", parent: "GMPV" },
        { id: "GMPV29", title: "Zeeland (PV)", parent: "GMPV" },
      ],
    },
    {
      id: "Perioden",
      kind: "TimeDimension",
      codes: [
        { id: "2024JJ00", title: "2024", status: "Definitief" },
        { id: "2025JJ00", title: "2025", status: "Definitief" },
        { id: "2026JJ00", title: "2026", status: "Voorlopig" },
      ],
    },
  ],
  measures: [
    { id: "M000352", title: "Bevolking op 1 januari" },
    { id: "M000365", title: "Gemiddelde bevolking", type: "Double" },
  ],
  value: bevValue,
};

// ---------- 85458NED: herkomst ----------

const HERKOMST_W: Record<string, number> = { T001040: 100, "1012600": 40, "2012605": 60, H007933: 15, H008859: 45, H008766: 5 };
const HERKOMST_R: Record<string, number> = { NL01: 100, GM0599: 7, GM0363: 9 };

export const HERKOMST: FakeTable = {
  id: "85458NED",
  title: "Bevolking; herkomstland, geboorteland, leeftijd, regio, 1 januari",
  backend: "v4",
  dims: [
    { id: "Geboorteland", kind: "Dimension", codes: [{ id: "T001638", title: "Totaal" }, { id: "G1", title: "Nederland" }, { id: "G2", title: "Buitenland" }] },
    { id: "Geslacht", kind: "Dimension", codes: [{ id: "T001038", title: "Totaal mannen en vrouwen" }, { id: "3000", title: "Mannen" }, { id: "4000", title: "Vrouwen" }] },
    { id: "Leeftijd", kind: "Dimension", codes: [{ id: "10000", title: "Totaal" }, { id: "70100", title: "0 tot 5 jaar" }] },
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: [
        { id: "NL01", title: "Nederland" },
        { id: "GM0599", title: "Rotterdam" },
        { id: "GM0363", title: "Amsterdam" },
      ],
    },
    {
      id: "Herkomstland",
      kind: "Dimension",
      codes: [
        { id: "T001040", title: "Totaal" },
        { id: "1012600", title: "Nederland", group: "1" },
        { id: "2012605", title: "Buiten Nederland", group: "1" },
        { id: "H007933", title: "Europa (exclusief Nederland)", group: "1" },
        { id: "H008859", title: "Buiten Europa", group: "1" },
        { id: "H008766", title: "Turkije", group: "3" },
      ],
      groups: [
        { id: "1", title: "Totalen" },
        { id: "3", title: "Buiten Europa: 5 grote groepen" },
      ],
    },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2026JJ00", title: "2026" }] },
  ],
  measures: [{ id: "M000352", title: "Bevolking" }],
  value(o) {
    const w = (HERKOMST_W[o.Herkomstland as string] ?? 0) * (HERKOMST_R[o.RegioS as string] ?? 0);
    const g = o.Geboorteland === "T001638" ? 1 : 0.5;
    const s = o.Geslacht === "T001038" ? 1 : 0.5;
    const l = o.Leeftijd === "10000" ? 1 : 0.1;
    return w * g * s * l;
  },
};

// ---------- 37259ned: population change ----------

const ONTW: [string, string, string | undefined, number][] = [
  ["M000352", "Bevolking op 1 januari", undefined, 900_000],
  ["M000167", "Immigratie", "Vestiging in de gemeente", 30_000],
  ["M000168", "Emigratie inclusief administratieve c...", "Vertrek uit de gemeente", 20_000],
  ["M003485_1", "Uit andere gemeente", "Vestiging in de gemeente", 40_000],
  ["M003485_2", "Naar andere gemeente", "Vertrek uit de gemeente", 45_000],
  ["M004453", "Vestigingsoverschot inclusief correcties", undefined, 5_000],
  ["D000128_2", "Levend geboren kinderen", "Levend geboren kinderen", 10_000],
  ["M000134_2", "Overledenen", "Overledenen", 6_000],
  ["M000315", "Geboorteoverschot", undefined, 4_000],
  ["M000101_2", "Bevolkingsgroei", undefined, 9_000],
  ["M000101_3", "Bevolkingsgroei, relatief", undefined, 10],
];
const ONTW_BASE = new Map(ONTW.map(([id, , , v]) => [id, v]));

export const ONTWIKKELING: FakeTable = {
  id: "37259ned",
  title: "Bevolkingsontwikkeling; levend geborenen, overledenen en migratie per regio",
  backend: "v4",
  dims: [
    { id: "Geslacht", kind: "Dimension", codes: [{ id: "T001038", title: "Mannen en vrouwen" }, { id: "3000", title: "Mannen" }, { id: "4000", title: "Vrouwen" }] },
    { id: "RegioS", kind: "GeoDimension", codes: [{ id: "NL01", title: "Nederland" }, { id: "GM0363", title: "Amsterdam" }] },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2023JJ00", title: "2023" }, { id: "2024JJ00", title: "2024" }] },
  ],
  measures: ONTW.map(([id, title, group]) => ({ id, title, ...(group ? { group } : {}) })),
  value(o) {
    // a missing observation: Amsterdam's 2023 emigration
    if (o.RegioS === "GM0363" && o.Perioden === "2023JJ00" && o.Measure === "M000168") return null;
    const r = o.RegioS === "NL01" ? 10 : 1;
    const s = o.Geslacht === "T001038" ? 1 : 0.5;
    const y = o.Perioden === "2024JJ00" ? 1000 : 0;
    return ((ONTW_BASE.get(o.Measure as string) ?? 0) + y) * r * s;
  },
};

// ---------- 85468NED / 85451NED: immigration by country of birth / nationality ----------

function immiTable(id: string, dim: "Geboorteland" | "Nationaliteit", title: string): FakeTable {
  return {
    id,
    title,
    backend: "v4",
    dims: [
      { id: "Geslacht", kind: "Dimension", codes: [{ id: "T001038", title: "Totaal mannen en vrouwen" }, { id: "3000", title: "Mannen" }, { id: "4000", title: "Vrouwen" }] },
      { id: "Leeftijd", kind: "Dimension", codes: [{ id: "10000", title: "Totaal" }, { id: "51300", title: "0 tot 20 jaar" }] },
      {
        id: dim,
        kind: "Dimension",
        codes: [
          { id: "T001175", title: "Totaal" },
          { id: "G008691", title: "Nederland", group: "1" },
          { id: "G008806", title: "Totaal buiten Nederland", group: "1" },
          { id: "G2", title: "Afrika", group: "2" },
          { id: "G3", title: "Afrika (exclusief Marokko)", group: "2" },
          { id: "G4", title: "Marokko", group: "3" },
          { id: "G5", title: "Syrië", group: "3" },
          // starts with "Nederland" but is a country, not the top-level total
          { id: "G6", title: "Nederlands-Nieuw-Guinea", group: "3" },
        ],
      },
      { id: "RegioS", kind: "GeoDimension", codes: [{ id: "NL01", title: "Nederland" }, { id: "GM0363", title: "Amsterdam" }] },
      { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2023JJ00", title: "2023" }, { id: "2024JJ00", title: "2024" }] },
    ],
    measures: [
      { id: "M000167", title: "Immigratie" },
      { id: "M000168", title: "Emigratie inclusief administratieve c..." },
      { id: "M000244", title: "Migratiesaldo inclusief administratie..." },
      { id: "M000100", title: "Administratieve opnemingen" },
    ],
    value(o) {
      const c = { T001175: 1000, G008691: 100, G008806: 900, G2: 50, G3: 30, G4: 20, G5: 80 }[o[dim] as string] ?? 0;
      const m = { M000167: 3, M000168: 2, M000244: 1, M000100: 0.1 }[o.Measure as string] ?? 0;
      const r = o.RegioS === "NL01" ? 10 : 1;
      return c * m * r;
    },
  };
}

export const IMMI = immiTable("85468NED", "Geboorteland", "Immigratie en emigratie; geslacht, leeftijd, geboorteland, regio");
export const IMMI_NAT = immiTable("85451NED", "Nationaliteit", "Immi- en emigratie; geslacht, leeftijd, nationaliteit, regio");

// ---------- Kerncijfers wijken en buurten 2026 / 2025 ----------

const WB_CODES: FakeCode[] = [
  { id: "NL00", title: "Nederland" },
  { id: "GM0363", title: "Amsterdam" },
  { id: "WK0363AB", title: "Jordaan" },
  { id: "BU0363AB01", title: "Jordaan-Noord" },
  { id: "WK036301", title: "Binnenstad" },
  { id: "GM0344", title: "Utrecht" },
  { id: "WK034401", title: "Binnenstad" },
  { id: "BU03440532", title: "Wilhelminapark en omgeving" },
  { id: "BU03441041", title: "Rijnenburg" },
];
const INWONERS: Record<string, number> = {
  NL00: 18_000_000,
  GM0363: 940_000,
  WK0363AB: 19_355,
  BU0363AB01: 9_000,
  WK036301: 1_000,
  GM0344: 378_000,
  WK034401: 17_000,
  BU03440532: 2_000,
  BU03441041: 50,
};
const WOZ: Record<string, number> = { WK0363AB: 556, BU0363AB01: 600, WK036301: 700, WK034401: 500, BU03440532: 1136, BU03441041: 1093 };
const INKOMEN: Record<string, number> = { WK0363AB: 45.8, BU0363AB01: 47, WK034401: 40 };
const GEMEENTE: Record<string, string> = { NL00: "Nederland", GM0363: "Amsterdam", WK0363AB: "Amsterdam", BU0363AB01: "Amsterdam", WK036301: "Amsterdam" };

const WB_DIM = { id: "WijkenEnBuurten", kind: "GeoDetailDimension" as const, codes: WB_CODES };

export const KWB_2026: FakeTable = {
  id: "86358NED",
  title: "Kerncijfers wijken en buurten 2026",
  backend: "v4",
  dims: [WB_DIM],
  measures: [
    { id: "GM000C", title: "Gemeentenaam", group: "Regioaanduiding", type: "String", unit: "naam" },
    { id: "T001036", title: "Aantal inwoners", group: "Bevolking" },
    // defined, but no values yet in the newest table
    { id: "M001642", title: "Gemiddelde WOZ-waarde van woningen", group: "Wonen en vastgoed", unit: "x 1 000 euro" },
  ],
  value(o) {
    const c = o.WijkenEnBuurten as string;
    if (o.Measure === "GM000C") return GEMEENTE[c] ?? "Utrecht";
    if (o.Measure === "T001036") return INWONERS[c] ?? null;
    return null;
  },
};

export const KWB_2025: FakeTable = {
  id: "86165NED",
  title: "Kerncijfers wijken en buurten 2025",
  backend: "v4",
  dims: [WB_DIM],
  measures: [
    { id: "T001036", title: "Aantal inwoners", group: "Bevolking" },
    { id: "M001642", title: "Gemiddelde WOZ-waarde van woningen", group: "Wonen en vastgoed", unit: "x 1 000 euro" },
    { id: "M000224", title: "Gemiddeld inkomen per inwoner", group: "Inkomen", unit: "x 1 000 euro" },
  ],
  value(o) {
    const c = o.WijkenEnBuurten as string;
    if (o.Measure === "T001036") return (INWONERS[c] ?? 0) - 5;
    if (o.Measure === "M001642") return WOZ[c] ?? null;
    return INKOMEN[c] ?? null;
  },
};

// ---------- Gebieden in Nederland ----------

export const GEBIEDEN_ROWS: Record<string, Record<string, string | number>> = {
  GM0344: { PV0001: "PV26", PV0002: "Utrecht", VR0001: "VR09", VR0002: "Utrecht", GG0001: "GG2514", GG0002: "GGD Regio Utrecht", INW: 378_000 },
  GM0307: { PV0001: "PV26", PV0002: "Utrecht", VR0001: "VR09", VR0002: "Utrecht", GG0001: "GG2514", GG0002: "GGD Regio Utrecht", INW: 160_000 },
  GM0363: { PV0001: "PV27", PV0002: "Noord-Holland", VR0001: "VR13", VR0002: "Amsterdam-Amstelland", GG0001: "GG3406", GG0002: "GGD Amsterdam", INW: 940_000 },
  GM0362: { PV0001: "PV27", PV0002: "Noord-Holland", VR0001: "VR13", VR0002: "Amsterdam-Amstelland", GG0001: "GG3406", GG0002: "GGD Amsterdam", INW: 95_000 },
};

/** 2025: GM0999 (Oud) still exists in VR09 Utrecht; merged into Amersfoort on 1 January 2026. */
const GEBIEDEN_ROWS_2025: Record<string, Record<string, string | number>> = {
  ...GEBIEDEN_ROWS,
  GM0999: { PV0001: "PV26", PV0002: "Utrecht", VR0001: "VR09", VR0002: "Utrecht", GG0001: "GG2514", GG0002: "GGD Regio Utrecht", INW: 5_000 },
  // in GGD Regio Utrecht in 2025, GGD Amsterdam in 2026 (a move between regions, as Leerdam and Zederik in 2019)
  GM0362: { ...(GEBIEDEN_ROWS.GM0362 as Record<string, string | number>), GG0001: "GG2514", GG0002: "GGD Regio Utrecht" },
};

export function gebiedenTable(id: string, year: string, rows = GEBIEDEN_ROWS, extra: readonly { id: string; title: string }[] = []): FakeTable {
  return {
    id,
    title: `Gebieden in Nederland ${year}`,
    backend: "v4",
    dims: [
      {
        id: "RegioS",
        kind: "GeoDimension",
        // the real 2026 table has groups too: its code list costs a RegioSGroups request
        groups: [{ id: "GM", title: "Gemeenten" }],
        codes: [
          { id: "GM0344", title: "Utrecht (gemeente)" },
          { id: "GM0307", title: "Amersfoort" },
          { id: "GM0363", title: "Amsterdam" },
          { id: "GM0362", title: "Amstelveen" },
          ...(rows.GM0999 ? [{ id: "GM0999", title: "Oud" }] : []),
          ...extra,
        ],
      },
    ],
    measures: [
      { id: "GM000C_1", title: "Naam", group: "Codes en namen van gemeenten", type: "String" },
      { id: "PV0001", title: "Code", group: "Provincies", type: "String" },
      { id: "PV0002", title: "Naam", group: "Provincies", type: "String" },
      { id: "VR0001", title: "Code", group: "Veiligheidsregio's", type: "String" },
      { id: "VR0002", title: "Naam", group: "Veiligheidsregio's", type: "String" },
      { id: "GG0001", title: "Code", group: "GGD-regio's", type: "String" },
      { id: "GG0002", title: "Naam", group: "GGD-regio's", type: "String" },
      { id: "AM0001", title: "Code", group: "Arbeidsmarktregio's", type: "String" },
      { id: "AM0002", title: "Naam", group: "Arbeidsmarktregio's", type: "String" },
      { id: "INW", title: "Inwonertal", group: "Statistische gegevens" },
    ],
    value(o) {
      const row = rows[o.RegioS as string] ?? {};
      if (o.Measure === "GM000C_1") return "x";
      // only the current tables have arbeidsmarktregio's (the old ones list RPA-gebieden instead)
      if (o.Measure === "AM0001") return row.PV0001 === "PV26" ? "AM22" : "AM24";
      if (o.Measure === "AM0002") return row.PV0001 === "PV26" ? "Utrecht" : "Amsterdam";
      return row[o.Measure as string] ?? null;
    },
  };
}

export const GEBIEDEN_2026 = gebiedenTable("86247NED", "2026");
export const GEBIEDEN_2025 = gebiedenTable("86059NED", "2025", GEBIEDEN_ROWS_2025);
/** An early release titled with a future year: never picked as "the latest". */
export const GEBIEDEN_FUTURE = gebiedenTable("99999NED", "2099");

/**
 * Old "Gebieden in Nederland" (1996-2012): codes bare and padded ("0344", "26"), no region names beyond the gemeente's,
 * and the v4 twin (2003-2012; 1996 has none) lists its metadata but answers 404 on Observations.
 */
const OLD_ROWS: Record<string, Record<string, string | number>> = {
  "0344": { PV0001: "26", PV0002: "Utrecht", CR0001: "21", CR0002: "Utrecht", VR0001: "9", VR0002: "Utrecht", INW: "  270000" },
  "0307": { PV0001: "26", PV0002: "Utrecht", CR0001: "21", CR0002: "Utrecht", VR0001: "9", VR0002: "Utrecht", INW: "  130000" },
  "0363": { PV0001: "27", PV0002: "Noord-Holland", CR0001: "23", CR0002: "Groot-Amsterdam", VR0001: "13", VR0002: "Amsterdam-Amstelland", INW: "  730000" },
};

function oldGebiedenTable(id: string, year: string, dim: "RegioS" | "Gemeenten", backend: "v4" | "v3", rows = OLD_ROWS): FakeTable {
  return {
    id,
    title: `Gebieden in Nederland ${year}`,
    backend,
    ...(backend === "v4" ? { observationsStatus: 404 } : {}),
    dims: [
      {
        id: dim,
        // the real old tables type it a plain Dimension, with groups
        kind: "Dimension",
        groups: [{ id: "GM", title: "Gemeenten" }],
        codes: [
          { id: "0344", title: "Utrecht" },
          { id: "0307", title: "Amersfoort" },
          { id: "0363", title: "Amsterdam" },
        ],
      },
    ],
    measures: [
      { id: "Naam_1", title: "Naam", group: "Codes en namen van gemeenten", type: "String" },
      { id: "Code_2", title: "Code", group: "Provincies", type: "String" },
      { id: "Naam_3", title: "Naam", group: "Provincies", type: "String" },
      { id: "Code_4", title: "Code", group: "COROP-gebieden", type: "String" },
      { id: "Naam_5", title: "Naam", group: "COROP-gebieden", type: "String" },
      { id: "Inwonertal_6", title: "Inwonertal", group: "Statistische gegevens", type: "String" },
      { id: "Code_7", title: "Code", group: "Veiligheidsregio's", type: "String" },
      { id: "Naam_8", title: "Naam", group: "Veiligheidsregio's", type: "String" },
    ],
    value(o) {
      const row = rows[o[dim] as string] ?? {};
      const key = { Naam_1: "NAAM", Code_2: "PV0001", Naam_3: "PV0002", Code_4: "CR0001", Naam_5: "CR0002", Code_7: "VR0001", Naam_8: "VR0002", Inwonertal_6: "INW" }[o.Measure as string] ?? "";
      if (key === "NAAM") return (OLD_NAMES[o[dim] as string] ?? "").padEnd(20);
      return row[key] ?? null;
    },
  };
}

const OLD_NAMES: Record<string, string> = { "0344": "Utrecht", "0307": "Amersfoort", "0363": "Amsterdam" };

/** 2012: a v4 twin that answers 404 on Observations, dimension RegioS. */
export const GEBIEDEN_2012 = oldGebiedenTable("81498NED", "2012", "RegioS", "v4");
/** 2010: a v4 twin as 2012. */
/** 2010 numbered Amsterdam's veiligheidsregio 14, not 13: VR14 exists in 2010 only, VR13 in 2012 and later. */
const OLD_ROWS_2010: typeof OLD_ROWS = { ...OLD_ROWS, "0363": { ...(OLD_ROWS["0363"] as Record<string, string>), VR0001: "14", VR0002: "Amsterdam-Noord" } };
export const GEBIEDEN_2010 = oldGebiedenTable("80000NED", "2010", "RegioS", "v4", OLD_ROWS_2010);
/** 2002: the same, but the dimension is called Gemeenten. */
export const GEBIEDEN_2002 = oldGebiedenTable("60049GIN", "2002", "Gemeenten", "v4");
/** 1996: no v4 twin at all. */
export const GEBIEDEN_1996 = oldGebiedenTable("GIR96", "1996", "Gemeenten", "v3");

// ---------- v3: a dataderden table and a table where v4 lags v3 ----------

export const POLITIE: FakeTable = {
  id: "47013NED",
  title: "Geregistreerde misdrijven en aangiften; soort misdrijf, gemeente 2026",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", codes: [{ id: "0.0.0", title: "Totaal misdrijven" }, { id: "1.1.1", title: "1.1.1 Diefstal/inbraak woning" }] },
    { id: "RegioS", kind: "GeoDimension", codes: [{ id: "NL01", title: "Nederland" }, { id: "GM0363", title: "Amsterdam" }, { id: "GM0344", title: "Utrecht" }] },
    {
      id: "Perioden",
      kind: "TimeDimension",
      codes: [
        { id: "2025MM01", title: "2025 januari" },
        { id: "2025MM02", title: "2025 februari" },
        { id: "2025JJ00", title: "2025", status: "Voorlopig" },
      ],
    },
  ],
  measures: [
    { id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" },
    { id: "Aangiften_2", title: "Aangiften" },
  ],
  value(o) {
    const r = { NL01: 1000, GM0363: 100, GM0344: 50 }[o.RegioS as string] ?? 0;
    const s = o.SoortMisdrijf === "0.0.0" ? 10 : 1;
    const p = (o.Perioden as string).endsWith("JJ00") ? 12 : 1;
    return r * s * p * (o.Measure === "Aangiften_2" ? 0.5 : 1);
  },
  capAt: 4,
};

export const LAGGING: FakeTable = {
  id: "85322NED",
  title: "Slachtofferschap traditionele criminaliteit; regio",
  backend: "lag",
  dims: [
    { id: "Marges", kind: "Dimension", codes: [{ id: "MW00000", title: "Waarde" }, { id: "MOG0095", title: "Ondergrens 95%-interval" }] },
    { id: "RegioS", kind: "GeoDimension", codes: [{ id: "NL01", title: "Nederland" }] },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2021JJ00", title: "2021" }, { id: "2023JJ00", title: "2023" }, { id: "2025JJ00", title: "2025" }] },
  ],
  measures: [{ id: "TotaalSlachtoffers_1", title: "Totaal slachtoffers", unit: "%" }],
  value: (o) => (o.Marges === "MW00000" ? 15 : 14),
};

/** An English table and a discontinued one, for search. */
export const ENGLISH: FakeTable = {
  id: "85510ENG",
  title: "Population; sex, age and nationality, 1 January",
  backend: "v3",
  lang: "en",
  status: "Regular",
  dims: [{ id: "Periods", kind: "TimeDimension", codes: [{ id: "2026JJ00", title: "2026" }] }],
  measures: [{ id: "Population_1", title: "Population" }],
};

export const DISCONTINUED: FakeTable = {
  id: "37296ned",
  title: "Bevolking; kerncijfers",
  backend: "v4",
  status: "Gediscontinueerd",
  modified: "2019-01-01",
  description: "Werkloosheid en bevolking, kerncijfers",
  dims: [{ id: "Perioden", kind: "TimeDimension", codes: [{ id: "2018JJ00", title: "2018" }] }],
  measures: [{ id: "M1", title: "Bevolking" }],
};

export const ARBEID: FakeTable = {
  id: "80590ned",
  title: "Arbeidsdeelname en kerncijfers per maand",
  backend: "v4",
  // the title doesn't mention werkloosheid: found through the description search
  description: "Werkloosheid en arbeidsdeelname per maand",
  dims: [{ id: "Perioden", kind: "TimeDimension", codes: [{ id: "2026MM10", title: "2026 oktober" }] }],
  measures: [{ id: "M2", title: "Werkloze beroepsbevolking" }],
};

// ---------- a count table per gemeente (perInhabitant) ----------

const BIJSTAND_R: Record<string, number> = { NL01: 2000, GM0344: 100, GM0307: 30, GM0363: 400, GM0518: 250, GM1695: 20, GM1714: 2 };

export const BIJSTAND: FakeTable = {
  id: "84000NED",
  title: "Personen met bijstand; regio",
  backend: "v4",
  dims: [
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: [
        { id: "NL01", title: "Nederland", group: "NL" },
        { id: "GM0344", title: "Utrecht (gemeente)", group: "GM" },
        { id: "GM0307", title: "Amersfoort", group: "GM" },
        { id: "GM0363", title: "Amsterdam", group: "GM" },
        { id: "GM0518", title: "'s-Gravenhage (gemeente)", group: "GM" },
        { id: "GM1695", title: "Noord-Beveland", group: "GM" },
        { id: "GM1714", title: "Sluis", group: "GM" },
        { id: "GM0001", title: "Zeeland", group: "GM" },
      ],
      groups: [
        { id: "NL", title: "Nederland" },
        { id: "GM", title: "Gemeenten" },
      ],
    },
    {
      id: "Perioden",
      kind: "TimeDimension",
      codes: [
        { id: "2025JJ00", title: "2025" },
        { id: "2026KW01", title: "2026 1e kwartaal" },
        // beyond 03759ned (2024–2026): the nearest population year
        { id: "2027JJ00", title: "2027" },
      ],
    },
  ],
  measures: [
    { id: "M1", title: "Personen met bijstand", unit: "aantal" },
    { id: "M2", title: "Bijstandsontvangers", unit: "%", type: "Double" },
    { id: "M3", title: "Uitkeringen", unit: "x 1 000", type: "Double" },
  ],
  value(o) {
    const r = BIJSTAND_R[o.RegioS as string];
    if (r === undefined) return null;
    return o.Measure === "M3" ? r / 1000 : o.Measure === "M2" ? 1.5 : r;
  },
};

// ---------- a count table per gemeente over two indelingen (aggregateTo) ----------

/** Per year (2025, 2026): Amstelveen's 2025 value is secret, Oud (GM0999) is gone in 2026. */
const MISDRIJF: Record<string, [number | null, number | null]> = {
  NL01: [9000, 9000],
  PV26: [135, 260],
  GM0344: [100, 200],
  GM0307: [30, 60],
  GM0999: [5, null],
  GM0363: [400, 800],
  GM0362: [null, 100],
};

export const MISDRIJVEN: FakeTable = {
  id: "85999NED",
  title: "Geregistreerde misdrijven; regio",
  backend: "v4",
  dims: [
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: [
        { id: "NL01", title: "Nederland" },
        { id: "PV26", title: "Utrecht (PV)" },
        { id: "GM0344", title: "Utrecht (gemeente)" },
        { id: "GM0307", title: "Amersfoort" },
        { id: "GM0999", title: "Oud", description: "Opgeheven per 1 januari 2026" },
        { id: "GM0363", title: "Amsterdam" },
        { id: "GM0362", title: "Amstelveen" },
      ],
    },
    {
      id: "Perioden",
      kind: "TimeDimension",
      codes: [
        // before the first loadable Gebieden in Nederland (1996): refused
        { id: "1995JJ00", title: "1995" },
        // 2012: the v3 tables
        { id: "2010JJ00", title: "2010" },
        { id: "2012JJ00", title: "2012" },
        { id: "2025JJ00", title: "2025" },
        { id: "2026JJ00", title: "2026" },
        // beyond the newest indeling (2026): the nearest one
        { id: "2027JJ00", title: "2027" },
      ],
    },
  ],
  measures: [
    { id: "M1", title: "Geregistreerde misdrijven", unit: "aantal" },
    { id: "M2", title: "Geregistreerde misdrijven per 1 000 inwoners", type: "Double" },
  ],
  value(o) {
    const v = MISDRIJF[o.RegioS as string]?.[o.Perioden === "2025JJ00" ? 0 : 1] ?? null;
    return o.Measure === "M2" && v !== null ? v / 10 : v;
  },
};

/** Without a time dimension: the year is in the title (and period), so the 2025 indeling applies. */
export const MISDRIJVEN_2025: FakeTable = {
  id: "85998NED",
  title: "Misdrijven per gemeente 2025",
  backend: "v4",
  period: "2025",
  dims: [MISDRIJVEN.dims[0] as FakeTable["dims"][number]],
  measures: [{ id: "M1", title: "Misdrijven", unit: "aantal" }],
  value(o) {
    return MISDRIJF[o.RegioS as string]?.[0] ?? null;
  },
};

/** Without a time dimension, titled 1996: the 1996 indeling (v3 only). */
export const MISDRIJVEN_1996: FakeTable = {
  ...MISDRIJVEN_2025,
  id: "85997NED",
  title: "Misdrijven per gemeente 1996",
  period: "1996",
};

/** 2010 per gemeente with a national total that is the sum of the gemeenten (aggregateTo must reproduce it). */
const MISDRIJF_2010: Record<string, number> = { NL01: 1000, GM0344: 100, GM0307: 50, GM0363: 850 };

export const MISDRIJVEN_2010: FakeTable = {
  id: "85996NED",
  title: "Misdrijven per gemeente 2010",
  backend: "v4",
  dims: [
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: [{ id: "NL01", title: "Nederland" }, ...["GM0344", "GM0307", "GM0363"].map((id) => ({ id, title: id }))],
    },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2010JJ00", title: "2010" }] },
  ],
  measures: [{ id: "M1", title: "Misdrijven", unit: "aantal" }],
  value(o) {
    return MISDRIJF_2010[o.RegioS as string] ?? null;
  },
};

export const ALL_TABLES: FakeTable[] = [
  BIJSTAND,
  MISDRIJVEN,
  MISDRIJVEN_2025,
  MISDRIJVEN_1996,
  MISDRIJVEN_2010,
  BEVOLKING,
  HERKOMST,
  ONTWIKKELING,
  IMMI,
  IMMI_NAT,
  KWB_2026,
  KWB_2025,
  GEBIEDEN_2026,
  GEBIEDEN_2025,
  GEBIEDEN_FUTURE,
  GEBIEDEN_2012,
  GEBIEDEN_2010,
  GEBIEDEN_2002,
  GEBIEDEN_1996,
  POLITIE,
  LAGGING,
  ENGLISH,
  DISCONTINUED,
  ARBEID,
];
