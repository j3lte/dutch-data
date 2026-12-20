/**
 * Fake Politie tables (dataderden "derden" backend of the CBS fake) and the CBS context tables politie uses:
 * 03759ned population, Kerncijfers wijken en buurten 2026/2025, Gebieden in Nederland 2026. Values are small and
 * easy to check by hand: a month is base × category factor × year factor (2024: 1, 2025: 2, 2026: 3); a JJ00 row is
 * 12 months.
 */
import type { FakeCode, FakeTable, Obs } from "../cbs/fake.ts";

// ---------- periods ----------

function months(y: number, from: number, to: number): FakeCode[] {
  const out: FakeCode[] = [];
  for (let m = from; m <= to; m++) out.push({ id: `${y}MM${String(m).padStart(2, "0")}`, title: `${y} maand ${m}` });
  return out;
}

/** 2024 + 2025 complete (months and JJ00), 2026 January–March. */
export const PERIODS_MONTHLY: FakeCode[] = [
  ...months(2024, 1, 12),
  { id: "2024JJ00", title: "2024" },
  ...months(2025, 1, 12),
  { id: "2025JJ00", title: "2025" },
  ...months(2026, 1, 3),
];
/** 47022NED: months only, one month behind. */
const PERIODS_WB_MONTHS: FakeCode[] = [...months(2024, 1, 12), ...months(2025, 1, 12), ...months(2026, 1, 2)];
const PERIODS_WB_YEARS: FakeCode[] = [
  { id: "2024JJ00", title: "2024" },
  { id: "2025JJ00", title: "2025" },
];

function yearFactor(per: string): number {
  return Number(per.slice(0, 4)) - 2023;
}

function periodMult(per: string): number {
  return per.endsWith("JJ00") ? 12 : 1;
}

// ---------- dimensions ----------

export const SOORT: FakeCode[] = [
  { id: "0.0.0", title: "Totaal misdrijven" },
  { id: "1.1.1", title: "1.1.1 Diefstal/inbraak woning" },
  { id: "1.2.3", title: "1.2.3 Diefstal van brom-, snor-, fietsen" },
  { id: "1.4.5", title: "1.4.5 Mishandeling" },
  { id: "1.4.6", title: "1.4.6 Straatroof" },
  { id: "3.9.1", title: "3.9.1 Fraude (overig)" },
  // a six-character code makes the fake pad the dimension to width 6, as on the real tables
  { id: "2.6.10", title: "2.6.10 Bestrijdingsmiddelen" },
];
const SOORT_FACTOR: Record<string, number> = { "0.0.0": 10, "1.1.1": 3, "1.2.3": 4, "1.4.5": 2, "1.4.6": 1, "3.9.1": 0, "2.6.10": 0 };

const OVERLAST: FakeCode[] = [
  { id: "0.0.0", title: "Totaal overlast" },
  { id: "E33", title: "Overlast door verward/overspannen persoon" },
  { id: "E35", title: "Overlast jeugd" },
  // the fake pads keys to the longest code, the real table pads every key to 6: a padded id forces width 6
  { id: "E38   ", title: "Overlast ivm alcohol/ drugs" },
];
const OVERLAST_FACTOR: Record<string, number> = { "0.0.0": 5, E33: 3, E35: 2, "E38   ": 0 };

