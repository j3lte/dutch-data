/**
 * Live smoke tests for the overheid source (data.overheid.nl, RDW, PDOK, ArcGIS hubs, CSV downloads).
 * `bun run test:live overheid [name filter]`. dutch-data sends no API keys: a keyed API answers 401 with a hint.
 */
import { UpstreamError } from "../../src/core/errors.ts";
import { today } from "../../src/lib/dates.ts";
import { inPoly, parseWkt } from "../../src/lib/geo.ts";
import { wmsLinks, type CkanPackage } from "../../src/sources/overheid/access.ts";
import { BRON_BY_ID } from "../../src/sources/overheid/bronnen.ts";
import { isNewer } from "../../src/sources/overheid/kaartversie.ts";
import { assert, callTool, type LiveCase, rejects } from "./index.ts";

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj {
  assert(v !== null && typeof v === "object" && !Array.isArray(v), `expected an object, got ${JSON.stringify(v)?.slice(0, 200)}`);
  return v as Obj;
}
function arr(v: unknown): Obj[] {
  assert(Array.isArray(v), `expected an array, got ${JSON.stringify(v)?.slice(0, 200)}`);
  return v as Obj[];
}

const PDOK_BG = "81774-bestuurlijke-gebieden";
const HILVERSUM = "hilversum-agol-laadpalen-voorkeurslocaties";

