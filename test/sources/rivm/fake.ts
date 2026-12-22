/**
 * A fake dataderden.cbs.nl for the RIVM tables: it evaluates the `$filter` and `$select` the way the server does for
 * dimensions (exact `eq`, padding included), so a filter that would answer empty upstream answers empty here.
 * Column titles, which measure is published per age group, and the code lists come from the live tables
 * (test/fixtures/rivm/lists.json); the figures are made up.
 */
import lists from "../../fixtures/rivm/lists.json";
import { json, type Route } from "../../support/effect.ts";

export type Row = Record<string, string | number | null>;

const YEARS = ["2022JJ00", "2024JJ00"];

export function pad(s: string, n = 10): string {
  return s.padEnd(n);
}

const AREAS: [string, string][] = [
  ["NL01", "Nederland"],
  ["GM0153", "Enschede"],
  ["GM0363", "Amsterdam"],
  ["GM0373", "Bergen (NH.)"],
  ["GM0893", "Bergen (L.)"],
  ["GM0088", "Schiermonnikoog"],
  ["GM1950", "Westerwolde"],
  ["WK0363AB", "Jordaan"],
  ["BU0363AB01", "Jordaan"],
  ["BU0363AB02", "Elandsgracht"],
  ["WK015301", "Centrum"],
  ["BU01530101", "City"],
  ["BU01530102", "Stadsveld"],
  ["WK037304", "Wijk 04 Egmond aan Zee"],
  ["WK089301", "Wijk 01 Bergen"],
  ["WK195007", "Wijk 07 Ter Apel"],
  ["BU19500700", "Ter Apel"],
  ["BU19500702", "Ter Apelkanaal"],
];

const REGIONS: [string, string][] = [
  ["NL01", "Nederland"],
  ["GG3406", "GGD Regio Utrecht"],
  ["GG5608", "GGD Amsterdam"],
  ["GM0153", "Enschede"],
  ["GM0363", "Amsterdam"],
  ["GM0088", "Schiermonnikoog"],
  ["GM0344", "Utrecht (gemeente)"],
];

const code = (key: string, title: string): Row => ({ Key: key, Title: title });
const topic = (key: string, title: string, description = "", unit = ""): Row => ({ Type: "Topic", Key: key, Title: title, Description: description, Unit: unit });
const periods = (...keys: string[]) => keys.map((k) => code(k, k));
const listed = (pairs: string[][]) => pairs.map(([k, t]) => code(k as string, t as string));

const HEALTH_COLUMNS = lists.health_columns.map(([k, t, unit]) => topic(k as string, t as string, "", unit as string));
const PUBLISHED: Record<string, readonly string[]> = lists.health_published;
const TEXT_COLUMNS = /^(Gemeentenaam|SoortRegio|Codering)_/;
const BASES: Record<string, number> = { GoedErvarenGezondheid_4: 60, Eenzaam_25: 40, SterkEenzaam_26: 10, RooktTabak_35: 20, MoeiteMetRondkomen_32: 5 };
/** Suppressed everywhere here, so a theme has one measure without a figure. */
const SUPPRESSED = "ZwaarDrinken_39";

function healthRow(area: string, i: number, Leeftijd: string, Marges: string, off: number, Perioden: string): Row {
  const row: Row = { WijkenEnBuurten: pad(area), Leeftijd, Marges, Perioden };
  const small = area === "BU01530102";
  const age = Leeftijd === "20300" ? 0 : Leeftijd === "53115" ? 1 : 2;
  for (const [key] of lists.health_columns as [string][]) {
    if (TEXT_COLUMNS.test(key)) continue;
    const published = key !== SUPPRESSED && PUBLISHED[Leeftijd]?.includes(key);
    row[key] = published && !small ? (BASES[key] ?? 30) + i + off + age * 2 + (Perioden === "2022JJ00" ? 0.5 : 0) : null;
  }
  return row;
}

function healthRows(): Row[] {
  const out: Row[] = [];
  AREAS.forEach(([area], i) => {
    for (const Leeftijd of ["20300", "53115", "80200"])
      for (const [Marges, off] of [["MW00000", 0], ["MOG0095", -1], ["MBG0095", 1]] as const)
        for (const Perioden of YEARS) out.push(healthRow(area, i, Leeftijd, Marges, off, Perioden));
  });
  return out;
}

const VACCINES = lists.vaccines as [string, string][];
const VACCINE_YEARS = ["2021JJ00", "2022JJ00", "2023JJ00", "2024JJ00", "2025JJ00", "2026JJ00"];
const MATERNAL_FLU = "A053332";

