/**
 * KNMI klimatologie variables: the daily (`daggegevens`) and hourly (`uurgegevens`) tables, the groups a caller may
 * name instead of codes, value conversion and the legend that goes into every result. Pure; bad names throw
 * ToolInputError (run them through `fromPure`).
 *
 * Values arrive as integers in KNMI's own units (0.1 °C, 0.1 m/s, 0.1 mm, …). `convert` turns them into real units;
 * codes, octants, flags and percentages stay as they are. -1 on RH/RHX/SQ means "less than 0.05": shown as 0 and
 * flagged, so the result can say so once.
 */
import { inputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";

export type Kind = "daily" | "hourly";

/** What the station profile (`knmi_stations.meet`) can tell: one group per profile variable. */
export type ProfileGroup = "temperatuur" | "neerslag" | "zon" | "wind" | "luchtdruk" | "vocht" | "bewolking" | "straling" | "verdamping";

/** The profile request: one variable per profile group, in the order `meet` lists them. */
export const PROFILE_VARS = ["TG", "RH", "SQ", "FG", "PG", "UG", "NG", "Q", "EV24"] as const;
export const PROFILE_GROUPS: Readonly<Record<(typeof PROFILE_VARS)[number], ProfileGroup>> = {
  TG: "temperatuur",
  RH: "neerslag",
  SQ: "zon",
  FG: "wind",
  PG: "luchtdruk",
  UG: "vocht",
  NG: "bewolking",
  Q: "straling",
  EV24: "verdamping",
};

export interface VarDef {
  /** The name a caller may use for a set of codes; null = by code only. */
  groep: string | null;
  /** Unit after conversion ("°C"); "" for raw codes and flags (the legend text then says what they mean). */
  eenheid: string;
  /** 0.1 = KNMI sends tenths, 1 = as is. */
  schaal: 0.1 | 1;
  /** English legend text, without the unit. */
  uitleg: string;
  /** The profile group that shows whether a station measures it; null = unknown (always a candidate). */
  meet: ProfileGroup | null;
  /** -1 means "< 0.05" (RH, RHX, SQ). */
  trace?: true;
}

function def(groep: string | null, eenheid: string, schaal: 0.1 | 1, uitleg: string, meet: ProfileGroup | null, trace?: true): VarDef {
  return trace ? { groep, eenheid, schaal, uitleg, meet, trace } : { groep, eenheid, schaal, uitleg, meet };
}

const UURVAK = "uurvak (UT hour 1-24, the hour ending) in which";

export const DAILY_VARS: Readonly<Record<string, VarDef>> = {
  TG: def("temperatuur", "°C", 0.1, "daily mean temperature", "temperatuur"),
  TN: def("temperatuur", "°C", 0.1, "daily minimum temperature", "temperatuur"),
  TX: def("temperatuur", "°C", 0.1, "daily maximum temperature", "temperatuur"),
  TNH: def(null, "", 1, `${UURVAK} TN was measured`, "temperatuur"),
  TXH: def(null, "", 1, `${UURVAK} TX was measured`, "temperatuur"),
  T10N: def(null, "°C", 0.1, "minimum temperature at 10 cm", "temperatuur"),
  T10NH: def(null, "", 1, "6-hour period (UT, 6/12/18/24) in which T10N was measured", "temperatuur"),
  RH: def("neerslag", "mm", 0.1, "daily precipitation", "neerslag", true),
  RHX: def("neerslag", "mm", 0.1, "highest hourly precipitation", "neerslag", true),
  RHXH: def(null, "", 1, `${UURVAK} RHX was measured`, "neerslag"),
  DR: def("neerslag", "h", 0.1, "precipitation duration", "neerslag"),
  SQ: def("zon", "h", 0.1, "sunshine duration", "zon", true),
  SP: def("zon", "%", 1, "sunshine as share of the longest possible", "zon"),
  Q: def("zon", "J/cm²", 1, "global radiation", "straling"),
  FG: def("wind", "m/s", 0.1, "daily mean wind speed", "wind"),
  FHX: def("wind", "m/s", 0.1, "highest hourly mean wind speed", "wind"),
  FXX: def("wind", "m/s", 0.1, "highest wind gust", "wind"),
  FHXH: def(null, "", 1, `${UURVAK} FHX was measured`, "wind"),
  FHN: def(null, "m/s", 0.1, "lowest hourly mean wind speed", "wind"),
  FHNH: def(null, "", 1, `${UURVAK} FHN was measured`, "wind"),
  FXXH: def(null, "", 1, `${UURVAK} FXX was measured`, "wind"),
  FHVEC: def(null, "m/s", 0.1, "vector mean wind speed", "wind"),
  DDVEC: def("wind", "°", 1, "vector mean wind direction (360 north, 90 east, 180 south, 270 west, 0 calm or variable)", "wind"),
  PG: def("luchtdruk", "hPa", 0.1, "daily mean sea-level pressure", "luchtdruk"),
  PN: def("luchtdruk", "hPa", 0.1, "lowest hourly sea-level pressure", "luchtdruk"),
  PX: def("luchtdruk", "hPa", 0.1, "highest hourly sea-level pressure", "luchtdruk"),
  PNH: def(null, "", 1, `${UURVAK} PN was measured`, "luchtdruk"),
  PXH: def(null, "", 1, `${UURVAK} PX was measured`, "luchtdruk"),
  UG: def("vocht", "%", 1, "daily mean relative humidity", "vocht"),
  UN: def("vocht", "%", 1, "minimum relative humidity", "vocht"),
  UX: def("vocht", "%", 1, "maximum relative humidity", "vocht"),
  UNH: def(null, "", 1, `${UURVAK} UN was measured`, "vocht"),
  UXH: def(null, "", 1, `${UURVAK} UX was measured`, "vocht"),
  NG: def("bewolking", "", 1, "daily mean cloud cover in octants (0-8; 9 = sky invisible), raw", "bewolking"),
  EV24: def("verdamping", "mm", 0.1, "reference evapotranspiration (Makkink)", "verdamping"),
  VVN: def(null, "", 1, "minimum visibility, raw KNMI code (0 <100 m … 49 4.9-5 km, 50 5-6 km, 56-79 = (n-50)-(n-49) km, 80-89 = 30+(n-80)×5 km, 89 >70 km)", null),
  VVNH: def(null, "", 1, `${UURVAK} VVN was measured`, null),
  VVX: def(null, "", 1, "maximum visibility, raw KNMI code (same scale as VVN)", null),
  VVXH: def(null, "", 1, `${UURVAK} VVX was measured`, null),
};

export const HOURLY_VARS: Readonly<Record<string, VarDef>> = {
  T: def("temperatuur", "°C", 0.1, "temperature at 1.50 m", "temperatuur"),
  TD: def("temperatuur", "°C", 0.1, "dew point temperature", "temperatuur"),
  T10N: def(null, "°C", 0.1, "minimum temperature at 10 cm over the last 6 hours", "temperatuur"),
  RH: def("neerslag", "mm", 0.1, "precipitation in the hour", "neerslag", true),
  DR: def("neerslag", "h", 0.1, "precipitation duration in the hour", "neerslag"),
  SQ: def("zon", "h", 0.1, "sunshine duration in the hour", "zon", true),
  Q: def("zon", "J/cm²", 1, "global radiation in the hour", "straling"),
  DD: def("wind", "°", 1, "wind direction, 10-minute mean (360 north, 90 east, 180 south, 270 west, 0 calm, 990 variable)", "wind"),
  FH: def("wind", "m/s", 0.1, "hourly mean wind speed", "wind"),
  FF: def(null, "m/s", 0.1, "wind speed, 10-minute mean before the hour end", "wind"),
  FX: def("wind", "m/s", 0.1, "highest wind gust in the hour", "wind"),
  P: def("luchtdruk", "hPa", 0.1, "sea-level pressure", "luchtdruk"),
  U: def("vocht", "%", 1, "relative humidity", "vocht"),
  N: def("bewolking", "", 1, "cloud cover in octants (0-8; 9 = sky invisible), raw", "bewolking"),
  VV: def(null, "", 1, "visibility, raw KNMI code (0 <100 m … 49 4.9-5 km, 50 5-6 km, 56-79 = (n-50)-(n-49) km, 80-89 = 30+(n-80)×5 km, 89 >70 km)", null),
  WW: def(null, "", 1, "present weather code (00-99), raw", null),
  IX: def(null, "", 1, "weather code indicator (manned or automatic), raw", null),
  M: def("weer", "", 1, "fog occurred (0/1)", null),
  R: def("weer", "", 1, "rain occurred (0/1)", null),
  S: def("weer", "", 1, "snow occurred (0/1)", null),
  O: def("weer", "", 1, "thunder occurred (0/1)", null),
  Y: def("weer", "", 1, "ice formation occurred (0/1)", null),
};

const TABLES: Readonly<Record<Kind, Readonly<Record<string, VarDef>>>> = { daily: DAILY_VARS, hourly: HOURLY_VARS };

/** The hourly default is T RH FH FX, not the whole groups: wind is speed and gust only, temperature without dew point. */
const HOURLY_DEFAULT_CODES = ["T", "RH", "FH", "FX"] as const;
const DAILY_DEFAULT_CODES = ["TG", "TN", "TX", "RH", "SQ"] as const;

/** The codes a request gets when `variabelen` is absent. */
export function defaultCodes(kind: Kind): string[] {
  return [...(kind === "daily" ? DAILY_DEFAULT_CODES : HOURLY_DEFAULT_CODES)];
}

/** group name → codes of that group, per kind, in table order. Built once. */
function buildGroups(table: Readonly<Record<string, VarDef>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [code, d] of Object.entries(table)) {
    if (!d.groep) continue;
    const list = out.get(d.groep);
    if (list) list.push(code);
    else out.set(d.groep, [code]);
  }
  return out;
}

