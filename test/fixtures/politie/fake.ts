/**
 * Offline fake of everything the politie source talks to: dataderden.cbs.nl (through the CBS fake's "derden" backend,
 * plus the WijkenEnBuurten GeoDetail search with substringof/Municipality and TableInfos with Modified), CBS StatLine
 * v4 (population, Kerncijfers wijken en buurten, Gebieden in Nederland), PDOK Locatieserver + WFS, and api.politie.nl.
 */
import { fakeCbs, type FakeTable } from "../cbs/fake.ts";
import { json } from "../../support/effect.ts";
import { CBS_TABLES, POLITIE_TABLES, WIJKBUURT } from "./tables.ts";

export const DESCRIPTION =
  "1. TOELICHTING\nDeze tabel bevat geregistreerde misdrijven.\n\nWanneer komen er nieuwe cijfers?\n15 januari 2027\n\n" +
  "2. DEFINITIES EN VERKLARING VAN SYMBOLEN\nMisdrijf: <b>een strafbaar feit</b>.\n\n\n\n3. KOPPELINGEN NAAR RELEVANTE TABELLEN\nGeen.\n";

// ---------- dataderden extras ----------

function unq(s: string): string {
  return s.replace(/''/g, "'");
}

/** The GeoDetail entity filtered like the server does it (substringof on the lower-cased title, key prefix, gemeente, keys). */
function wijkenEnBuurten(url: URL): Response {
  const f = url.searchParams.get("$filter") ?? "";
  const sub = f.match(/substringof\('((?:[^']|'')*)',tolower\(Title\)\)/)?.[1];
  const prefixes = [...f.matchAll(/startswith\(Key,'(\w+)'\)/g)].map((m) => m[1] as string);
  const gm = f.match(/Municipality eq '(\w+)'/)?.[1];
  const keys = new Set([...f.matchAll(/Key eq '([^']*)'/g)].map((m) => (m[1] as string).trim()));
  const out: Record<string, string>[] = [];
  for (const x of WIJKBUURT) {
    if (sub !== undefined && !x.title.toLowerCase().includes(unq(sub))) continue;
    if (prefixes.length && !prefixes.some((p) => x.id.startsWith(p))) continue;
    if (gm && x.gm !== gm) continue;
    if (keys.size && !keys.has(x.id)) continue;
    out.push({ Key: x.id.padEnd(10), Title: x.title, Municipality: x.gm });
  }
  return json({ value: out });
}

function derdenExtras(url: URL, tables: readonly FakeTable[]): Response | undefined {
  if (url.hostname !== "dataderden.cbs.nl") return undefined;
  const m = decodeURIComponent(url.pathname).match(/^\/(ODataApi|ODataFeed)\/OData\/([^/]+)\/(\w+)$/);
  if (!m) return undefined;
  const [, , table, entity] = m as [string, string, string, string];
  const t = tables.find((x) => x.id === table);
  if (!t) return undefined;
  if (entity === "WijkenEnBuurten") return wijkenEnBuurten(url);
  if (entity === "TableInfos")
    return json({ value: [{ Title: `${t.title} `, Modified: "2026-12-15T02:00:00", Frequency: "Permaand", Period: "2012-2026", Description: DESCRIPTION }] });
  return undefined;
}

// ---------- PDOK ----------

