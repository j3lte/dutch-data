/**
 * Every reader of a count against an answer with status 200 that does not hold it. None of them may say 0 then: that
 * would be a number that we made up. The servers send the 0 themselves (`"@odata.count":0`, `{"count":0}`).
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../src/core/errors.ts";
import { query } from "../../src/sources/overheid/query.ts";
import { findAssets } from "../../src/sources/rws/assets.ts";
import { count } from "../../src/sources/tk/odata.ts";
import { json, runDriven, type Route, type TestServices, world } from "../support/effect.ts";

const LAYER = "https://93.184.216.34/arcgis/rest/services/L/FeatureServer/0";

interface Reader {
  name: string;
  source: string;
  /** The number the reader gives. */
  read: Effect.Effect<number | undefined, unknown, TestServices>;
  /** The server's answer with this count; without it when undefined. */
  answer: (n: unknown) => Record<string, unknown>;
}

function assets(alleenAantal: boolean): Reader["read"] {
  return Effect.map(findAssets({ soort: "tunnel", alleenAantal, limit: 5 }), (r) => r.aantal);
}

function layer(agg?: { fn: "sum"; veld: string }): Reader["read"] {
  return Effect.map(query("arcgis", LAYER, { filters: [], limit: 5, count: true, ...(agg ? { agg } : {}) }), (r) => r.totaal);
}

const arcgis: Reader["answer"] = (n) => (n === undefined ? {} : { count: n });
const READERS: Reader[] = [
  { name: "tk: a count", source: "tk", read: count("Zaak", undefined, 60), answer: (n) => ({ value: [], ...(n === undefined ? {} : { "@odata.count": n }) }) },
  { name: "overheid: the count of an ArcGIS layer", source: "overheid", read: layer(), answer: arcgis },
  { name: "overheid: the count beside a sum", source: "overheid", read: layer({ fn: "sum", veld: "n" }), answer: arcgis },
  { name: "rws: the number of objects", source: "rws", read: assets(true), answer: arcgis },
  { name: "rws: the number beside a list", source: "rws", read: assets(false), answer: arcgis },
];

/** `body` for the request that asks the count; a layer description or rows for any other. */
function counting(body: () => Record<string, unknown>): Route {
  return (u, call) => {
    const p = new URLSearchParams(call.body || u.search);
    if (p.has("$count") || p.has("returnCountOnly")) return json(body());
    return json(u.pathname.endsWith("/query") ? { features: [{ attributes: { n: 1 } }] } : { name: "l", fields: [] });
  };
}

describe.each(READERS)("$name", ({ source, read, answer }) => {
  test.each([["nothing", undefined], ["null", null], ["a text", "many"]])("%s in place of the count is a refusal: not stored, not counted for the cutoff", async (_name, bad) => {
    let sent: unknown = bad;
    const got = await runDriven(
      Effect.gen(function* () {
        // one more than the failures that open the cutoff
        const failed = yield* Effect.all(Array.from({ length: 6 }, () => Effect.flip(read)));
        sent = 7;
        return { failed, after: yield* read };
      }),
      { route: counting(() => answer(sent)) },
    );
    for (const e of got.failed) {
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e).toMatchObject({ source, status: 200, reason: "refused", message: expect.stringMatching(/^no count in the answer from [\w.]+$/) });
    }
    expect(got.after).toBe(7);
  });

  test("a 0 that the server sends stays 0, and is stored", async () => {
    const got = await runDriven(
      Effect.gen(function* () {
        const first = yield* read;
        const asked = world().calls.length;
        return { first, second: yield* read, again: world().calls.length - asked };
      }),
      { route: counting(() => answer(0)) },
    );
    expect(got).toEqual({ first: 0, second: 0, again: 0 });
  });
});
