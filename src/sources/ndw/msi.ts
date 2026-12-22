/**
 * ndw_matrix_signs: what the matrix signs (MSI) above the lanes show now, from NDW's Matrixsignaalinformatie (a SOAP
 * envelope of events, ~18 000 signs, 9 MB of XML). Each sign has two events in no fixed order: its lanelocation
 * (road, carriageway, lane, km) and its display. Carriageway R/L is the main carriageway; a lower-case letter is a
 * parallel carriageway or ramp. A red ring around a speed makes it the limit; without one it is advice.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { roadKey } from "../../lib/roads.ts";
import { attr, elements, firstElement, firstText } from "../../lib/xml-scan.ts";
import { feedXml, SOURCE } from "./feed.ts";
import { isoMs } from "./datex.ts";

export interface Gantry {
  weg: string;
  rijbaan: string;
  km: number;
  /** lane 1 first, as the feed numbers them */
  banen: string[];
  /** the newest display change on the gantry, local time */
  sinds: string | null;
}

interface Sign {
  weg?: string;
  rijbaan?: string;
  lane?: number;
  km?: number;
  display?: string;
  ts?: number;
}

const DISPLAY_TAG = /^\s*<([\w-]+)([^>]*?)(\/?)>/;
const SIMPLE: Record<string, string> = { blank: "", lane_closed: "X", lane_open: "open", restriction_end: "einde" };
const MERGE: Record<string, string> = { merge_left: "naar links", merge_right: "naar rechts" };

/** One display as text: "80", "90 advies", "X", "naar links", "open", "einde", "" (blank); unknown kinds by name. */
export function displayText(inner: string): string {
  const m = DISPLAY_TAG.exec(inner);
  if (!m) return "";
  const [, tag = "", attrs = ""] = m;
  const blink = attr(attrs, "flashing") === "true" && tag !== "blank" ? " (knippert)" : "";
  if (tag === "speedlimit") return `${firstText(inner, "speedlimit") ?? "?"}${attr(attrs, "red_ring") === "true" ? "" : " advies"}${blink}`;
  if (tag === "lane_closed_ahead") {
    const dir = Object.keys(MERGE).find((k) => inner.includes(`<${k}`));
    return `${dir ? MERGE[dir] : "rijstrook dicht verderop"}${blink}`;
  }
  const simple = SIMPLE[tag];
  return simple === undefined ? tag : `${simple}${blink}`;
}

function addEvent(signs: Map<string, Sign>, inner: string): void {
  const uuid = firstText(inner, "uuid");
  if (!uuid) return;
  const s = signs.get(uuid) ?? {};
  signs.set(uuid, s);
  const loc = firstElement(inner, "lanelocation");
  if (loc) {
    s.weg = firstText(loc.inner, "road");
    s.rijbaan = firstText(loc.inner, "carriageway");
    s.lane = Number(firstText(loc.inner, "lane"));
    s.km = Number(firstText(loc.inner, "km"));
    return;
  }
  const display = firstElement(inner, "display");
  if (display) {
    s.display = displayText(display.inner);
    s.ts = isoMs(firstText(inner, "ts_state") ?? null) ?? undefined;
  }
}

function complete(s: Sign): s is Required<Omit<Sign, "ts">> & Sign {
  return s.weg !== undefined && s.rijbaan !== undefined && Number.isFinite(s.km) && Number.isFinite(s.lane) && s.display !== undefined;
}

/** Every gantry (signs at one road, carriageway and km), sorted by road, km, carriageway. O(n log n). */
export function gantries(xml: string): Gantry[] {
  const signs = new Map<string, Sign>();
  for (const e of elements(xml, "event")) addEvent(signs, e.inner);
  const groups = new Map<string, { g: Gantry; lanes: [number, string][]; ts: number }>();
  for (const s of signs.values()) {
    if (!complete(s)) continue;
    const key = `${s.weg}|${s.rijbaan}|${s.km}`;
    const group = groups.get(key) ?? { g: { weg: s.weg, rijbaan: s.rijbaan, km: s.km, banen: [], sinds: null }, lanes: [], ts: 0 };
    groups.set(key, group);
    group.lanes.push([s.lane, s.display]);
    group.ts = Math.max(group.ts, s.ts ?? 0);
  }
  const out: Gantry[] = [];
  for (const { g, lanes, ts } of groups.values()) {
    // a gantry has a handful of lanes: sorting each is a small constant
    g.banen = lanes.sort((a, b) => a[0] - b[0]).map(([, d]) => d);
    g.sinds = ts > 0 ? amsterdamIso(ts) : null;
    out.push(g);
  }
  return out.sort((a, b) => a.weg.localeCompare(b.weg) || a.km - b.km || a.rijbaan.localeCompare(b.rijbaan));
}

const snapshot = Effect.fn("ndw.msiSnapshot")(function* () {
  return yield* (yield* Cache).cached({ source: SOURCE, key: "msi:v1", ttlSeconds: 60, staleSeconds: 600 }, Effect.map(feedXml("Matrixsignaalinformatie"), gantries));
});

export interface MsiInput {
  wegnummer: string;
  vanKm?: number;
  totKm?: number;
  rijbaan?: "L" | "R";
  ookLeeg: boolean;
  limit: number;
}

function wanted(i: MsiInput, key: string): (g: Gantry) => boolean {
  const lo = i.vanKm ?? Number.NEGATIVE_INFINITY;
  const hi = i.totKm ?? Number.POSITIVE_INFINITY;
  return (g) => roadKey(g.weg) === key && g.km >= lo && g.km <= hi && (i.rijbaan === undefined || g.rijbaan === i.rijbaan) && (i.ookLeeg || g.banen.some((b) => b !== ""));
}

/** No rows: blank signs at that place, or no signs there at all. */
function emptyNote(all: readonly Gantry[], i: MsiInput, key: string): { let?: string[] } {
  const blank = i.ookLeeg ? 0 : all.filter(wanted({ ...i, ookLeeg: true }, key)).length;
  const found = blank === 1 ? "1 gantry here, blank (ookLeeg lists it)." : `${blank} gantries here, all blank (ookLeeg lists them).`;
  if (blank > 0) return { let: [found] };
  return { let: ["No matrix signs here: check the road, km range and rijbaan."] };
}

/** The NDW docs page of the product (checked 2026-12-20). */
export const MSI_URL = "https://docs.ndw.nu/producten/msi/";

export const matrixSigns = Effect.fn("ndw.matrixSigns")(function* (i: MsiInput) {
  const all = yield* snapshot();
  const key = roadKey(i.wegnummer);
  const hits = all.filter(wanted(i, key));
  return { aantal: hits.length, portalen: hits.slice(0, i.limit), ...(hits.length > 0 ? {} : emptyNote(all, i, key)), bron: "NDW Matrixsignaalinformatie", url: MSI_URL };
});