export const cases: LiveCase[] = [
  {
    name: "route politie",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "hoeveel woninginbraken in Utrecht" }));
      const b = arr(r.bronnen);
      assert(b[0]?.id === "politie", `top source ${b[0]?.id}`);
      assert(String(arr(r.advies)[0]).includes("politie_*"), `advice ${String(arr(r.advies)[0])}`);
    },
  },
  {
    name: "route cbs table",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "gemiddelde WOZ-waarde van woningen per gemeente" }));
      assert(arr(r.bronnen)[0]?.id === "cbs", "top source not cbs");
      assert(arr(obj(r.catalogus).datasets).some((d) => obj(d.toegang).type === "cbs-odata"), "no cbs-odata dataset");
    },
  },
  {
    name: "route rdw",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "APK keuringen per kenteken" }));
      assert(arr(r.bronnen)[0]?.id === "rdw", "top source not rdw");
      assert(arr(obj(r.catalogus).datasets).some((d) => obj(d.toegang).type === "socrata"), "no socrata dataset");
    },
  },
  {
    name: "route closed data",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "BSN van inwoners" }));
      assert(arr(r.niet_open).length === 1, "niet_open missing");
    },
  },
  {
    name: "route place as bronhouder",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "laadpalen Rotterdam" }));
      assert(Number(obj(r.catalogus).totaal) > 0, "no catalog hits");
    },
  },
  {
    name: "search place = bronhouder",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { query: "afvalcontainers groningen" }));
      assert(r.zoekwijze === "woorden + bronhouder", `zoekwijze ${String(r.zoekwijze)}`);
      assert(String(arr(r.datasets)[0]?.bron).startsWith("Groningen"), "first hit not from Groningen");
    },
  },
  {
    name: "search author",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { query: "verkiezingsuitslagen", author: "kiesraad" }));
      assert(Number(r.totaal) > 10, `totaal ${String(r.totaal)}`);
      assert(arr(r.datasets).every((d) => d.bron === "Kiesraad"), "non-Kiesraad hit");
    },
  },
  {
    name: "search top",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { query: "fijnstof", top: 3 }));
      assert(Number(r.totaal) > 10 && arr(r.datasets).length === 3, "wrong count");
    },
  },
  {
    name: "search theme + api",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { theme: "criminaliteit", apiOnly: true, top: 5 }));
      assert(
        arr(r.datasets).some((d) => ["politie-odata", "cbs-odata"].includes(String(obj(d.toegang).type))),
        "no StatLine table among criminaliteit API datasets",
      );
    },
  },
  {
    name: "search org + format",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { query: "gemeentegrenzen", org: "nationaalgeoregister-nl", formats: ["WFS"] }));
      assert(arr(r.datasets).every((d) => arr(d.formaten).includes("WFS" as never)), "a hit without WFS");
    },
  },
  {
    name: "search recent",
    async run() {
      const r = obj(await callTool("overheid_search_datasets", { org: "kiesraad", recent: true }));
      assert(Number(r.totaal) >= 1, "no kiesraad datasets");
    },
  },
  {
    name: "dataset pdok",
    async run() {
      const r = obj(await callTool("overheid_dataset", { id: PDOK_BG }));
      assert(obj(r.toegang).type === "ogc-api", `toegang ${JSON.stringify(r.toegang)}`);
      assert(arr(r.resources).length > 2, "few resources");
    },
  },
  {
    name: "route pdok api",
    async run() {
      const r = obj(await callTool("overheid_route", { question: "ligt dit in een Natura 2000-gebied" }));
      assert(arr(r.pdok)[0]?.endpoint === "https://api.pdok.nl/rvo/natura2000/ogc/v1", `pdok ${JSON.stringify(r.pdok ?? r.pdok_let)}`);
      assert(String(arr(r.advies)[0]).startsWith('Landelijke PDOK-API "Natura 2000"'), `advice ${String(arr(r.advies)[0])}`);
    },
  },
  {
    name: "query record with dead links",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "11058-indicatieve-aandachtsgebieden-funderingsproblematiek", limit: 2 }));
      assert(r.type === "ogc-api" && arr(r.rijen).length === 2, `type ${String(r.type)}`);
      assert(r.endpoint === "https://api.pdok.nl/rvo/indicatieve-aandachtsgebieden-funderingsproblematiek/ogc/v1", `endpoint ${String(r.endpoint)}`);
      assert(String(r.let).includes("dezelfde titel"), `let ${String(r.let)}`);
    },
  },
  {
    name: "dataset url",
    async run() {
      const r = obj(
        await callTool("overheid_dataset", {
          id: "https://data.overheid.nl/dataset/5251-geregistreerde-misdrijven--soort-misdrijf--wijk--buurt--maandcijfers",
        }),
      );
      assert(obj(r.toegang).tabel === "47022NED", `tabel ${String(obj(r.toegang).tabel)}`);
    },
  },
  {
    name: "sources",
    async run() {
      assert(arr(await callTool("overheid_sources")).length >= 15, "short registry");
      assert(arr(await callTool("overheid_sources", { query: "weer" }))[0]?.id === "knmi-klimatologie", "weer is not knmi-klimatologie");
    },
  },
  {
    name: "catalog overview",
    async run() {
      const r = obj(await callTool("overheid_catalog_overview"));
      assert(Number(r.totaal) > 15000, `totaal ${String(r.totaal)}`);
      assert(Number(obj(r.organisaties)["centraal-bureau-voor-de-statistiek"]) > 1000, "few CBS datasets");
    },
  },
  {
    // exact match: `~` (contains) scans all ~17 M RDW rows, 13-40 s cold (the SoQL for `~` is unit-tested)
    name: "query socrata count",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "m9d7-ebf2", filter: ["handelsbenaming=MODEL Y"], count: true }));
      assert(Number(r.totaal) > 10000, `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "query socrata schema via catalog",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "11398-open-data-rdw--keuringen", schema: true }));
      assert(arr(r.velden).some((v) => v.veld === "kenteken"), "no kenteken field");
    },
  },
  {
    name: "query socrata group",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "m9d7-ebf2", filter: ["datum_eerste_toelating>=20250101"], group: ["merk"], limit: 3 }));
      const rows = arr(r.rijen);
      assert(rows.length === 3 && Number(rows[0]?.aantal) > Number(rows[2]?.aantal), "group not ordered by count");
    },
  },
  {
    name: "query arcgis group",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: HILVERSUM, group: ["city"] }));
      assert(Number(arr(r.rijen)[0]?.aantal) > 10, "few points per city");
    },
  },
  {
    // the worked example in overheid_query's description: keep the two in step
    name: "query arcgis description example",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: HILVERSUM, filter: ["charging_points>=1"], group: ["city"] }));
      const rows = arr(r.rijen);
      assert(rows.length > 0 && typeof rows[0]?.city === "string" && Number(rows[0]?.aantal) > 0, "example gave no city counts");
    },
  },
  {
    name: "query arcgis rows",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: HILVERSUM, filter: ["charging_points>=1"], select: ["street", "charging_points"], limit: 3 }));
      const rows = arr(r.rijen);
      assert(rows.length === 3 && "street" in (rows[0] ?? {}), "wrong rows");
    },
  },
  {
    name: "query ogc cql2",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: PDOK_BG, layer: "gemeentegebied", filter: ["naam~berg"], select: ["naam"], limit: 50 }));
      assert(arr(r.rijen).some((x) => x.naam === "Hardenberg"), "Hardenberg missing");
    },
  },
  {
    name: "query ogc count",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: PDOK_BG, layer: "gemeentegebied", filter: ["ligt_in_provincie_naam=Utrecht"], count: true }));
      assert(r.totaal === 26, `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "query wfs count",
    async run() {
      const r = obj(
        await callTool("overheid_query", {
          dataset: "https://service.pdok.nl/kadaster/brk-bestuurlijke-gebieden/wfs/v1_0",
          layer: "Gemeentegebied",
          filter: ["ligtInProvincieNaam=Utrecht"],
          count: true,
        }),
      );
      assert(r.totaal === 26, `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "query gebied",
    async run() {
      const r = obj(
        await callTool("overheid_query", {
          dataset: "https://api.pdok.nl/kadaster/bag/ogc/v2/collections/verblijfsobject",
          type: "ogc-api",
          gebied: "Lombok Utrecht",
          geo: true,
          limit: 20,
        }),
      );
      assert(r.gebied === "Lombok-Oost Utrecht (buurt)", `gebied ${String(r.gebied)}`);
      const feats = arr(r.features);
      assert(feats.length > 0, "no features in Lombok-Oost");
      const u = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=Lombok-Oost%20Utrecht&fq=type:buurt&fl=geometrie_ll&rows=1";
      const doc = ((await (await fetch(u)).json()) as { response: { docs: { geometrie_ll: string }[] } }).response.docs[0];
      const area = parseWkt(doc?.geometrie_ll ?? "");
      assert(area !== null, "no Lombok-Oost polygon");
      for (const f of feats) {
        const [lon, lat] = (f.geometry as { coordinates: number[] }).coordinates as [number, number];
        assert(inPoly(lon, lat, area), `feature ${String(f.id)} at ${lon},${lat} is outside Lombok-Oost`);
      }
      const big = obj(await callTool("overheid_query", { dataset: PDOK_BG, layer: "gemeentegebied", gebied: "Utrecht", count: true }));
      assert(big.gebied === "Gemeente Utrecht (gemeente)", `gebied ${String(big.gebied)}`);
      // the neighbours lie in the envelope too, but the count is of what lies inside the boundary: Utrecht itself
      assert(big.totaal === 1, `totaal ${String(big.totaal)}`);
      const wfs = obj(
        await callTool("overheid_query", {
          dataset: "https://service.pdok.nl/kadaster/brk-bestuurlijke-gebieden/wfs/v1_0",
          layer: "Gemeentegebied",
          gebied: "Utrecht",
          count: true,
        }),
      );
      assert(wfs.totaal === 1, `wfs totaal ${String(wfs.totaal)}`);
    },
  },
  {
    name: "query wfs: the record's layer",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "83500-geluidhinder-door-bedrijven-en-industrie", limit: 2 }));
      assert(String(r.laag).startsWith("alo:"), `laag ${String(r.laag)}`);
      assert(arr(r.rijen).length === 2, "not two rows");
    },
  },
  {
    name: "query wfs: several layers in the record",
    async run() {
      await rejects(callTool("overheid_query", { dataset: "84238-geluidhinder-treinen-2024" }), /names several layers/);
    },
  },
  {
    // ArcGIS: GeoJSON is `GEOJSON` there, and application/json a refusal
    name: "query wfs: an ArcGIS server",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "83487-vigerende-peilgebieden-waterschap-rivierenland", limit: 1 }));
      assert(r.type === "wfs" && arr(r.rijen).length === 1, `type ${String(r.type)}`);
    },
  },
  {
    // the record's preview link carries maxFeatures: the same service as its named link
    name: "point: a record with a GetMap preview link",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "39078-peilbesluiten", point: "Cortgene 2, Alblasserdam" }));
      assert(r.type === "wms" && !String(r.endpoint).includes("maxFeatures"), `endpoint ${String(r.endpoint)}`);
    },
  },
  {
    name: "query csv",
    async run() {
      const r = obj(
        await callTool("overheid_query", {
          dataset: "immigratie-coa-opvang-en-onderdak-instroom",
          resource: "2024",
          filter: ["Totaal van=Jaar, Land van herkomst"],
          order: "Aantal ontvangen in opvang desc",
          limit: 3,
        }),
      );
      const rows = arr(r.rijen);
      const n = (x: Obj | undefined) => Number(x?.["Aantal ontvangen in opvang"]);
      assert(rows.length === 3 && n(rows[0]) >= n(rows[1]), "CSV rows not ordered");
    },
  },
  {
    name: "point: a heat map by dataset name (GeoServer raster)",
    async run() {
      const r = obj(await callTool("overheid_query", { dataset: "30398-stedelijk-hitte-eiland-effect--uhi--in-nederland", point: "136700,455850" }));
      assert(r.type === "wms" && Math.abs(Number(r.waarde) - 2.186876) < 1e-5, `waarde ${String(r.waarde)}`);
      assert(String(r.let).includes("eenheid en jaar"), `let ${String(r.let)}`);
    },
  },
  {
    name: "point: AHN height by URL and layer, and no data under a building (MapServer raster)",
    async run() {
      const ahn = { dataset: "https://service.pdok.nl/rws/ahn/wms/v1_0", layer: "dtm_05m" };
      const r = obj(await callTool("overheid_query", { ...ahn, point: "140000.25,455000.25" }));
      assert(Math.abs(Number(r.waarde) - 2.0363) < 1e-6, `waarde ${String(r.waarde)}`);
      const none = obj(await callTool("overheid_query", { ...ahn, point: "121392.52,487418.75" }));
      assert(none.waarde === null && String(none.let).includes("geen data"), `waarde ${String(none.waarde)}`);
    },
  },
  {
    name: "point: AHN height by WGS84 point, at a cell edge too (MapServer degree boxes)",
    async run() {
      const ahn = { dataset: "https://service.pdok.nl/rws/ahn/wms/v1_0", layer: "dtm_05m" };
      const at = async (point: string) => obj(await callTool("overheid_query", { ...ahn, point }));
      const utrecht = await at("52.0907,5.1214");
      assert(utrecht.waarde === null && String(utrecht.let).includes("geen data"), `waarde ${String(utrecht.waarde)}`);
      // 4 cm north and 2 cm south of the cell edge at latitude 52.0830653
      for (const [point, height] of [["52.0830657,5.168370866", 2.0363], ["52.0830651,5.168370866", 2.0371]] as const) {
        const r = await at(point);
        assert(Math.abs(Number(r.waarde) - height) < 1e-4, `${point}: waarde ${String(r.waarde)}`);
      }
    },
  },
  {
    name: "point: a polygon layer",
    async run() {
      const dataset = "81524-groenpercentage-per-gemeente-wijk-buurt";
      await rejects(callTool("overheid_query", { dataset, point: "52.0907,5.1214" }), /names several layers/);
      const r = obj(await callTool("overheid_query", { dataset, point: "52.0907,5.1214", layer: "rivm_2022_groenpercentage_kaart_per_gemeente" }));
      assert(Number(r.totaal) === 1 && JSON.stringify(r.objecten).includes("Utrecht"), `objecten ${JSON.stringify(r.objecten)}`);
    },
  },
  {
    name: "point: the ready call of every other map topic answers",
    async run() {
      // heat has its own case above, with a value
      const topics = (BRON_BY_ID.get("kaartlagen")?.onderwerpen ?? []).filter((o) => !o.dataset.startsWith("30398"));
      assert(topics.length === 3, `${topics.length} topics`);
      for (const { naam, dataset, layer } of topics) {
        const r = obj(await callTool("overheid_query", { dataset, point: "52.0907,5.1214", ...(layer ? { layer } : {}) }));
        assert(r.type === "wms" && (!layer || r.laag === layer) && ("waarde" in r || "waarden" in r || "objecten" in r), `${naam}: ${JSON.stringify(r).slice(0, 300)}`);
        const record = (await callTool("overheid_ckan", { action: "package_show", params: `id=${dataset}` })) as CkanPackage;
        const newer = wmsLinks(record).flatMap((l) => [l.naam, ...l.lagen]).filter((n) => isNewer(n, String(r.laag), Number(today().slice(0, 4))));
        assert(!newer.length, `${naam}: the record names a newer layer (${newer.join(", ")}) than the topic's "${String(r.laag)}": update KAART_ONDERWERPEN and the SKILL.md table`);
      }
    },
  },
  {
    name: "query sibling handoff",
    async run() {
      await rejects(callTool("overheid_query", { dataset: "5251-geregistreerde-misdrijven--soort-misdrijf--wijk--buurt--maandcijfers" }), /politie-data/);
    },
  },
  {
    name: "get rdw",
    async run() {
      const r = arr(await callTool("overheid_get", { url: "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=count(*)" }));
      assert(Number(r[0]?.count) > 1_000_000, `count ${String(r[0]?.count)}`);
    },
  },
  {
    name: "get luchtmeetnet",
    async run() {
      const r = obj(await callTool("overheid_get", { url: "https://api.luchtmeetnet.nl/open_api/stations?page=1" }));
      assert(arr(r.data).length > 0, "no stations");
    },
  },
  {
    name: "get post rws dd-api",
    async run() {
      const body = JSON.stringify({
        LocatieLijst: [{ Code: "hoekvanholland" }],
        AquoPlusWaarnemingMetadataLijst: [{ AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" } } }],
      });
      const r = obj(
        await callTool("overheid_get", { url: "https://ddapi20-waterwebservices.rijkswaterstaat.nl/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen", body }),
      );
      assert(r.Succesvol === true, `Succesvol ${String(r.Succesvol)}`);
      assert(arr(r.WaarnemingenLijst).length > 0, "no water level series for Hoek van Holland");
    },
  },
  {
    // both answer 406 to `Accept: application/json` alone (#228)
    name: "get text and csv from servers without json",
    async run() {
      const das = obj(await callTool("overheid_get", { url: "https://www.dinodata.nl/opendap/REGIS/REGIS.nc.das" }));
      assert(String(das.tekst).startsWith("Attributes {"), `no DAS text: ${String(das.tekst).slice(0, 100)}`);
      const csv = obj(await callTool("overheid_get", { url: "https://www.dinoloket.nl/uitgifteloket/api/ves/csv/W38B0022" }));
      assert(String(csv.tekst).includes("W38B0022"), `no CSV of W38B0022: ${String(csv.tekst).slice(0, 100)}`);
    },
  },
  {
    name: "get refuses private hosts",
    async run() {
      for (const url of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/"]) {
        let refused = false;
        try {
          await callTool("overheid_get", { url });
        } catch (e) {
          refused = /public/.test((e as Error).message);
        }
        assert(refused, `${url} was not refused`);
      }
    },
  },
  {
    name: "get knmi without a key: 401 with the no-key hint",
    async run() {
      try {
        await callTool("overheid_get", { url: "https://api.dataplatform.knmi.nl/open-data/v1/datasets/Actuele10mindataKNMIstations/versions/2/files?maxKeys=1" });
      } catch (e) {
        assert(e instanceof UpstreamError && (e.status === 401 || e.status === 403), `wrong error: ${(e as Error).message}`);
        assert(e.message.includes("does not support (yet)") && e.message.includes('overheid_sources query "knmi"'), `no hint: ${e.message}`);
        return;
      }
      throw new Error("KNMI answered without a key");
    },
  },
  {
    name: "ckan raw",
    async run() {
      const r = obj(await callTool("overheid_ckan", { action: "package_search", params: "q=luchtkwaliteit&rows=1&fl=name" }));
      assert(arr(r.results).length === 1, "not one result");
    },
  },
];
