/**
 * Every reader of an OData list against an answer with status 200 that holds no rows: an error, or a body without its
 * `value` list. None of them may take that for "there is nothing", and nothing of it may be stored. The check itself is
 * in test/core/odata.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { CacheStore } from "../../src/core/cache/store.ts";
import { UpstreamError } from "../../src/core/errors.ts";
import { catalog, catalogDerden, searchDescriptions } from "../../src/sources/cbs/catalog.ts";
import { rawQuery } from "../../src/sources/cbs/explore.ts";
import { CBS, v4All } from "../../src/sources/cbs/http.ts";
import { v3Fetch } from "../../src/sources/cbs/v3.ts";
import { rows as politieRows } from "../../src/sources/politie/client.ts";
import { dim, props, tableInfo } from "../../src/sources/politie/meta.ts";
import { catalogRows, codes, dataRows } from "../../src/sources/rivm/client.ts";
import { applyPages, count, list } from "../../src/sources/tk/odata.ts";
import { json, runTest, type TestServices } from "../support/effect.ts";

const V3 = "https://opendata.cbs.nl/ODataApi/OData/T/TypedDataSet?$format=json";

const READERS: [string, string, Effect.Effect<unknown, unknown, TestServices>][] = [
  ["cbs: the catalog", "cbs", catalog()],
  ["cbs: the catalog of third parties", "cbs", catalogDerden()],
  ["cbs: the search in descriptions", "cbs", searchDescriptions("werkloosheid")],
  ["cbs: v4 observations", "cbs", v4All("https://datasets.cbs.nl/odata/v1/CBS/T/Observations")],
  ["cbs: v3 rows", "cbs", v3Fetch(V3, CBS)],
  ["cbs: v3 rows of the feed", "cbs", v3Fetch(V3, { ...CBS, feed: true })],
  ["politie: columns", "politie", props("47013NED")],
  ["politie: codes", "politie", dim("47013NED", "RegioS")],
  ["politie: what a table is", "politie", tableInfo("47013NED")],
  ["politie: figures", "politie", politieRows("47013NED", "TypedDataSet", {}, { ttl: 60 })],
  ["rivm: figures", "rivm", dataRows("T", "x eq 'y'", ["A"])],
  ["rivm: codes", "rivm", codes("T", "RegioS")],
  ["rivm: the catalog", "rivm", catalogRows()],
  ["tk: a list", "tk", list("Zaak", {}, 25, 60)],
  ["tk: groups", "tk", applyPages("Zaak", {}, 25, 60)],
  ["tk: a count", "tk", count("Zaak", undefined, 60)],
];

describe.each(READERS)("%s", (_name, source, read) => {
  test.each([
    ["without a value list", {}],
    ["with an error", { error: { message: "time limit" } }],
    ["with an error of v3", { "odata.error": { message: { value: "time limit" } } }],
    ["with rows and an error", { value: [], "@odata.count": 0, error: { message: "time limit" } }],
  ])("an answer %s is no answer, and is not stored", async (_body, body) => {
    const got = await runTest(
      Effect.gen(function* () {
        const e = yield* Effect.flip(read);
        const entries = (yield* (yield* CacheStore).stats(source)).map((s) => s.entries);
        return { e, entries };
      }),
      { route: () => json(body) },
    );
    expect(got.e).toBeInstanceOf(UpstreamError);
    expect(got.e).toMatchObject({ source, status: 200, reason: "refused" });
    expect(got.entries).toEqual([0]);
  });
});

// tk_raw has the same cases in tk/effect-tools.test.ts
describe.each([["v4", "CBS/T/Properties"], ["v3", "https://opendata.cbs.nl/ODataApi/OData/T/TableInfos"]])("cbs_raw on %s", (_name, path) => {
  test.each([[{}], [null], [{ "@odata.context": "x" }], [{ "odata.metadata": "x" }]])("%j is no answer, and is not stored", async (body) => {
    let sent: unknown = body;
    const got = await runTest(
      Effect.gen(function* () {
        const e = yield* Effect.flip(rawQuery(path, undefined));
        sent = { Title: "T" };
        return { e, next: yield* rawQuery(path, undefined) };
      }),
      { route: () => json(sent) },
    );
    expect(got.e).toMatchObject({ source: "cbs", status: 200, reason: "refused" });
    expect(got.next).toMatchObject({ waarde: { Title: "T" } });
  });
});
