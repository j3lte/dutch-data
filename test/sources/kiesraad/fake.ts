/** Offline routes for the kiesraad tool tests, over fixtures cut from real answers. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { json, text, type Route } from "../../support/effect.ts";
import { makeZip } from "../tk/tk-helpers.ts";

const DIR = join(import.meta.dir, "../../fixtures/kiesraad");

function read(name: string): string {
  return readFileSync(join(DIR, name), "utf8");
}

interface Detail {
  Stemregio: { Naam: string; StemregioId: number };
}

const region = JSON.parse(read("tk2025-region.json")) as Detail;
region.Stemregio.Naam = "Enschede";
region.Stemregio.StemregioId = 745688;

const STATION_HEAD = "GemeenteCode;GemeenteNaam;Postcode;StembureauNaam;StembureauCode;PartijNaam;AantalStemmen";

function stationRows(code: number, naam: string, postcode: string, station: string, id: string, votes: Record<string, number>): string[] {
  return Object.entries(votes).map(([lijst, n]) => `${code};${naam};"${postcode}";${station};${id};${lijst};${n}`);
}

export const STATION_CSV = [
  STATION_HEAD,
  ...stationRows(153, "Enschede", "7511 AA", "Stadhuis", "SB1", { D66: 300, VVD: 100, CDA: 100 }),
  ...stationRows(153, "Enschede", "7524 CS", "Basisschool Liduina", "SB2", { D66: 200, VVD: 200, CDA: 100 }),
  ...stationRows(153, "Enschede", "7546 RD", "Dorpshuis", "SB3", { D66: 10, VVD: 40, CDA: 0 }),
].join("\n");

export const ZIP = makeZip({ "TK2025_Stemmen_Per_Lijst_Per_Stembureau.csv": STATION_CSV });

const ROUTES: Record<string, () => Response> = {
  "/verkiezingen/detailJson/TK20251029": () => text(read("tk2025.json"), 200, "application/json"),
  "/verkiezingen/detailJson/TK20251029/745688": () => json(region),
  "/verkiezingen/StemmingChartUitslagDataJson": () => text(read("tk2025-chart.json"), 200, "application/json"),
};

/** Candidates are asked with a query on their own route. */
function other(url: URL): Response | undefined {
  if (url.pathname.includes("Kandida")) return text(read("tk2025-kandidaten.json"), 200, "application/json");
  const csv = /(TK2025|TK2023)\d{4}/.exec(url.pathname + url.search)?.[1];
  if (csv) return text(read(`${csv.toLowerCase()}.csv`), 200, "text/csv");
  if (url.hostname === "data.overheid.nl") {
    return url.pathname.endsWith(".zip") ? new Response(ZIP) : text(read("catalogue.json"), 200, "application/json");
  }
  return undefined;
}

export const route: Route = (url) => ROUTES[url.pathname]?.() ?? other(url);