export const REGIOS: FakeCode[] = [
  { id: "NL01", title: "Nederland" },
  { id: "LD03", title: "West-Nederland (LD)" },
  { id: "PV26", title: "Utrecht (PV)" },
  { id: "PV27", title: "Noord-Holland (PV)" },
  { id: "GM0344", title: "Utrecht (gemeente)" },
  { id: "GM0307", title: "Amersfoort" },
  { id: "GM0363", title: "Amsterdam" },
  { id: "GM0362", title: "Amstelveen" },
  { id: "GM0373", title: "Bergen (NH.)" },
  { id: "GM0893", title: "Bergen (L.)" },
  { id: "GM0998", title: "Buitenland" },
  { id: "RE03", title: "Midden-Nederland (RE)" },
  { id: "RE05", title: "Amsterdam (RE)" },
  // name resolution only (no values): RENKUM looks like an RE code, the provincie is called Fryslân, Alkmaar has a
  // wijk "Centrum" like Amsterdam
  { id: "GM0274", title: "Renkum" },
  { id: "PV21", title: "Fryslân (PV)" },
  { id: "GM0361", title: "Alkmaar" },
  // "Name (Gemeente)": Rijswijk is a gemeente in Zuid-Holland and a village wijk in Altena; Haren has wijken in the
  // gemeente Groningen and is a woonplaats elsewhere
  { id: "GM0603", title: "Rijswijk (ZH.)" },
  { id: "GM1959", title: "Altena" },
  { id: "GM0014", title: "Groningen (gemeente)" },
  { id: "PV20", title: "Groningen (PV)" },
  // place-name variants (issue #72): the gemeente is titled "'s-Gravenhage (gemeente)", next to the eenheid "Den Haag (RE)"
  { id: "RE06", title: "Den Haag (RE)" },
  { id: "GM0518", title: "'s-Gravenhage (gemeente)" },
  { id: "GM0796", title: "'s-Hertogenbosch" },
  { id: "GM0080", title: "Leeuwarden" },
];
/** Crimes per month for the total = base × 10. */
const REGIO_BASE: Record<string, number> = {
  NL01: 1000,
  LD03: 400,
  PV26: 100,
  PV27: 150,
  GM0344: 40,
  GM0307: 10,
  GM0363: 80,
  GM0362: 5,
  GM0373: 2,
  GM0893: 1,
  GM0998: 1,
  RE03: 120,
  RE05: 90,
};

const PLAATSEN: FakeCode[] = [
  { id: "WP1182", title: "Zwolle" },
  { id: "WP3047", title: "Bergen (NH)" },
  { id: "WP3165", title: "Utrecht" },
  { id: "WP3253", title: "Haren" },
  { id: "WP3512", title: "'s-Gravenhage" },
];
const PLAATS_BASE: Record<string, number> = { WP1182: 20, WP3047: 1, WP3165: 35 };

/** Wijken and buurten (2026 indeling); the GeoDetail entity is served by the politie fake with Municipality. */
export const WIJKBUURT: { id: string; title: string; gm: string }[] = [
  { id: "GM0363", title: "Amsterdam", gm: "GM0363" },
  { id: "WK0363AB", title: "Jordaan", gm: "GM0363" },
  { id: "BU0363AB01", title: "Jordaan-Noord", gm: "GM0363" },
  { id: "BU0363AB02", title: "Jordaan-Zuid", gm: "GM0363" },
  { id: "WK0363AE", title: "Burgwallen-Oude Zijde", gm: "GM0363" },
  { id: "BU0363AE02", title: "Kop Zeedijk", gm: "GM0363" },
  { id: "GM0344", title: "Utrecht", gm: "GM0344" },
  { id: "WK034401", title: "Binnenstad", gm: "GM0344" },
  { id: "BU03440001", title: "Domplein-Neude", gm: "GM0344" },
  // the same wijk name in two gemeenten
  { id: "WK036300", title: "Centrum", gm: "GM0363" },
  { id: "WK036100", title: "Centrum", gm: "GM0361" },
  // contains "Friesland": must not stand in for the provincie
  { id: "BU19400101", title: "Lemmer-Frieslandpark", gm: "GM1940" },
  // a village wijk named like another gemeente, with its same-named buurt (the real woonplaats table also has
  // WP3303 "Rijswijk (NB)", left out here so the exact wijk title is what matches)
  { id: "WK195907", title: "Rijswijk (NB)", gm: "GM1959" },
  { id: "BU19590701", title: "Rijswijk (NB)", gm: "GM1959" },
  { id: "BU19590791", title: "Buitengebied Rijswijk (NB)", gm: "GM1959" },
  { id: "WK001417", title: "Haren-West e.o.", gm: "GM0014" },
  { id: "BU00141700", title: "Haren-Centrum", gm: "GM0014" },
  { id: "WK001418", title: "Haren-Oost e.o.", gm: "GM0014" },
];
const WB_BASE: Record<string, number> = {
  GM0363: 80,
  WK0363AB: 6,
  BU0363AB01: 4,
  BU0363AB02: 2,
  WK0363AE: 9,
  BU0363AE02: 3,
  GM0344: 40,
  WK034401: 7,
  BU03440001: 5,
  WK036300: 5,
  WK036100: 2,
  WK195907: 1,
  BU19590701: 1,
};
const WB_CODES: FakeCode[] = WIJKBUURT.map((x) => ({ id: x.id, title: x.title }));

