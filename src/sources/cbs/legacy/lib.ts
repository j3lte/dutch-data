/**
 * LEGACY (Promise) copy of the CBS client, kept only for the not yet converted politie source: removed when politie
 * moves to the Effect cbs surface in ../lib.ts (Task 20). Do not change or extend.
 *
 * CBS StatLine client: the stable surface other sources (politie) build on. Everything goes through the `cbs`
 * cache file (metadata, code lists, catalog) and the shared http client; there are no global flags.
 *
 *   const q = await buildQuery("03759ned", { RegioS: "GM0363,GM0344", Perioden: "2020..2025" }, "M000352");
 *   const r = await run(q);          // { tabel, titel, bron, vast, kolommen, rijen, … }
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
export { CBS, SOURCE_ID, V3_HOSTS, V4 } from "./http.ts";
export { getCodes, getMeta } from "./meta.ts";
export { buildQuery, run, type BuildOptions } from "./query.ts";
export { gebieden, regionMembers, type Gebied } from "./regions.ts";
export { isGeo, isTime, matchCode } from "./select.ts";
export type { CatEntry, Cell, Code, CodeList, Column, Dim, Measure, Meta, Query, Result, Row } from "../types.ts";
export { vastCode } from "../util.ts";
export { capRefusal, V3_CAP, v3Fetch } from "./v3.ts";
