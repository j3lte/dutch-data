/** A fake PDOK for bodem_place: the three WMS services, with answers per layer. Shapes recorded live on 2026-12-25. */
import { json, text, world, type Route } from "../../support/effect.ts";
import { fixture } from "./helpers.ts";

type Answer = unknown[] | Response | (() => Response);
export type Layers = Partial<Record<"soilarea" | "areaofpedologicalinterest" | "GHG" | "GLG" | "GVG" | "GT" | "dtm_05m" | "dsm_05m", Answer | ((u: URL) => Response)>>;

const EMPTY = { type: "FeatureCollection", features: [], crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::28992" } } };

/** A raster answer of MapServer: the value as text in `value_list`. */
export function raster(value: string): unknown[] {
  return [{ type: "Feature", properties: { value_list: value }, geometry: null }];
}

export function soil(code: string, first: string, name: string): unknown[] {
  return [{ type: "Feature", geometry: null, properties: { soilcode: code, first_soilcode: first, first_soilname: name, normal_soilprofile_code: first, normal_soilprofile_name: name } }];
}

export function area(interest: string): unknown[] {
  return [{ type: "Feature", geometry: null, properties: { pedologicalinterest: interest } }];
}

/** The features of a recorded answer. */
export function recorded(name: string): unknown[] {
  return (JSON.parse(fixture(`wms-${name}.json`)) as { features: unknown[] }).features;
}

export function down(): Response {
  return text("<html/>", 503, "text/html");
}

function capabilities(u: URL): Response {
  const service = u.pathname.includes("bodemkaart") ? "soil" : u.pathname.includes("grondwaterspiegeldiepte") ? "gw" : "ahn";
  return text(fixture(`wms-${service}-capabilities.xml`), 200, "text/xml");
}

/** A layer not given here answers with nothing, as PDOK does where it has no data. */
export function maps(layers: Layers): Route {
  return (u) => {
    if (u.hostname !== "service.pdok.nl") return undefined;
    if (u.searchParams.get("request") === "GetCapabilities") return capabilities(u);
    const name = (u.searchParams.get("layers") ?? "").replace("bro-grondwaterspiegeldieptemetingen-", "") as keyof Layers;
    const a = layers[name] ?? [];
    if (typeof a === "function") return a(u);
    return a instanceof Response ? a : json({ ...EMPTY, features: a });
  };
}

/** The GetFeatureInfo requests made, as URLs. */
export function asked(): URL[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.searchParams.get("request") === "GetFeatureInfo");
}

/** A raster cell with its RD centre, as PDOK gives it: two of them when the point is on an edge. */
export function cell(value: string, x: number, y: number): unknown {
  return { type: "Feature", properties: { value_list: value }, geometry: { type: "Point", coordinates: [x, y] } };
}
