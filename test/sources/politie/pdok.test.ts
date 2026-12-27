/** PDOK boundaries for politie: what a refusal of the WFS says. */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { boundaries } from "../../../src/sources/politie/pdok.ts";
import { runTest, text } from "../../support/effect.ts";

test("a WFS report with an error status shows its text, for the features and for the capabilities", async () => {
  const report = '<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception><ows:ExceptionText>No such property</ows:ExceptionText></ows:Exception></ows:ExceptionReport>';
  const route = (u: URL) => (u.searchParams.get("request") === "GetCapabilities" ? text("<x/>") : new Response(report, { status: 400, statusText: "Bad Request" }));
  for (const r of [route, () => new Response(report, { status: 400, statusText: "Bad Request" })])
    expect(await runTest(Effect.flip(boundaries("GM", undefined, 3)), { route: r })).toMatchObject({ status: 400, reason: "status", message: "400 Bad Request: No such property" });
});