const GROUPS: Readonly<Record<Kind, Map<string, string[]>>> = { daily: buildGroups(DAILY_VARS), hourly: buildGroups(HOURLY_VARS) };

/** The group names a kind accepts. */
export function groupNames(kind: Kind): string[] {
  return [...GROUPS[kind].keys()];
}

/** The definition of a code (case as KNMI writes it), or undefined. */
export function varDef(kind: Kind, code: string): VarDef | undefined {
  return TABLES[kind][code];
}

function unknownName(kind: Kind, name: string): Error {
  const groups = groupNames(kind);
  const codes = Object.keys(TABLES[kind]);
  const near = closest(name, [...groups, ...codes]);
  const hint = `Use a group (${groups.join(", ")}) or a KNMI code (${codes.join(", ")}).`;
  return inputError(`unknown ${kind} variable "${name}"`, near.length ? `Did you mean ${near.join(" or ")}? ${hint}` : hint);
}

/**
 * Group names and KNMI codes → codes, de-duplicated in the order given (a group expands in table order). Names match
 * folded (`Temperatuur`, `tg`). Unknown names throw. Empty or absent → the defaults.
 */
export function expandVars(kind: Kind, names: readonly string[] | undefined): string[] {
  const wanted = (names ?? []).map((n) => n.trim()).filter((n) => n !== "");
  if (!wanted.length) return defaultCodes(kind);
  const groups = new Map([...GROUPS[kind]].map(([g, codes]) => [fold(g), codes]));
  const codes = new Map(Object.keys(TABLES[kind]).map((c) => [fold(c), c]));
  const out = new Set<string>();
  for (const name of wanted) {
    const f = fold(name);
    const group = groups.get(f);
    const code = codes.get(f);
    if (group) for (const c of group) out.add(c);
    else if (code) out.add(code);
    else throw unknownName(kind, name);
  }
  return [...out];
}