function vaccinationRows(): Row[] {
  const out: Row[] = [];
  REGIONS.forEach(([r], i) => {
    for (const [Vaccinaties] of VACCINES)
      for (const Perioden of VACCINE_YEARS) {
        const none = r === "GM0088" || (Vaccinaties === MATERNAL_FLU && r.startsWith("GM"));
        const without = none || Perioden === "2021JJ00";
        out.push({ Vaccinaties, RegioS: pad(r, 6), Perioden, VaccinatiegraadMetLeeftijdsgrens_3: none ? null : 80 + i, VaccinatiegraadZonderLeeftijdsgrens_5: without ? null : 90 + i });
      }
  });
  return out;
}

const SEX = [["T001038", "Totaal mannen en vrouwen"], ["3000   ", "Mannen"], ["4000   ", "Vrouwen"]] as const;
const MAIN_CAUSES = lists.causes_main as [string, string][];
const DETAILED_CAUSES = lists.causes_detailed as [string, string][];
/** The causes a gemeente has figures for. */
const GEMEENTE_CAUSES = new Set(["T001440", "A045616", "A045650", "A045657", "A045687", "B000629"]);
const DEMENTIA = "A050386";
const ALL_PERIODS = lists.death_periods as [string, string][];
/** Every rolling four-year period, and the last years. */
const DEATH_PERIODS = ALL_PERIODS.filter(([k]) => k.endsWith("G400") || k >= "2019");
const FOUR_YEARS = ALL_PERIODS.filter(([k]) => k.endsWith("G400"));
const YEARLY = ALL_PERIODS.filter(([k]) => k.endsWith("JJ00"));

function deathRows(): Row[] {
  const out: Row[] = [];
  for (const [r] of REGIONS)
    for (const [Geslacht] of SEX)
      for (const [Doodsoorzaak] of MAIN_CAUSES)
        for (const [Perioden] of DEATH_PERIODS) {
          const none = Doodsoorzaak === DEMENTIA || (r.startsWith("GM") && Doodsoorzaak !== "T001440");
          const sum = Perioden.endsWith("G400") ? 4 : 1;
          out.push({ Geslacht, Leeftijd: "10000", Doodsoorzaak, RegioS: pad(r, 6), Perioden, Overledenen_1: none ? null : 100 * sum, OverledenenPer10000Inwoners_2: none ? null : 9.5 });
        }
  return out;
}

const indicator = (Geslacht: string, Doodsoorzaak: string, r: string, Perioden: string, none: boolean): Row => ({
  Geslacht,
  Doodsoorzaak,
  Marges: "MW00000",
  RegioS: pad(r, 6),
  Perioden,
  ComparativeMortalityFigureCMF_1: none ? null : 110,
  SterftePer10000Inwoners_3: none ? null : 100,
  SterfteDirectGestandaardiseerd_4: none ? null : 112,
});

/** 2024 (yearly) suppresses accidents by transport in Utrecht, so a trend has a gap. */
function indicatorRows(yearly: boolean): Row[] {
  const out: Row[] = [];
  for (const [r] of REGIONS.filter(([k]) => !yearly || !k.startsWith("GM")))
    for (const [Geslacht] of SEX)
      for (const [Doodsoorzaak] of DETAILED_CAUSES)
        for (const [Perioden] of yearly ? YEARLY : FOUR_YEARS) {
          const gemeente = r.startsWith("GM") && (Geslacht !== "T001038" || !GEMEENTE_CAUSES.has(Doodsoorzaak));
          const gap = r === "GG3406" && Doodsoorzaak === "A025731" && Perioden === "2023JJ00";
          out.push(indicator(Geslacht, Doodsoorzaak, r, Perioden, gemeente || gap));
        }
  return out;
}

function expectancyRows(): Row[] {
  const out: Row[] = [];
  for (const [r] of REGIONS)
    for (const [Geslacht] of SEX)
      for (const Leeftijd of ["10010", "16500"])
        for (const [Marges, off] of [["MW00000", 0], ["MOG0095", -0.2], ["MBG0095", 0.2]] as const)
          for (const [Perioden] of DEATH_PERIODS) {
            if (r.startsWith("GM") && (Geslacht !== "T001038" || Perioden.endsWith("JJ00"))) continue;
            out.push({ Geslacht, Leeftijd, Marges, RegioS: pad(r, 6), Perioden, Levensverwachting_1: (Leeftijd === "10010" ? 80 : 19) + off });
          }
  return out;
}