function crimeValue(base: Record<string, number>, geo: string) {
  return (o: Obs): number | string | null => {
    if (o.Measure === "Gemeentenaam_2") return "";
    if (o.Measure === "SoortRegio_3") return "";
    const b = base[o[geo] as string];
    if (b === undefined) return null;
    const f = SOORT_FACTOR[o.SoortMisdrijf as string] ?? 1;
    const v = b * f * yearFactor(o.Perioden as string) * periodMult(o.Perioden as string);
    if (o.Measure === "Aangiften_2") return Math.floor(v / 2);
    // internetaangiften are unknown (null, not 0) for Amersfoort
    if (o.Measure === "Internetaangiften_3") return o[geo] === "GM0307" ? null : Math.floor(v / 10);
    return v;
  };
}

// ---------- Politie tables ----------

export const T47013: FakeTable = {
  id: "47013NED",
  title: "Misdrijven en aangiften per gemeente",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", title: "Soort misdrijf", codes: SOORT },
    { id: "RegioS", kind: "GeoDimension", title: "Regio's", codes: REGIOS },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_MONTHLY },
  ],
  measures: [
    { id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" },
    { id: "Aangiften_2", title: "Aangiften" },
    { id: "Internetaangiften_3", title: "Internetaangiften" },
  ],
  value: crimeValue(REGIO_BASE, "RegioS"),
};

export const T47015: FakeTable = {
  id: "47015NED",
  title: "Misdrijven, soort misdrijf, plaats",
  backend: "derden",
  catalog: "Politie",
  // Plaatsen is a plain Dimension on the real table too
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", codes: SOORT },
    { id: "Plaatsen", kind: "Dimension", codes: PLAATSEN },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_MONTHLY },
  ],
  measures: [{ id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" }],
  value: crimeValue(PLAATS_BASE, "Plaatsen"),
};

const wbCrime = crimeValue(WB_BASE, "WijkenEnBuurten");

export const T47022: FakeTable = {
  id: "47022NED",
  title: "Misdrijven per wijk en buurt per maand",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", codes: SOORT },
    { id: "WijkenEnBuurten", kind: "GeoDetailDimension", title: "Wijken en buurten", codes: WB_CODES },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_WB_MONTHS },
  ],
  measures: [{ id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" }],
  value(o) {
    // February 2026 not delivered for Jordaan-Zuid: a 2026 sum covers January only
    if (o.WijkenEnBuurten === "BU0363AB02" && o.Perioden === "2026MM02" && o.Measure === "GeregistreerdeMisdrijven_1") return null;
    return wbCrime(o);
  },
  // every buurt × category × 26 months (~1 400 rows) is over this: exercises the ODataFeed fallback
  capAt: 500,
};

export const T47018: FakeTable = {
  id: "47018NED",
  title: "Misdrijven per wijk en buurt per jaar",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", codes: SOORT },
    { id: "WijkenEnBuurten", kind: "GeoDetailDimension", title: "Wijken en buurten", codes: WB_CODES },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_WB_YEARS },
  ],
  measures: [
    { id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" },
    { id: "Gemeentenaam_2", title: "Gemeentenaam", type: "String", group: "Regioaanduiding" },
    { id: "SoortRegio_3", title: "Soort regio", type: "String", group: "Regioaanduiding" },
  ],
  value: crimeValue(WB_BASE, "WijkenEnBuurten"),
};