const DAM = { type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363", wijkcode: "WK0363AE", buurtcode: "BU0363AE02" };
const OUDEGRACHT = {
  type: "adres",
  weergavenaam: "Oudegracht 99, 3511AE Utrecht",
  centroide_ll: "POINT(5.1205 52.0907)",
  gemeentecode: "0344",
  wijkcode: "WK034401",
  buurtcode: "BU03440001",
};
const UTRECHT_WP = { type: "woonplaats", weergavenaam: "Utrecht, Utrecht, Utrecht", centroide_ll: "POINT(5.11 52.09)", gemeentecode: "0344" };

function locatieserver(url: URL): Response {
  const q = url.searchParams.get("q") ?? "";
  const fq = url.searchParams.get("fq") ?? "";
  let doc: Record<string, string> | undefined;
  if (url.pathname.endsWith("/reverse")) doc = DAM;
  else if (fq.includes('straatnaam:"Dam"') && fq.includes("huisnummer:1 ")) doc = DAM;
  else if (q.startsWith("postcode:3511AB") || q.startsWith("buurtcode:BU03440001") || (fq.includes('straatnaam:"Oudegracht"') && fq.includes("huisnummer:99"))) doc = OUDEGRACHT;
  else if (q === "Utrecht" && fq.startsWith("type:(gemeente")) doc = UTRECHT_WP;
  return json({ response: { numFound: doc ? 1 : 0, docs: doc ? [doc] : [] } });
}

/** A square ring around (x, y) with n points per edge (dense edges give simplification something to drop). */
function square(x: number, y: number, d: number, n = 10): number[][][] {
  const ring: number[][] = [];
  const corners = [
    [x - d, y - d],
    [x + d, y - d],
    [x + d, y + d],
    [x - d, y + d],
    [x - d, y - d],
  ];
  for (let i = 0; i < 4; i++) {
    const [ax = 0, ay = 0] = corners[i] as number[];
    const [bx = 0, by = 0] = corners[i + 1] as number[];
    for (let k = 0; k < n; k++) ring.push([ax + ((bx - ax) * k) / n + 0.0000123, ay + ((by - ay) * k) / n]);
  }
  ring.push([...(ring[0] as number[])]);
  return [ring];
}

function feature(props: Record<string, string>, x: number, y: number): Record<string, unknown> {
  // 100 points per 0.1° edge: 0.001° apart, so at precision 3 about every other vertex goes
  return { type: "Feature", properties: props, geometry: { type: "Polygon", coordinates: square(x, y, 0.05, 100) } };
}

/** The day the politie tests run on (pinned by `useSession`): the fixture tables end in March 2026. */
export const FAKE_NOW = "2026-12-18T10:00:00Z";

/** Newest PDOK releases: gebiedsindelingen of the current year, wijkenbuurten a year older (as on the real service). */
export const PDOK_YEARS = { gebiedsindelingen: 2026, wijkenbuurten: 2025 };

function wfs(url: URL): Response {
  const [, , service = "", year = ""] = url.pathname.split("/");
  const newest = PDOK_YEARS[service as keyof typeof PDOK_YEARS];
  if (newest === undefined || Number(year) > newest) return new Response("Not Found", { status: 404 });
  if (url.searchParams.get("request") === "GetCapabilities") return new Response("<wfs:WFS_Capabilities/>", { headers: { "content-type": "text/xml" } });
  const type = url.searchParams.get("typeNames") ?? "";
  const filter = url.searchParams.get("filter") ?? "";
  if (type === "gebiedsindelingen:gemeente_gegeneraliseerd")
    return json({
      type: "FeatureCollection",
      features: [
        feature({ statcode: "GM0344", statnaam: "Utrecht" }, 5.1, 52.1),
        feature({ statcode: "GM0307", statnaam: "Amersfoort" }, 5.4, 52.15),
        feature({ statcode: "GM0363", statnaam: "Amsterdam" }, 4.9, 52.37),
        feature({ statcode: "GM0362", statnaam: "Amstelveen" }, 4.86, 52.3),
      ],
    });
  if (type === "gebiedsindelingen:provincie_gegeneraliseerd")
    return json({ type: "FeatureCollection", features: [feature({ statcode: "PV26", statnaam: "Utrecht" }, 5.2, 52.1), feature({ statcode: "PV27", statnaam: "Noord-Holland" }, 4.8, 52.6)] });
  if (type === "wijkenbuurten:buurten" && filter.includes("GM0363"))
    return json({
      type: "FeatureCollection",
      features: [
        feature({ buurtcode: "BU0363AB01", buurtnaam: "Jordaan-Noord" }, 4.88, 52.38),
        feature({ buurtcode: "BU0363AB02", buurtnaam: "Jordaan-Zuid" }, 4.88, 52.37),
        feature({ buurtcode: "BU0363AE02", buurtnaam: "Kop Zeedijk" }, 4.9, 52.375),
      ],
    });
  return json({ type: "FeatureCollection", features: [] });
}

// ---------- api.politie.nl ----------

/** Case uuid of item i (real ones are UUIDs; the tool schema wants 8–64 characters). */
export function uid(kind: "gz" | "vm", i: number): string {
  return `${kind}-${String(i).padStart(6, "0")}`;
}

export const WANTED = Array.from({ length: 60 }, (_, i) => ({
  uuid: uid("gz", i),
  gezochtType: i % 3 === 0 ? "getuigenoproep" : "opsporingsbericht",
  titel: i % 7 === 0 ? `Overval op winkel ${i}` : `Zaak ${i}`,
  delictSoort: i % 7 === 0 ? "Overval" : "Diefstal",
  plaats: i < 7 ? "Eindhoven" : "Utrecht",
  datum: "2026-12-01",
  laatsteUpdate: "2026-12-10",
  opgelost: i % 5 === 0 ? "true" : "false",
  introductie: "x".repeat(400),
  url: `https://www.politie.nl/gezocht/${i}`,
  afbeelding: "https://example.invalid/a.png",
}));

const MISSING = Array.from({ length: 10 }, (_, i) => ({ uuid: uid("vm", i), gezochtType: "vermiste-volwassenen", titel: `Vermist ${i}`, plaats: "Zwolle", opgelost: "false", url: `https://www.politie.nl/vermist/${i}` }));

const NEWS = Array.from({ length: 30 }, (_, i) => ({
  publicatiedatum: `2026-12-${String(30 - i).padStart(2, "0")}`,
  titel: `Nieuws ${i}`,
  gebied: "Utrecht",
  introductie: "Intro",
  url: `https://www.politie.nl/nieuws/${i}`,
  locaties: [{ latitude: 52.09, longitude: 5.12 }],
}));

/** Werkgebied of the Dam wijkagent contains the Dam; the other one doesn't. */
const AGENTS = [
  {
    naam: "Agent Ver",
    werkgebied: "Elders",
    werkgebiedpolygoon: JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: square(4.95, 52.4, 0.01) } }] }),
    telefoon: "0900-8844",
    url: "https://www.politie.nl/mijn-buurt/wijkagenten/ver",
    locaties: [{ latitude: 52.4, longitude: 4.95 }],
  },
  {
    naam: "Agent Dam",
    werkgebied: "Wallen Noord",
    werkgebiedpolygoon: JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "Polygon", coordinates: square(4.8926, 52.3731, 0.01) } }] }),
    telefoon: "0900-8844",
    url: "https://www.politie.nl/mijn-buurt/wijkagenten/dam",
    locaties: [{ latitude: 52.374, longitude: 4.894 }],
  },
  { naam: "Agent Kapot", werkgebied: "?", werkgebiedpolygoon: "{not json", url: "https://www.politie.nl/x" },
];