const CARE_COLUMNS = [
  topic("Gem7_1", "gem7", "Gemiddelde SES-WOA score"),
  topic("ZorgkostenAlezorgKosten_2", "zorgkosten:-alezorg:kosten", "Kosten aan totale zorg binnen de basisverzekering\r\n\r\nBron: Vektis"),
  topic("ZorgkostenAlezorgPatienten_3", "zorgkosten:-alezorg:patiënten", "Patiënten totale zorg binnen de basisverzekering"),
  topic("ZorgkostenGgzKosten_8", "zorgkosten:ggz:kosten", "Kosten aan GGZ(geestelijke gezondheidszorg)  binnen de basisverzekering"),
  topic("ZorgkostenGgzPatienten_9", "zorgkosten:ggz:patiënten", "Patiënten GGZ binnen de basisverzekering"),
  topic("ZorgkostenXyzKosten_30", "zorgkosten:xyz:kosten", ""),
];

const CARE_YEARS = ["2014", "2015", "2016", "2017", "2018", "2019", "2020", "2021", "2022", "2023"].map((y) => `${y}JJ00`);
/** Figures for 2020-2022; GGZ is lower in 2021, as upstream. */
const GGZ_FACTOR: Record<string, number> = { "2020JJ00": 2.1, "2021JJ00": 1.4, "2022JJ00": 2 };

function careRow(area: string, Cijfersoort: string, Perioden: string): Row {
  const kind = Cijfersoort.trim();
  const ggz = GGZ_FACTOR[Perioden];
  const filled = ggz !== undefined && kind !== "score";
  const n = kind === "aantal" ? 1000 : 50;
  const v = (x: number) => (filled ? x : null);
  // Westerwolde has more patients per 10 000 than inhabitants, as upstream
  const patients = area === "GM1950" && kind === "per_1e4" ? 11_830 : n;
  return { Cijfersoort, WijkenEnBuurten: pad(area), Perioden, Gem7_1: kind === "score" && area !== "NL01" ? 0.1 : null, ZorgkostenAlezorgKosten_2: v(n * 3), ZorgkostenAlezorgPatienten_3: v(patients), ZorgkostenGgzKosten_8: v(n * (ggz ?? 0)), ZorgkostenGgzPatienten_9: v(n / 10), ZorgkostenXyzKosten_30: v(1) };
}

function careRows(): Row[] {
  return AREAS.flatMap(([area]) => [pad("aantal"), pad("per_1e4"), pad("score")].flatMap((c) => CARE_YEARS.map((p) => careRow(area, c, p))));
}

const CATALOG: Row[] = [
  ["50150NED", "Gezondheid per wijk en buurt; 2012/2016/2020/2022/2024 (indeling 2024)"],
  ["50052NED", "Gezondheid per wijk en buurt 2016"],
  ["50151NED", "Rijksvaccinatieprogramma; soort vaccinatie, regio (indeling 2026)"],
  ["50141NED", "Rijksvaccinatieprogramma; soort vaccinatie, regio (indeling 2025)"],
  ["50153NED", "Overledenen naar doodsoorzaak; geslacht, leeftijd, regio, 1996-2024"],
  ["50145NED", "Overledenen naar doodsoorzaak; geslacht, leeftijd, regio, 1996-2023"],
  ["50154NED", "Sterfte indicatoren naar doodsoorzaak; regio, vierjaarsperioden 1996-2024"],
  ["50155NED", "Sterfte indicatoren naar doodsoorzaak; GGD-regio, jaren 1996-2024"],
  ["50152NED", "Levensverwachting op de leeftijd 0 en 65 jaar; geslacht, regio, 1996-2024"],
  ["50149NED", "RIVM Regiobeeld; wijk en buurt (indeling 2024), 2014-2023"],
].map(([Identifier, Title]) => ({ Identifier: Identifier as string, Title: Title as string, Modified: "2026-07-01T02:00:00" }));

const AREA_CODES = AREAS.map(([k, t]) => code(pad(k), t));
const REGION_CODES = REGIONS.map(([k, t]) => code(pad(k, 6), t));
const SEX_CODES = SEX.map(([k, t]) => code(k, t));

const info = () => [{ ShortDescription: "Sterfte per regio. Voor alle jaren is de regionale indeling van\n2024 gebruikt." }];
const INDICATOR_COLUMNS = () => [
  topic("ComparativeMortalityFigureCMF_1", "Comparative mortality figure (CMF)", "", "index (NL 2024 = 100)"),
  topic("SterftePer10000Inwoners_3", "Sterfte per 10 000 inwoners", "", "aantal per 10 000"),
  topic("SterfteDirectGestandaardiseerd_4", "Sterfte, direct gestandaardiseerd", "", "aantal per 10 000"),
];