function overlastValue(base: Record<string, number>, geo: string) {
  return (o: Obs): number | string | null => {
    if (o.Measure !== "GeregistreerdeOverlast_1") return "";
    const b = base[o[geo] as string];
    if (b === undefined) return null;
    return b * (OVERLAST_FACTOR[o.Overlast as string] ?? 1) * yearFactor(o.Perioden as string) * periodMult(o.Perioden as string);
  };
}

export const T47021: FakeTable = {
  id: "47021NED",
  title: "Geregistreerde overlast",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "Overlast", kind: "Dimension", codes: OVERLAST },
    { id: "RegioS", kind: "GeoDimension", codes: REGIOS },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_MONTHLY },
  ],
  measures: [{ id: "GeregistreerdeOverlast_1", title: "Geregistreerde overlast" }],
  value: overlastValue(REGIO_BASE, "RegioS"),
};

export const T47024: FakeTable = {
  id: "47024NED",
  title: "Geregistreerde overlast per buurt",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "Overlast", kind: "Dimension", codes: OVERLAST },
    { id: "WijkenEnBuurten", kind: "GeoDetailDimension", codes: WB_CODES },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_MONTHLY },
  ],
  measures: [
    { id: "GeregistreerdeOverlast_1", title: "Geregistreerde overlast" },
    { id: "Gemeentenaam_2", title: "Gemeentenaam", type: "String", group: "Regioaanduiding" },
  ],
  value: overlastValue(WB_BASE, "WijkenEnBuurten"),
};

const OPH_PERIODS: FakeCode[] = [{ id: "2023JJ00", title: "2023" }, { id: "2024JJ00", title: "2024" }, ...months(2025, 1, 6)];
const OPH_BASE: Record<string, number> = { "NL01  ": 1000, RE03: 120, RE05: 90 };

export const T47025: FakeTable = {
  id: "47025NED",
  title: "Misdrijven en aangiften per regio",
  backend: "derden",
  catalog: "Politie",
  dims: [
    { id: "SoortMisdrijf", kind: "Dimension", codes: SOORT },
    {
      id: "RegioS",
      kind: "GeoDimension",
      // padded id: forces the fake to pad RegioS to width 6, as the real table does
      codes: [{ id: "NL01  ", title: "Nederland" }, { id: "RE03", title: "Midden-Nederland (RE)" }, { id: "RE05", title: "Amsterdam (RE)" }],
    },
    { id: "Perioden", kind: "TimeDimension", codes: OPH_PERIODS },
  ],
  measures: [
    { id: "GeregistreerdeMisdrijven_1", title: "Geregistreerde misdrijven" },
    { id: "Ophelderingen_4", title: "Ophelderingen" },
    { id: "Ophelderingen_5", title: "Ophelderingen (%)", unit: "%", type: "Double" },
  ],
  value(o) {
    const b = OPH_BASE[o.RegioS as string];
    if (b === undefined) return null;
    const per = o.Perioden as string;
    const mis = b * (SOORT_FACTOR[o.SoortMisdrijf as string] ?? 1) * periodMult(per);
    // hidden by the police since October 2024: the 2025 months have no ophelderingen
    const hidden = per.startsWith("2025");
    if (o.Measure === "GeregistreerdeMisdrijven_1") return mis;
    if (o.Measure === "Ophelderingen_4") return hidden ? null : Math.round(mis / 4);
    return hidden ? null : 25;
  },
};

