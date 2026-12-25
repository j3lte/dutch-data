/** Shared by the bodem BRO tests: fixtures cut down from live answers (2026-12-25) and small made-up XML in the same shape. */
import { readFileSync } from "node:fs";
import { text, type Route } from "../../support/effect.ts";

export function fixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/bodem/${name}`, import.meta.url), "utf8");
}

export function xml(body: string, status = 200): Response {
  return text(body, status, "application/xml");
}

export interface Obj {
  id: string;
  lat: number;
  lon: number;
  /** Depth element of the register: finalDepth (CPT), finalDepthBoring (BHR-GT, BHR-G), endDepth (BHR-P). */
  depth?: number;
  date?: string;
  offset?: string;
  referentie?: string;
  regime?: string;
  underReview?: boolean;
  deregistered?: boolean;
}

export type Kind = "cpt" | "bhrgt" | "bhrg" | "bhrp";

const ELEMENT: Record<Kind, string> = { cpt: "CPT_C", bhrgt: "BHR_GT_C", bhrg: "BHR_G_C", bhrp: "BHR_C" };
const DEPTH: Record<Kind, string> = { cpt: "finalDepth", bhrgt: "finalDepthBoring", bhrg: "finalDepthBoring", bhrp: "endDepth" };

function dateXml(kind: Kind, date: string | undefined): string {
  const tag = kind === "cpt" ? "startTime" : "boringStartDate";
  if (date === undefined) return `<${tag}><brocom:voidReason>onbekend</brocom:voidReason></${tag}>`;
  if (kind === "cpt") return `<${tag}>${date}</${tag}>`;
  const unit = date.length === 4 ? "year" : date.length === 7 ? "yearMonth" : "date";
  return `<${tag}><brocom:${unit}>${date}</brocom:${unit}></${tag}>`;
}

function object(kind: Kind, o: Obj): string {
  const depth = o.depth === undefined ? "" : `<${DEPTH[kind]} uom="m">${o.depth.toFixed(3)}</${DEPTH[kind]}>`;
  return `<dispatchDocument><${ELEMENT[kind]} gml:id="BRO_0002"><brocom:broId>${o.id}</brocom:broId><brocom:deregistered>${o.deregistered ? "ja" : "nee"}</brocom:deregistered><brocom:qualityRegime>${o.regime ?? "IMBRO"}</brocom:qualityRegime><brocom:underReview>${o.underReview ? "ja" : "nee"}</brocom:underReview><brocom:standardizedLocation gml:id="BRO_0001"><gml:pos>${o.lat.toFixed(9)} ${o.lon.toFixed(9)}</gml:pos></brocom:standardizedLocation><localVerticalReferencePoint>${o.referentie ?? "maaiveld"}</localVerticalReferencePoint><offset uom="m">${o.offset ?? "1.500"}</offset><verticalDatum>NAP</verticalDatum>${dateXml(kind, o.date)}${depth}</${ELEMENT[kind]}></dispatchDocument>`;
}

/** A characteristics answer with these objects. */
export function searchXml(kind: Kind, objects: readonly Obj[], count = objects.length): string {
  return `<?xml version="1.0"?><dispatchCharacteristicsResponse><brocom:responseType>dispatch</brocom:responseType><numberOfDocuments>${count}</numberOfDocuments>${objects.map((o) => object(kind, o)).join("")}</dispatchCharacteristicsResponse>`;
}

/** The register of a broservices URL, from its path. */
export function kindOf(u: URL): Kind {
  return (u.pathname.split("/")[2] ?? "") as Kind;
}

/** A search route: per register a body (status 200) or a Response. */
export function searches(per: Partial<Record<Kind, string | (() => Response)>>): Route {
  return (u) => {
    const v = per[kindOf(u)];
    if (v === undefined) return undefined;
    return typeof v === "string" ? xml(v) : v();
  };
}

export function refused(): Response {
  return xml(fixture("search-refused.xml"), 400);
}