const memo = <T>(make: () => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

const TABLES: Record<string, Record<string, () => Row[]>> = {
  "50150NED": { DataProperties: () => HEALTH_COLUMNS, Perioden: () => periods(...YEARS), WijkenEnBuurten: () => AREA_CODES, TypedDataSet: memo(healthRows) },
  "50151NED": {
    DataProperties: () => [topic("VaccinatiegraadMetLeeftijdsgrens_3", "Vaccinatiegraad met leeftijdsgrens"), topic("VaccinatiegraadZonderLeeftijdsgrens_5", "Vaccinatiegraad zonder leeftijdsgrens")],
    Vaccinaties: () => listed(VACCINES),
    Perioden: () => listed(lists.vaccination_periods),
    RegioS: () => REGION_CODES,
    TypedDataSet: memo(vaccinationRows),
  },
  "50153NED": {
    TableInfos: info,
    DataProperties: () => [topic("Overledenen_1", "Overledenen"), topic("OverledenenPer10000Inwoners_2", "Overledenen per 10 000 inwoners ")],
    RegioS: () => REGION_CODES,
    Geslacht: () => SEX_CODES,
    Leeftijd: () => listed(lists.death_ages),
    Doodsoorzaak: () => listed(MAIN_CAUSES),
    Perioden: () => listed(ALL_PERIODS),
    TypedDataSet: memo(deathRows),
  },
  "50154NED": {
    TableInfos: info,
    DataProperties: INDICATOR_COLUMNS,
    Geslacht: () => SEX_CODES,
    Doodsoorzaak: () => listed(DETAILED_CAUSES),
    Perioden: () => listed(FOUR_YEARS),
    TypedDataSet: memo(() => indicatorRows(false)),
  },
  "50155NED": {
    TableInfos: info,
    DataProperties: INDICATOR_COLUMNS,
    Geslacht: () => SEX_CODES,
    Doodsoorzaak: () => listed(DETAILED_CAUSES),
    Perioden: () => listed(YEARLY),
    TypedDataSet: memo(() => indicatorRows(true)),
  },
  "50152NED": {
    TableInfos: info,
    DataProperties: () => [topic("Levensverwachting_1", "Levensverwachting")],
    RegioS: () => REGION_CODES,
    Geslacht: () => SEX_CODES,
    Perioden: () => listed(ALL_PERIODS),
    TypedDataSet: memo(expectancyRows),
  },
  "50149NED": { DataProperties: () => CARE_COLUMNS, WijkenEnBuurten: () => AREA_CODES, Perioden: () => periods(...CARE_YEARS), TypedDataSet: memo(careRows) },
};

const TERM = /startswith\((\w+),'([^']*)'\)|substringof\('((?:[^']|'')*)',tolower\((\w+)\)\)|(\w+) eq '([^']*)'/g;

function predicate(filter: string): (r: Row) => boolean {
  const body = filter
    .replace(TERM, (_, f1, p, needle, f2, f3, v) => {
      if (f1) return `String(r.${f1}).startsWith(${JSON.stringify(p)})`;
      if (f2) return `String(r.${f2}).toLowerCase().includes(${JSON.stringify(String(needle).replaceAll("''", "'"))})`;
      return `r.${f3}===${JSON.stringify(v)}`;
    })
    .replace(/ and /g, "&&")
    .replace(/ or /g, "||");
  return new Function("r", `return ${body};`) as (r: Row) => boolean;
}

/** The server's answer: filtered, projected to `$select`; an unknown column is its HTTP 500. */
function answer(rows: Row[], url: URL): Response {
  const filter = url.searchParams.get("$filter");
  const select = url.searchParams.get("$select")?.split(",");
  // Unit sits on Topic only, so the server refuses to select it from the entity set
  if (url.pathname.endsWith("/DataProperties") && select?.includes("Unit"))
    return new Response("Could not find a property named 'Unit' on type 'Cbs.OData.DimensionOrTopic'.", { status: 500 });
  const kept = filter ? rows.filter(predicate(filter)) : rows;
  if (!select) return json({ value: kept });
  const unknown = select.find((k) => kept[0] && !(k in kept[0]));
  if (unknown) return new Response(`Error getting TypedDataSet: Could not find a property named '${unknown}' on type 'Cbs.OData.TData'.`, { status: 500 });
  return json({ value: kept.map((r) => Object.fromEntries(select.map((k) => [k, r[k]]))) });
}

export const route: Route = (url) => {
  if (url.pathname.startsWith("/ODataCatalog")) return json({ value: CATALOG });
  const [, table = "", entity = ""] = /\/OData\/(\w+)\/(\w+)$/.exec(url.pathname) ?? [];
  const rows = TABLES[table]?.[entity];
  return rows ? answer(rows(), url) : undefined;
};
