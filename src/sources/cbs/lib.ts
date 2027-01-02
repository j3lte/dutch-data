/**
 * CBS StatLine client: the stable surface other sources (politie) build on. Everything goes through the `cbs`
 * cache file (metadata, code lists, catalog) and the shared http client; there are no global flags.
 *
 * Every call is an Effect (services: Upstream, Cache, Memo):
 *
 *   const q = yield* buildQuery("03759ned", { RegioS: "GM0363,GM0344", Perioden: "2020..2025" }, "M000352");
 *   const r = yield* run(q);         // { tabel, titel, bron, vast, kolommen, rijen, … }
 *   const k = Object.keys(r.kolommen)[0];  // column key of M000352
 *
 * Two backends, one normalized model:
 *  - v4  https://datasets.cbs.nl/odata/v1/CBS/<id>   (preferred: real `in`/ranges, $count with filter,
 *        server-side $orderby+$top on Value, 100 000 observations per page, code hierarchies)
 *  - v3  https://opendata.cbs.nl/ODataApi|ODataFeed  (English tables, tables missing in v4) and
 *        https://dataderden.cbs.nl (third-party catalogs such as Politie). Quirks: padded keys,
 *        ≤10 000 rows per ODataApi call, broken ranges, $orderby ignored.
 */
export { catalog, catalogDerden, findTable, latestTable, searchCatalog } from "./catalog.ts";
export { CBS, CBS_MAX_BYTES, CBS_TIMEOUT_MS, SOURCE_ID, V3_HOSTS, V4, type CbsError } from "./http.ts";
export { getCodes, getMeta, type MetaError, type MetaServices } from "./meta.ts";
export { buildQuery, plan, run, valuesRead, type BuildOptions, type Plan } from "./query.ts";
export { MAX_VALUES } from "../../core/value-limit.ts";
export { gebieden, regionMembers, type Gebied } from "./regions.ts";
export { isGeo, isTime, matchCode } from "./select.ts";
export type { CatEntry, Cell, Code, CodeList, Column, Dim, Measure, Meta, Query, Result, Row } from "./types.ts";
export { vastCode } from "./util.ts";
export { capAsUpstream, CapError, capRefusal, V3_CAP, v3Fetch, type V3Options } from "./v3.ts";
export { herindelingenByCode, herindelingenOf, type Herindeling } from "./herindeling.ts";
export { memberSum, nearestYear, populationOf, type Members, type Population } from "./population.ts";
