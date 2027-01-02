/**
 * Readers of a list or a count against the two answers that look alike: the one a server sends when nothing matches, and
 * the same answer with its list or its count missing. The first is a real "none", the second says nothing at all: it is
 * refused and not stored. The OData lists are in odata-pages.test.ts, the single counts in counts.test.ts.
 *
 * `none` is the answer as the server sent it on 2027-01-02 or as it stands in a fixture, with long lists of links left
 * out. The few that nobody has seen are marked `unseen` and follow the description of the API.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { CacheStore } from "../../src/core/cache/store.ts";
import { UpstreamError } from "../../src/core/errors.ts";
import { searchRun as algoritmes } from "../../src/sources/algoritmes/search.ts";
import { datasets, search as duoSearch } from "../../src/sources/duo/client.ts";
import { pages as luchtPages } from "../../src/sources/lucht/client.ts";
import { forecastRun } from "../../src/sources/lucht/forecast.ts";
import { arcgis, arcgisSchema } from "../../src/sources/overheid/arcgis.ts";
import { packageSearch } from "../../src/sources/overheid/catalog.ts";
import { ogc } from "../../src/sources/overheid/ogc.ts";
import { socrata } from "../../src/sources/overheid/socrata.ts";
import { wfs } from "../../src/sources/overheid/wfs.ts";
import { pdokAddress } from "../../src/sources/pdok/address.ts";
import { pdokFeatures } from "../../src/sources/pdok/features.ts";
import { bureaus, cases, nieuws, wijkagent } from "../../src/sources/politie/live.ts";
import { boundaries } from "../../src/sources/politie/pdok.ts";
import { searchRun as raad } from "../../src/sources/raad/search.ts";
import { fleetCount } from "../../src/sources/rdw/fleet.ts";
import { zoekRechters } from "../../src/sources/rechtspraak/judges.ts";
import { count as rulings } from "../../src/sources/rechtspraak/search.ts";
import { accidentFeatures, accidentHits, gemeenteOf } from "../../src/sources/rws/bron.ts";
import { gdrQuery } from "../../src/sources/shared/gdr.ts";
import { fetchKoopSru, fetchKoopTerms, KOOP_SRU, numberOfRecords } from "../../src/sources/shared/koop-sru.ts";
import { locateArea, reverseAt, searchFree } from "../../src/sources/shared/pdok.ts";
import { listPage } from "../../src/sources/tenderned/search.ts";
import { ddAgenda, ddPeople } from "../../src/sources/tk/debatdirect.ts";
import { liveFind } from "../../src/sources/wetten/sru.ts";
import { search as wooSearch, searchRoute } from "../../src/sources/woo/client.ts";
import { fetchRecord } from "../../src/sources/woo/detail.ts";
import { json, type Route, runDriven, type TestServices, text, world } from "../support/effect.ts";

const IP = "https://93.184.216.34";
const PDOK = { source: "pdok", breakerKey: "pdok" };
const GDR = { source: "rws", breakerKey: "rws-gdr" };
const KOOP = { source: "bekendmakingen", breakerKey: "koop-sru" };
const QUERY = { filters: [], limit: 5 };
const FEATURES = '{"type":"FeatureCollection","features":[],"numberReturned":0}';
const LOCATIESERVER = '{"response":{"numFound":0,"start":0,"maxScore":0,"numFoundExact":true,"docs":[]}}';
const ADDRESS = readFileSync(join(import.meta.dir, "../fixtures/pdok/free-dam1.json"), "utf8");
const KOOP_EMPTY = readFileSync(join(import.meta.dir, "../fixtures/bekendmakingen/empty.xml"), "utf8");
const KOOP_FACET = '<sru:searchRetrieveResponse><sru:numberOfRecords>16031</sru:numberOfRecords><sru:facetedResults><facet:facet><facet:index>w.activiteit</facet:index><facet:terms/></facet:facet></sru:facetedResults></sru:searchRetrieveResponse>';

const FEED_EMPTY = `<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">Rechtspraak Open Data (Uitspraken)</title><subtitle type="text">Aantal gevonden ECLI's: 0</subtitle></feed>`;

interface Reader {
  name: string;
  source: string;
  read: Effect.Effect<unknown, unknown, TestServices>;
  /** The answer of the server when nothing matches. */
  none: string;
  /** What the reader makes of it. */
  gives: unknown;
  /** What may not be missing: the path of a field, or a piece of XML. */
  needs: readonly (string | RegExp)[];
  /** The answers of the requests that come before the one for the list. */
  before?: Route;
  /** No empty answer of this server was ever seen. */
  unseen?: true;
}