function page<T>(items: T[], url: URL): { iterator: { total: number; offset: number; last: boolean }; slice: T[] } {
  const n = Number(url.searchParams.get("maxnumberofitems") ?? 10);
  const off = Number(url.searchParams.get("offset") ?? 0);
  // the real API: last stays false even on the final page
  return { iterator: { total: items.length, offset: off, last: false }, slice: items.slice(off, off + n) };
}

function papi(url: URL): Response | undefined {
  const p = url.pathname;
  const n = Number(url.searchParams.get("maxnumberofitems") ?? 10);
  const off = Number(url.searchParams.get("offset") ?? 0);
  if (n > 25 || off % n !== 0) return new Response("<html>Bad Request</html>", { status: 400 });
  if (p === "/v5/gezocht") {
    const types = url.searchParams.get("types");
    let items = types ? WANTED.filter((d) => d.gezochtType === types) : WANTED;
    // radius filter: only the Eindhoven items (honoured radii only, else the whole country)
    if (url.searchParams.get("radius") && ["0.5", "2.0", "5.0", "10.0", "25.0"].includes(url.searchParams.get("radius") ?? "")) items = items.filter((d) => d.plaats === "Eindhoven");
    const pg = page(items, url);
    return json({ iterator: pg.iterator, documenten: pg.slice });
  }
  if (p === "/v5/vermist") {
    const pg = page(MISSING, url);
    return json({ iterator: pg.iterator, documenten: pg.slice });
  }
  if (p === "/v5/gezocht-zaak") {
    const id = url.searchParams.get("uid");
    if (id !== WANTED[1]?.uuid) return new Response(null, { status: 204 });
    return json({
      ...WANTED[1],
      zaaknummer: "",
      lijsten: [],
      afbeeldingSlachtoffer: "false",
      signalementen: [{ geslacht: "man", lengte: "1.80", afbeelding: "https://example.invalid/s.png" }],
      "content blokken": { "content blokken": [{ tekst: "<p>Op 1 december&nbsp;is &amp; was</p>" }, { tekst: "" }, { tekst: "<p>Tweede blok</p>" }] },
    });
  }
  if (p === "/v5/vermist-zaak") {
    const id = url.searchParams.get("uid");
    if (id !== MISSING[1]?.uuid) return new Response(null, { status: 204 });
    return json({ documenten: [{ ...MISSING[1], signalementen: [], "content blokken": { "content blokken": [] } }] });
  }
  if (p === "/v4/nieuws") {
    const q = url.searchParams.get("query");
    const items = q ? NEWS.filter((x) => x.titel.includes(q)) : NEWS;
    const pg = page(items, url);
    return json({ iterator: { ...pg.iterator, last: off + n >= items.length }, nieuwsberichten: pg.slice });
  }
  if (p === "/v4/wijkagenten") return json({ iterator: { total: AGENTS.length }, wijkagenten: AGENTS });
  if (p === "/v4/politiebureaus")
    return json({
      politiebureaus: [
        {
          naam: "Utrecht Kroonstraat",
          bezoekadres: { postadres: "Kroonstraat 25", postcode: "3511 RC", plaats: "Utrecht" },
          locaties: [{ latitude: 52.0889, longitude: 5.1136 }],
          openingstijden: "<p>Maandag&nbsp;t/m vrijdag</p>",
          extrainformatie: "",
          url: "https://www.politie.nl/b/1",
        },
        { naam: "Zonder adres", url: "https://www.politie.nl/b/2" },
      ],
    });
  if (p === "/v5/urgentpolitiebericht") return new Response(null, { status: 204 });
  return undefined;
}

/** Route for mockFetch: politie + CBS + PDOK + api.politie.nl. */
/** `replace`: politie tables to serve instead of the fixture table with the same id. */
export function fakePolitie(replace: readonly FakeTable[] = []): (url: URL) => Response | undefined {
  const ids = new Set(replace.map((t) => t.id));
  const tables = [...POLITIE_TABLES.filter((t) => !ids.has(t.id)), ...replace];
  const cbs = fakeCbs([...CBS_TABLES, ...tables]);
  return (url: URL) => {
    if (url.hostname === "api.pdok.nl") return locatieserver(url);
    if (url.hostname === "service.pdok.nl") return wfs(url);
    if (url.hostname === "api.politie.nl") return papi(url);
    return derdenExtras(url, tables) ?? cbs(url);
  };
}
