/**
 * The described layers of one BRO drilling object (BHR-GT, BHR-P, BHR-G). An object can hold more than one log
 * (field and laboratory), so layers are read per log and never across the document. No XML parser: elements are
 * found by name with one forward scan each.
 */
import { decode } from "../../lib/xml.ts";

export interface Layer {
  /** Metres below the reference point. */
  vanM: number | null;
  totM: number | null;
  materiaal: string | null;
  toevoegingen: string | null;
}

export interface Log {
  /** `veld`, `lab` or `onbekend`. */
  beschrijving: string;
  layers: Layer[];
  /** The groundwater levels the describer read from this profile, when there are any. */
  water?: LogWater;
}

/** Metres below the reference point; `missed`: the record says that the GHG lies outside the described profile. */
export interface LogWater {
  ghgM: number | null;
  glgM: number | null;
  missed: boolean;
}

/**
 * The inner text of every element `name` (any prefix). Elements of one name are not nested in these documents, and
 * each search starts where the last one ended, so the scan is linear.
 */
export function blocks(s: string, name: string): string[] {
  const open = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^<>]*)?(?<!/)>`, "g");
  const close = new RegExp(`</(?:\\w+:)?${name}>`, "g");
  const out: string[] = [];
  for (let m = open.exec(s); m; m = open.exec(s)) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(s);
    if (!end) break;
    out.push(s.slice(open.lastIndex, end.index));
    open.lastIndex = close.lastIndex;
  }
  return out;
}

/** The texts of the elements `name` that have one; a nil element has none. */
export function values(s: string, name: string): string[] {
  return blocks(s, name).flatMap((b) => {
    const t = b.trim();
    return t && !t.startsWith("<") ? [decode(t)] : [];
  });
}

export function value(s: string, name: string): string | undefined {
  return values(s, name)[0];
}

/** "middelgrof200tot300um" to "middelgrof 200 tot 300 um", "sterkZandigeKlei" to "sterk zandige klei". */
export function humanise(code: string): string {
  return code.replace(/([a-z])(?=[A-Z0-9])|([0-9])(?=[A-Za-z])/g, "$1$2 ").toLowerCase();
}

/** Codes that say nothing about the ground. */
const EMPTY = new Set(["onbekend", "geen", "nietBepaald", "grondNietGespecificeerd"]);

function codes(s: string, ...names: string[]): string[] {
  const found = names.flatMap((n) => values(s, n)).filter((c) => !EMPTY.has(c));
  return [...new Set(found)].map(humanise);
}

/** What else the description says, in a fixed order so equal layers compare as equal text. */
function additions(layer: string): string | null {
  const special = codes(layer, "specialMaterial").map((c) => `bijzonder materiaal: ${c}`);
  const median = codes(layer, "sandMedianClass").map((c) => `zandmediaan ${c}`);
  const measured = values(layer, "sandMedian").map((v) => `zandmediaan ${v} um`);
  const colour = codes(layer, "colour").map((c) => `kleur ${c}`);
  const peat = codes(layer, "peatType").map((c) => `veensoort ${c}`);
  const parts = [
    ...special,
    ...peat,
    ...codes(layer, "organicMatterContentClassNEN5104", "organicMatterContentClass", "organicMatterClass"),
    ...codes(layer, "gravelContentClassNEN5104", "gravelContentClass"),
    ...(value(layer, "containsGravel") === "ja" ? ["bevat grind"] : []),
    ...(value(layer, "containsShellMatter") === "ja" ? ["bevat schelpmateriaal"] : []),
    ...median,
    ...measured,
    ...codes(layer, "tertiaryConstituent"),
    ...colour,
  ];
  return parts.length ? [...new Set(parts)].join("; ") : null;
}

function depth(s: string, name: string): number | null {
  const v = value(s, name);
  const n = v === undefined ? Number.NaN : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** The names by register: NEN 5104 or geotechnical (BHR-GT, BHR-G), the components' standard name (BHR-P). */
function material(layer: string): string | null {
  const names = codes(layer, "soilNameNEN5104", "geotechnicalSoilName", "standardSoilName");
  return names.length ? names.join(" + ") : null;
}

function toLayer(s: string): Layer {
  return { vanM: depth(s, "upperBoundary"), totM: depth(s, "lowerBoundary"), materiaal: material(s), toevoegingen: additions(s) };
}

function logWater(s: string): LogWater | undefined {
  const water = { ghgM: depth(s, "meanHighestGroundwaterLevel"), glgM: depth(s, "meanLowestGroundwaterLevel"), missed: value(s, "meanHighestGroundwaterLevelReached") === "nee" };
  return water.ghgM === null && water.glgM === null && !water.missed ? undefined : water;
}

function toLog(s: string): Log {
  const layers = [...blocks(s, "layer"), ...blocks(s, "soilLayer")].map(toLayer);
  const water = logWater(s);
  return { beschrijving: value(s, "descriptionLocation") ?? "onbekend", layers, ...(water ? { water } : {}) };
}

/** BHR-GT and BHR-G repeat `descriptiveBoreholeLog`; BHR-P has its layers straight in `boreholeSampleDescription`. */
export function parseLogs(xml: string): Log[] {
  const logs = blocks(xml, "descriptiveBoreholeLog");
  const parts = logs.length ? logs : blocks(xml, "boreholeSampleDescription");
  // a description without layers can still hold the groundwater levels
  return parts.map(toLog).filter((l) => l.layers.length > 0 || l.water);
}

/** Summed layer thickness in metres; a gap is not described and does not count. */
function described(log: Log): number {
  return log.layers.reduce((sum, l) => sum + (l.vanM === null || l.totM === null ? 0 : l.totM - l.vanM), 0);
}

export function chooseLog(logs: readonly Log[]): { log: Log | undefined; others: Log[] } {
  let log: Log | undefined;
  let most = 0;
  for (const l of logs) {
    // once per log: recomputing the best one for every other log is quadratic
    const thickness = described(l);
    if (log && thickness <= most) continue;
    log = l;
    most = thickness;
  }
  return { log, others: logs.filter((l) => l !== log) };
}

function same(a: Layer, b: Layer): boolean {
  return a.totM !== null && a.totM === b.vanM && a.materiaal === b.materiaal && a.toevoegingen === b.toevoegingen;
}

/** Neighbouring layers become one only when they touch and are equal in every column. */
export function mergeLayers(layers: readonly Layer[]): Layer[] {
  const sorted = [...layers].sort((a, b) => (a.vanM ?? 0) - (b.vanM ?? 0));
  const out: Layer[] = [];
  for (const l of sorted) {
    const last = out.at(-1);
    if (last && same(last, l)) last.totM = l.totM;
    else out.push({ ...l });
  }
  return out;
}