/** The profile groups a station must measure to have these codes (codes without one add nothing). */
export function requiredGroups(kind: Kind, codes: readonly string[]): ProfileGroup[] {
  const out = new Set<ProfileGroup>();
  for (const c of codes) {
    const m = varDef(kind, c)?.meet;
    if (m) out.add(m);
  }
  return [...out];
}

/**
 * What `bij` requires of a station. Variables asked for explicitly must all be measured; the defaults only need the
 * temperature (a station without a sun sensor is still the nearest place's weather).
 */
export function candidateGroups(kind: Kind, codes: readonly string[], explicit: boolean): ProfileGroup[] {
  return explicit ? requiredGroups(kind, codes) : ["temperatuur"];
}

export interface Converted {
  value: number | null;
  /** The raw value was -1 ("< 0.05"); `value` is 0. */
  trace: boolean;
}

/** One raw value into its unit. null stays null (missing is never 0). */
export function convert(d: VarDef, raw: number | null): Converted {
  if (raw === null) return { value: null, trace: false };
  if (d.trace && raw === -1) return { value: 0, trace: true };
  return { value: d.schaal === 1 ? raw : raw / 10, trace: false };
}

/** The legend of a result: code → "text, unit", only for the codes in it. */
export function legend(kind: Kind, codes: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of codes) {
    const d = varDef(kind, c);
    if (d) out[c] = d.eenheid ? `${d.uitleg}, ${d.eenheid}` : d.uitleg;
  }
  return out;
}

/** The trace sentence, for a result in which at least one -1 turned into 0. */
export const TRACE_NOTE = "-1 (< 0.05 mm or h) is shown as 0";