const READERS: readonly Reader[] = [
  { name: "algoritmes: a search", source: "algoritmes", read: algoritmes({ zoek: "qqxx", limit: 5, pagina: 1 }), none: '{"results":[],"total_count":0,"filter_data":{"organisationtype":[],"organisation":[]},"selected_filters":[]}', gives: { totaal: 0 }, needs: ["results", "total_count", "filter_data"] },
  { name: "bekendmakingen: a search", source: "bekendmakingen", read: Effect.map(fetchKoopSru(KOOP, KOOP_SRU, "hint"), numberOfRecords), none: KOOP_EMPTY, gives: 0, needs: [/<sru:numberOfRecords>\d+<\/sru:numberOfRecords>/] },
  { name: "bekendmakingen: a facet without terms", source: "bekendmakingen", read: fetchKoopTerms(KOOP, KOOP_SRU, "hint"), none: KOOP_FACET, gives: { totaal: 16_031, terms: [] }, needs: [/<sru:numberOfRecords>\d+<\/sru:numberOfRecords>/, /<facet:facet>.*<\/facet:facet>/] },
  { name: "duo: the datasets", source: "duo", read: datasets(), none: '{"success":true,"result":{"count":0,"results":[]}}', gives: [], needs: ["result", "result.results"], unseen: true },
  { name: "duo: the rows of a table", source: "duo", read: duoSearch("t", { limit: 5 }), none: '{"success":true,"result":{"fields":[{"id":"_id"},{"id":"PLAATS"}],"records":[],"total":0}}', gives: { total: 0, fields: ["PLAATS"], records: [] }, needs: ["result", "result.fields", "result.records", "result.total"] },
  { name: "lucht: a paged list", source: "lucht", read: luchtPages("/measurements", {}, { cache: { key: "m", ttlSeconds: 60 } }), none: '{"pagination": {"last_page": 0, "first_page": 1, "prev_page": 1, "current_page": 1, "page_list": [], "next_page": 0}, "data": []}', gives: [], needs: ["data", "pagination", "pagination.last_page"] },
  // asked for a point in the Atlantic Ocean
  { name: "lucht: the forecast", source: "lucht", read: Effect.catchTag(forecastRun("52.37,4.89"), "ToolInputError", Effect.succeed), none: '{"data": []}', gives: { _tag: "ToolInputError" }, needs: ["data"], before: (u) => (u.hostname === "api.pdok.nl" ? text(LOCATIESERVER) : undefined) },
  { name: "overheid: rows of ArcGIS", source: "overheid", read: arcgis(`${IP}/arcgis/rest/services/L/FeatureServer/0`, QUERY), none: '{"displayFieldName":"naam","fields":[{"name":"naam","type":"esriFieldTypeString"}],"features":[]}', gives: { rijen: [] }, needs: ["features"], before: (u) => (u.pathname.endsWith("/query") ? undefined : json({ name: "l", fields: [] })) },
  // a service and a collection to choose from, which hold no rows
  { name: "overheid: the layers of ArcGIS", source: "overheid", read: arcgis(`${IP}/arcgis/rest/services/L/FeatureServer`, QUERY), none: '{"layers":[{"id":0,"name":"l"}]}', gives: { rijen: [] }, needs: ["layers"], before: (u) => (u.pathname.endsWith("/query") ? json({ features: [] }) : u.pathname.endsWith("/0") ? json({ name: "l", fields: [] }) : undefined) },
  // a group layer
  { name: "overheid: the fields of an ArcGIS layer", source: "overheid", read: arcgisSchema(`${IP}/arcgis/rest/services/L/FeatureServer/0`), none: '{"id":0,"name":"l","type":"Group Layer","fields":null}', gives: { velden: [] }, needs: ["fields"] },
  { name: "overheid: the collections of an OGC API", source: "overheid", read: ogc(`${IP}/ogc/v1`, QUERY), none: '{"collections":[{"id":"c","title":"C"}]}', gives: { rijen: [] }, needs: ["collections"], before: (u) => (u.pathname.endsWith("/conformance") ? json({ conformsTo: [] }) : u.pathname.endsWith("/items") ? text(FEATURES) : undefined) },
  { name: "overheid: rows of an OGC API", source: "overheid", read: ogc(`${IP}/ogc/v1/collections/c`, QUERY), none: FEATURES, gives: { rijen: [] }, needs: ["features"], before: (u) => (u.pathname.endsWith("/conformance") ? json({ conformsTo: [] }) : undefined) },
  { name: "overheid: rows of a WFS", source: "overheid", read: wfs(`${IP}/wfs`, QUERY), none: '{"type":"FeatureCollection","name":"gemeente_gegeneraliseerd","features":[]}', gives: { rijen: [] }, needs: ["features"], before: (u) => (u.searchParams.get("request") === "GetCapabilities" ? text("<FeatureType><Name>t</Name></FeatureType>", 200, "application/xml") : undefined) },
  { name: "overheid: a count of Socrata", source: "overheid", read: socrata("https://opendata.rdw.nl/resource/m9d7-ebf2.json", { ...QUERY, count: true }), none: '[{"aantal":"0"}]', gives: { totaal: 0 }, needs: ["0", "0.aantal"] },
  { name: "overheid: the catalog", source: "overheid", read: packageSearch({ q: "qqxx" }), none: '{"success":true,"result":{"count":0,"sort":"score desc","facets":{},"results":[],"search_facets":{}}}', gives: { count: 0, results: [] }, needs: ["result", "result.count", "result.results", "result.search_facets"] },
  { name: "pdok: a search", source: "pdok", read: searchFree(PDOK, { q: "qqxx" }), none: LOCATIESERVER, gives: { docs: [] }, needs: ["response", "response.docs", "response.numFound"] },
  { name: "pdok: an area", source: "pdok", read: Effect.catchTag(locateArea(PDOK, "Qqxx"), "ToolInputError", Effect.succeed), none: LOCATIESERVER, gives: { _tag: "ToolInputError" }, needs: ["response", "response.docs"] },
  { name: "pdok: what stands at a point", source: "pdok", read: reverseAt(PDOK, { lat: 54.9, lon: 3.4 }, ["adres"], { fl: "id", rows: 1 }), none: LOCATIESERVER, gives: [], needs: ["response", "response.docs"], unseen: true },
  { name: "pdok: panden", source: "pdok", read: pdokFeatures({ collectie: "pand", bbox: [4.9, 52.3, 4.901, 52.301], straalM: 50, geometrie: false, crs: "wgs84", limit: 5 }), none: FEATURES, gives: { aantal: 0, items: [] }, needs: ["features"] },
  { name: "politie: boundaries", source: "politie", read: Effect.map(boundaries("GM", undefined, 3), (r) => r.feats), none: '{"type":"FeatureCollection","name":"gemeente_gegeneraliseerd","features":[]}', gives: [], needs: ["features"], before: (u) => (u.searchParams.get("request") === "GetCapabilities" ? text("<x/>") : undefined) },
  { name: "raad: a search", source: "raad", read: raad({ zoek: "qqxx", sorteer: "nieuw", limit: 5 }), none: '{"results":[],"totalCount":0,"totalIsApproximate":false,"reachableCount":0,"hasMore":false}', gives: { totaal: 0 }, needs: ["results", "totalCount"] },
  { name: "rdw: no groups", source: "rdw", read: fleetCount({ dataset: "voertuigen", top: 5 }), none: "[]", gives: { totaal: 0 }, needs: [] },
  // a group that is there has its count
  { name: "rdw: a count per group", source: "rdw", read: fleetCount({ dataset: "voertuigen", top: 5 }), none: '[{"voertuigsoort":"Bus","aantal":"3"}]', gives: { totaal: 3 }, needs: ["0.aantal"] },
  { name: "rechtspraak: judges", source: "rechtspraak", read: zoekRechters("qqxx"), none: '{"count":0,"data":[]}', gives: { totaal: 0 }, needs: ["count"] },
  { name: "rechtspraak: judges that are there", source: "rechtspraak", read: zoekRechters("qqxx"), none: '{"count":1,"data":[{"id":"a","toon_naam":"A"}]}', gives: { totaal: 1 }, needs: ["data"] },
  // a 0 needs no list
  { name: "rechtspraak: no judges and no list", source: "rechtspraak", read: zoekRechters("qqxx"), none: '{"count":0}', gives: { totaal: 0, rechters: [] }, needs: ["count"], unseen: true },
  { name: "rechtspraak: the number of rulings", source: "rechtspraak", read: rulings({ type: "Uitspraak" }), none: FEED_EMPTY, gives: 0, needs: [/Aantal gevonden ECLI's: 0/] },
  { name: "rws: objects", source: "rws", read: gdrQuery(GDR, { service: "s", layer: 0, where: "1=1", outFields: ["*"] }, { ttlSeconds: 60 }), none: '{"displayFieldName":"complex_naam","fieldAliases":{"naam":"naam"},"fields":[{"name":"naam","type":"esriFieldTypeString","alias":"naam","length":100}],"features":[]}', gives: { features: [], more: false }, needs: ["features"] },
  { name: "rws: accidents", source: "rws", read: accidentFeatures("ongevallen_2024", "a='b'", 5), none: '{"type":"FeatureCollection","features":[],"totalFeatures":0,"numberMatched":0,"numberReturned":0}', gives: [], needs: ["features"] },
  { name: "rws: the number of accidents", source: "rws", read: accidentHits("ongevallen_2024", "a='b'"), none: '<wfs:FeatureCollection numberMatched="0" numberReturned="0"/>', gives: 0, needs: [/numberMatched="0" /] },
  { name: "rws: a gemeente", source: "rws", read: gemeenteOf("Qqxx"), none: LOCATIESERVER, gives: { naam: "Qqxx", code: null }, needs: ["response", "response.docs"] },
  { name: "tenderned: a search", source: "tenderned", read: listPage([], 0, 1, false), none: '{"content":[],"first":true,"last":true,"totalElements":0,"totalPages":0,"size":1,"numberOfElements":0,"number":0}', gives: { content: [], totalElements: 0 }, needs: ["content", "totalElements"] },
  { name: "tk: the debates of a day", source: "tk", read: ddAgenda("2026-12-27"), none: '{"date":"2026-12-27","currentDate":"2027-01-02","debates":[],"liveNotifications":[],"categories":[],"documents":[]}', gives: [], needs: ["debates"] },
  // never empty: a Sunday and a day in 2012 give everybody too
  { name: "tk: the people of a day", source: "tk", read: Effect.map(ddPeople("2026-12-27"), (people) => [...people.values()]), none: '{"date":"2026-12-27","politicians":[{"id":"a","name":"A","partyId":"p","title":"Tweede Kamerlid"}],"parties":[{"id":"p","shorthand":"P"}]}', gives: [{ naam: "A", fractie: "P", functie: null }], needs: ["politicians", "parties"] },
  { name: "wetten: a search", source: "wetten", read: liveFind({ query: "qqxx", peildatum: "2027-01-02", max: 5 }), none: '<?xml version="1.0"?><searchRetrieveResponse xmlns="http://docs.oasis-open.org/ns/search-ws/sruResponse"><version>2.0</version><numberOfRecords>0</numberOfRecords><records/></searchRetrieveResponse>', gives: { versions: [], totaal: 0 }, needs: [/<numberOfRecords>0<\/numberOfRecords>/] },
  { name: "woo: a search", source: "woo", read: wooSearch(new URLSearchParams(), searchRoute("t", new URLSearchParams())), none: '{"filters":{"beschikbaarSinds":[],"documentsoort":[],"informatiecategorie":[],"organisatie":[],"thema":[]},"resultaten":[],"totaal":0}', gives: { totaal: 0 }, needs: ["resultaten", "totaal", "filters"] },
  { name: "woo: a document without files", source: "woo", read: fetchRecord("x"), none: '{"document":{"titelcollectie":{"officieleTitel":"T"}},"versies":[{"nummer":1,"openbaarmakingsdatum":"2025-04-04","bestanden":[]}]}', gives: { titel: "T", datum: "2025-04-04", bestanden: [] }, needs: ["document", "versies", "versies.0.bestanden"] },
];

/** api.politie.nl has no empty list: it answers 204 without a body (asked for stations and wijkagenten at sea). */
const POLITIE: readonly { name: string; read: Reader["read"]; list: string; gives: unknown }[] = [
  { name: "politie: wanted", read: cases("gezocht", { top: 5 }), list: "documenten", gives: { totaal: 0, items: [] } },
  { name: "politie: missing", read: cases("vermist", { top: 5 }), list: "documenten", gives: { totaal: 0, items: [] } },
  { name: "politie: news", read: nieuws({ top: 5 }), list: "nieuwsberichten", gives: { items: [] } },
  { name: "politie: stations", read: bureaus("52.37,4.89", 2, 5), list: "politiebureaus", gives: { bureaus: [] } },
  { name: "politie: wijkagenten", read: wijkagent("52.37,4.89", 5), list: "wijkagenten", gives: { wijkagenten: [] } },
];

function withoutField(body: string, path: string): string {
  const answer = JSON.parse(body) as Record<string, unknown>;
  const keys = path.split(".");
  const last = keys.pop() as string;
  let at: Record<string, unknown> = answer;
  for (const k of keys) at = at[k] as Record<string, unknown>;
  expect(at).toHaveProperty([last]);
  // a hole in a list is no answer of any server: an empty list is
  if (Array.isArray(at)) at.splice(Number(last), 1);
  else delete at[last];
  return JSON.stringify(answer);
}

/** `body` without the field or the piece of XML; it must have been there. */
function without(body: string, need: string | RegExp): string {
  if (typeof need === "string") return withoutField(body, need);
  expect(body).toMatch(need);
  return body.replace(need, "");
}

function serving(r: Reader, body: () => string): Route {
  return async (u, call) => (await r.before?.(u, call)) ?? text(body());
}

describe.each(READERS)("$name", (reader) => {
  test("the answer of the server for nothing found is a result", async () => {
    const got = await runDriven(reader.read, { route: serving(reader, () => reader.none) });
    expect({ got }).toMatchObject({ got: reader.gives });
  });

  test.each(reader.needs.map((need) => ({ need })))("without $need it is refused and not stored", async ({ need }) => {
    let body = without(reader.none, need);
    const got = await runDriven(
      Effect.gen(function* () {
        // one more than the failures that open the cutoff
        const failed = yield* Effect.all(Array.from({ length: 6 }, () => Effect.flip(reader.read)));
        body = reader.none;
        return { failed, after: yield* reader.read };
      }),
      { route: serving(reader, () => body) },
    );
    for (const e of got.failed) {
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e).toMatchObject({ source: reader.source, status: 200, reason: "refused" });
    }
    expect({ got: got.after }).toMatchObject({ got: reader.gives });
  });
});

// the stations have no total, and the news shows none
test.each(POLITIE.filter((r) => r.list === "documenten"))("$name without their total: the total is not known", async ({ read }) => {
  const got = await runDriven(read, { route: () => json({ iterator: { offset: 0, last: true }, documenten: [{ uid: "a", titel: "b" }] }) });
  expect(got).toMatchObject({ totaal: null, getoond: 1 });
});

describe.each(POLITIE)("$name", ({ read, list, gives }) => {
  const iterator = { offset: 0, last: true };
  const served = (answer: () => Response): Route => (u) => (u.hostname === "api.pdok.nl" ? text(LOCATIESERVER) : answer());

  test.each([["204 without a body", () => new Response(null, { status: 204 })], ["an empty list", () => json({ iterator, [list]: [] })]])("%s is nothing found", async (_name, answer) => {
    expect(await runDriven(read, { route: served(answer) })).toMatchObject(gives as object);
  });

  test("a 200 without the list is refused and not stored", async () => {
    let body: object = { iterator };
    const got = await runDriven(
      Effect.gen(function* () {
        const failed = yield* Effect.all(Array.from({ length: 6 }, () => Effect.flip(read)));
        body = { iterator, [list]: [] };
        return { failed, after: yield* read };
      }),
      { route: served(() => json(body)) },
    );
    for (const e of got.failed) expect(e).toMatchObject({ _tag: "UpstreamError", source: "politie", status: 200, reason: "refused" });
    expect(got.after).toMatchObject(gives as object);
  });
});

test("politie: a stored answer without its list (an older version kept them) is asked again", async () => {
  const read = wijkagent("52.37,4.89", 5);
  const asked = () => world().calls.filter((c) => c.url.includes("/v4/wijkagenten"));
  const got = await runDriven(
    Effect.gen(function* () {
      yield* read;
      const store = yield* CacheStore;
      const key = `papi:${asked()[0]?.url}`;
      const row = yield* store.get("politie", key);
      if (!row) throw new Error(`nothing stored under ${key}`);
      yield* store.put("politie", { ...row, body: '{"iterator":{"total":3}}' });
      return yield* read;
    }),
    { route: (u) => (u.hostname === "api.pdok.nl" ? text(LOCATIESERVER) : json({ wijkagenten: [{ naam: "Agent" }] })) },
  );
  expect(got.wijkagenten).toHaveLength(1);
  expect(asked()).toHaveLength(2);
});

const AREA: Route = (u) => (u.hostname === "api.pdok.nl" ? text(LOCATIESERVER) : undefined);
const DAM: Route = (u) => (u.pathname.endsWith("/free") ? text(ADDRESS) : undefined);
// the servers never send these; a reader that crashes on one makes the tool say "Internal error"
test.each<Pick<Reader, "name" | "read" | "before"> & { body: string }>([
  { name: "lucht: a null", read: forecastRun("52.37,4.89"), body: "null", before: AREA },
  { name: "overheid: a null for an ArcGIS layer", read: arcgisSchema(`${IP}/arcgis/rest/services/L/FeatureServer/0`), body: "null" },
  { name: "overheid: fields that are no list", read: arcgisSchema(`${IP}/arcgis/rest/services/L/FeatureServer/0`), body: '{"name":"l","fields":{}}' },
  { name: "tk: a day without politicians", read: ddPeople("2026-12-27"), body: '{"politicians":[],"parties":[]}' },
  { name: "tk: a null for the people of a day", read: ddPeople("2026-12-27"), body: "null" },
  { name: "pdok: a null for a BAG object", read: pdokAddress({ adres: "Dam 1, Amsterdam", geometrie: false }), body: "null", before: DAM },
])("$name is refused", async ({ read, body, before }) => {
  const e = await runDriven(Effect.flip(read), { route: async (u, c) => (await before?.(u, c)) ?? text(body) });
  expect(e).toMatchObject({ _tag: "UpstreamError", status: 200, reason: "refused" });
});