const RT_TOTAAL: Record<string, number> = { GM0344: 100, GM0307: 40, GM0363: 300, GM0362: 1 };
const RT_SHARE: Record<string, number> = { GM0344: 0.9, GM0307: 0.8, GM0363: 0.85, GM0362: 0.4 };

export const T47008: FakeTable = {
  id: "47008NED",
  title: "Reactietijd Prio 1-meldingen, gemeente",
  backend: "derden",
  catalog: "Politie",
  dims: [
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: [
        { id: "GM0344", title: "Utrecht (gemeente)" },
        { id: "GM0307", title: "Amersfoort" },
        { id: "GM0363", title: "Amsterdam" },
        { id: "GM0362", title: "Amstelveen" },
      ],
    },
    { id: "Perioden", kind: "TimeDimension", codes: PERIODS_MONTHLY },
  ],
  measures: [
    { id: "Reactietijd0Tot15MinutenRelatief_1", title: "Reactietijd 0 tot 15 minuten, relatief", unit: "%", type: "Double" },
    { id: "Totaal_2", title: "Totaal" },
    { id: "Reactietijd0Tot15Minuten_3", title: "Reactietijd 0  tot 15 minuten" },
  ],
  // monthly totals and shares alternate (odd months: 2t at share s, even months: t at s − 0.2), so a % over summed
  // months (recomputed from the buckets) differs from the mean of the monthly %; JJ00: 18t at s − 0.1
  value(o) {
    const t = RT_TOTAAL[o.RegioS as string];
    const s = RT_SHARE[o.RegioS as string];
    if (t === undefined || s === undefined) return null;
    const per = o.Perioden as string;
    const year = per.endsWith("JJ00");
    const odd = Number(per.slice(6)) % 2 === 1;
    const share = year ? s - 0.1 : odd ? s : s - 0.2;
    const tot = year ? 18 * t : odd ? 2 * t : t;
    if (o.Measure === "Totaal_2") return tot;
    if (o.Measure === "Reactietijd0Tot15Minuten_3") return Math.round(tot * share);
    return Math.round(1000 * share) / 10;
  },
};

export const POLITIE_TABLES: FakeTable[] = [T47013, T47015, T47022, T47018, T47021, T47024, T47025, T47008];

// ---------- CBS context ----------

const POP: Record<string, number> = {
  NL01: 18_000_000,
  LD03: 8_500_000,
  PV26: 1_400_000,
  PV27: 2_900_000,
  GM0344: 370_000,
  GM0307: 160_000,
  GM0363: 930_000,
  GM0362: 95_000,
  GM0373: 30_000,
  GM0893: 13_000,
};

export const BEVOLKING: FakeTable = {
  id: "03759ned",
  title: "Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio",
  backend: "v4",
  dims: [
    { id: "BurgerlijkeStaat", kind: "Dimension", codes: [{ id: "T001019", title: "Totaal burgerlijke staat" }] },
    { id: "Geslacht", kind: "Dimension", codes: [{ id: "T001038", title: "Totaal mannen en vrouwen" }] },
    { id: "Leeftijd", kind: "Dimension", codes: [{ id: "10000", title: "Totaal" }] },
    { id: "RegioS", kind: "GeoDimension", codes: Object.keys(POP).map((id) => ({ id, title: id })) },
    { id: "Perioden", kind: "TimeDimension", codes: [{ id: "2024JJ00", title: "2024" }, { id: "2025JJ00", title: "2025" }] },
  ],
  measures: [{ id: "M000352", title: "Bevolking op 1 januari" }],
  value(o) {
    const p = POP[o.RegioS as string];
    if (p === undefined) return null;
    // +1 000 per year after 2024
    return p + (Number((o.Perioden as string).slice(0, 4)) - 2024) * 1000;
  },
};

const KWB_INW: Record<string, number> = {
  WK0363AB: 19_355,
  BU0363AB01: 9_000,
  BU0363AB02: 300,
  WK0363AE: 4_000,
  BU0363AE02: 400,
  WK034401: 17_000,
  BU03440001: 2_000,
};

