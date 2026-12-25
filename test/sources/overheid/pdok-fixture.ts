// The reduced api.pdok.nl/index.json and catalog records shaped like the ones measured on 2026-12-25.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CkanPackage } from "../../../src/sources/overheid/access.ts";

const FT = "http://publications.europa.eu/resource/authority/file-type/";

export const INDEX_BODY = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "fixtures", "overheid", "pdok-index.json"), "utf8")) as { apis: unknown[] };

export const DEAD_WFS = "https://geodata.nationaalgeoregister.nl/x/wfs?request=GetCapabilities&service=WFS";
export const LIVE_WFS = "https://service.pdok.nl/rvo/x/wfs/v1_0?request=GetCapabilities&service=WFS";

/** A record of the Nationaal Georegister with one resource per `[format, url]`. */
export function ngr(name: string, title: string, resources: [format: string, url: string][], extra: Partial<CkanPackage> = {}): CkanPackage {
  return {
    name,
    title,
    organization: "nationaalgeoregister-nl",
    res_format: resources.map(([f]) => FT + f),
    res_url: resources.map(([, u]) => u),
    ...extra,
  };
}

/** The same record as package_show returns it. */
export function shown(d: CkanPackage): CkanPackage {
  const { res_url = [], res_format = [], ...rest } = d;
  return { ...rest, resources: res_url.map((url, i) => ({ name: `resource ${i + 1}`, format: res_format[i], url })) };
}

/** Like 11058: dead links, and a live WFS listed as HTML. */
export const FUNDERING = ngr("11058-funderingsproblematiek", "Indicatieve aandachtsgebieden funderingsproblematiek", [
  ["WFS_SRVC", DEAD_WFS],
  ["WMS_SRVC", DEAD_WFS.replace("wfs", "wms")],
  ["HTML", LIVE_WFS],
]);
/** A live WFS and no dead link: nothing to replace. */
export const PARKEN = ngr("nationale-parken", "Nationale Parken", [["WFS_SRVC", LIVE_WFS]]);
/** Dead links only, no PDOK API of this title. */
export const WEG = ngr("oud", "Oude kaart van iets", [["WFS_SRVC", DEAD_WFS]]);
