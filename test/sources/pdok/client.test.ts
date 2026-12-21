import { describe, expect, test } from "bun:test";
import { LOC_CALLER, neitherPointNorAddress } from "../../../src/sources/pdok/client.ts";
import { findAddressDoc } from "../../../src/sources/shared/pdok.ts";
import { json, runTestExit, type Route } from "../../support/effect.ts";

const NOTHING = "Give a point on Dutch land or an address.";
const empty: Route = () => json({ response: { numFound: 0, docs: [] } });
const page = (...docs: Record<string, unknown>[]): Route => () => json({ response: { numFound: docs.length, docs } });

/** The real lookup behind the wrapper, so a rewording of its errors shows here. */
function lookup(input: string, route: Route) {
  return runTestExit(neitherPointNorAddress(findAddressDoc(LOC_CALLER, input, "id", ""), input, NOTHING), { route });
}

describe("neitherPointNorAddress", () => {
  test.each([
    ["nothing found", "Xyzzy 5, Nergens", empty],
    ["no huisnummer", "Nergens", empty],
  ])("a plain miss says it is neither a point nor an address: %s", async (_n, input, route) => {
    const out = JSON.stringify(await lookup(input, route));
    expect(out).toContain("neither a point in the Netherlands nor an address");
    expect(out).toContain(NOTHING);
  });

  test.each([
    ["candidates", "Dam 5", page({ weergavenaam: "Dam 5A, Goes", huisletter: "A" }, { weergavenaam: "Dam 5B, Goes", huisletter: "B" }), "Dam 5B, Goes"],
    ["a missing letter", "Dam 5C, Goes", (u: URL) => (u.searchParams.get("fq")?.includes("huisletter") ? empty(u, undefined as never) : page({ weergavenaam: "Dam 5, Goes", huisnummer: 5, straatnaam: "Dam" })(u, undefined as never)), "Dam 5, Goes"],
    ["a near miss", "Dam 5, Utrecht", (u: URL) => (u.searchParams.get("fq")?.includes("straatnaam") ? empty(u, undefined as never) : page({ weergavenaam: "Dam 5, Goes", huisnummer: 5, straatnaam: "Dam", woonplaatsnaam: "Goes", gemeentenaam: "Goes" })(u, undefined as never)), "Did you mean Dam 5, Goes?"],
    ["postcode letters", "3511 99", empty, "two letters"],
  ] as const)("an error that says more stays as it is: %s", async (_n, input, route, want) => {
    const out = JSON.stringify(await lookup(input, route as Route));
    expect(out).toContain(want);
    expect(out).not.toContain("neither a point");
  });
});