function kwb(id: string, year: string, missing: string[] = []): FakeTable {
  return {
    id,
    title: `Kerncijfers wijken en buurten ${year}`,
    backend: "v4",
    dims: [{ id: "WijkenEnBuurten", kind: "GeoDetailDimension", codes: WB_CODES.filter((c) => c.id !== "GM0363" && c.id !== "GM0344") }],
    measures: [{ id: "T001036", title: "Aantal inwoners", group: "Bevolking" }],
    value(o) {
      const c = o.WijkenEnBuurten as string;
      if (missing.includes(c)) return null;
      return KWB_INW[c] ?? null;
    },
  };
}
/** The newest table has no value for Domplein-Neude yet: taken from 2025. */
export const KWB_2026 = kwb("86358NED", "2026", ["BU03440001"]);
export const KWB_2025 = kwb("86165NED", "2025");

const REGIO_TITLE = new Map(REGIOS.map((r) => [r.id, r.title]));

const GEB: Record<string, Record<string, string>> = {
  GM0344: { PV0001: "PV26", PV0002: "Utrecht", LD0001: "LD03", LD0002: "West-Nederland", VR0001: "VR09", VR0002: "Utrecht", RE0001: "RE03", RE0002: "Midden-Nederland" },
  GM0307: { PV0001: "PV26", PV0002: "Utrecht", LD0001: "LD03", LD0002: "West-Nederland", VR0001: "VR09", VR0002: "Utrecht", RE0001: "RE03", RE0002: "Midden-Nederland" },
  GM0363: { PV0001: "PV27", PV0002: "Noord-Holland", LD0001: "LD03", LD0002: "West-Nederland", VR0001: "VR13", VR0002: "Amsterdam-Amstelland", RE0001: "RE05", RE0002: "Amsterdam" },
  GM0362: { PV0001: "PV27", PV0002: "Noord-Holland", LD0001: "LD03", LD0002: "West-Nederland", VR0001: "VR13", VR0002: "Amsterdam-Amstelland", RE0001: "RE05", RE0002: "Amsterdam" },
  GM0373: { PV0001: "PV27", PV0002: "Noord-Holland", LD0001: "LD03", LD0002: "West-Nederland", VR0001: "VR10", VR0002: "Noord-Holland Noord", RE0001: "RE04", RE0002: "Noord-Holland" },
  GM0893: { PV0001: "PV31", PV0002: "Limburg", LD0001: "LD04", LD0002: "Zuid-Nederland", VR0001: "VR23", VR0002: "Limburg-Noord", RE0001: "RE10", RE0002: "Limburg" },
};

export const GEBIEDEN: FakeTable = {
  id: "86247NED",
  title: "Gebieden in Nederland 2026",
  backend: "v4",
  dims: [
    {
      id: "RegioS",
      kind: "GeoDimension",
      codes: Object.keys(GEB).map((id) => ({ id, title: REGIO_TITLE.get(id) ?? id })),
    },
  ],
  measures: [
    { id: "PV0001", title: "Code", group: "Provincies", type: "String" },
    { id: "PV0002", title: "Naam", group: "Provincies", type: "String" },
    { id: "LD0001", title: "Code", group: "Landsdelen", type: "String" },
    { id: "LD0002", title: "Naam", group: "Landsdelen", type: "String" },
    { id: "VR0001", title: "Code", group: "Veiligheidsregio's", type: "String" },
    { id: "VR0002", title: "Naam", group: "Veiligheidsregio's", type: "String" },
    { id: "RE0001", title: "Code", group: "Regionale eenheden", type: "String" },
    { id: "RE0002", title: "Naam", group: "Regionale eenheden", type: "String" },
  ],
  value: (o) => GEB[o.RegioS as string]?.[o.Measure as string] ?? null,
};

export const CBS_TABLES: FakeTable[] = [BEVOLKING, KWB_2026, KWB_2025, GEBIEDEN];
