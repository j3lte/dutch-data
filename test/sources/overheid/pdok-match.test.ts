// The matcher of the PDOK index: which nationwide OGC APIs a question is about (pure, no network).
import { describe, expect, test } from "bun:test";
import { matchPdok, pdokByTitle, sameData } from "../../../src/sources/overheid/pdok-match.ts";
import { reducePdok } from "../../../src/sources/overheid/pdok-index.ts";
import { INDEX_BODY, ngr } from "./pdok-fixture.ts";

const APIS = reducePdok(INDEX_BODY) ?? [];
const paths = (q: string) => matchPdok(q, APIS).map((h) => h.pad);

describe("reducePdok", () => {
  test("only OGC APIs, without the tile-only one, with clean titles and endpoints", () => {
    expect(APIS.length).toBe(INDEX_BODY.apis.length - 3); // Locatieserver, BGT download, achtergrondkaart
    expect(APIS.find((a) => a.pad === "kadaster/brt-achtergrondkaart")).toBeUndefined();
    const top10 = APIS.find((a) => a.pad === "kadaster/brt-top10nl");
    expect(top10).toMatchObject({ titel: "BRT TOP10NL", endpoint: "https://api.pdok.nl/kadaster/brt-top10nl/ogc/v1" });
    for (const a of APIS) {
      expect(a.titel).not.toContain("(OGC API)");
      expect(a.wat.length).toBeLessThanOrEqual(160);
      expect(a.wat).not.toMatch(/\s\s/);
    }
  });
  test("a long description is cut at a word with an ellipsis", () => {
    const wat = APIS.find((a) => a.pad === "rvo/natura2000")?.wat ?? "";
    expect(wat).toEndWith("…");
    expect(wat.length).toBeGreaterThan(100);
  });
  test.each([
    ["no apis key", {}],
    ["not an object", "<html>"],
    ["too few OGC APIs", { apis: INDEX_BODY.apis.slice(0, 5) }],
  ])("refuses a body that is not the index: %s", (_why, body) => {
    expect(reducePdok(body)).toBeUndefined();
  });
});

describe("matchPdok", () => {
  test.each([
    ["ligt dit in een Natura 2000 gebied", ["rvo/natura2000"]],
    ["natura 2000 inspire", ["rvo/natura2000-geharmoniseerd"]],
    ["funderingsproblematiek", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["risico op funderingsproblemen in Gouda", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["foundation problems", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["gewaspercelen bij Ede", ["rvo/gewaspercelen"]],
    ["crop parcels", ["rvo/gewaspercelen"]],
    ["railway tracks", ["prorail/spoorwegen"]],
    ["train stations", ["prorail/spoorwegen"]],
    ["waterkeringen Utrecht", ["hwh/waterschappen-keringen-imwa"]],
    ["dijken", ["hwh/waterschappen-keringen-imwa"]],
    ["waterschapsgrenzen", ["hwh/waterschappen-waterbeheergebieden-imwa"]],
    ["national parks in the Netherlands", ["rvo/nationale-parken"]],
    ["nationale parken in Overijssel", ["rvo/nationale-parken"]],
    ["windsnelheid op 100 meter", ["rvo/windsnelheden"]],
    ["wind speed", ["rvo/windsnelheden"]],
    ["riolering", ["rioned/beheer-stedelijk-watersystemen-gwsw"]],
    ["bodemgebruik 2015", ["cbs/bestand-bodemgebruik-2015"]],
    ["TOP10NL", ["kadaster/brt-top10nl"]],
    ["BGT", ["kadaster/bgt"]],
  ])("%s", (q, want) => {
    expect(paths(q).slice(0, want.length)).toEqual(want);
  });

  test("the newest year of a family wins when the question names none", () => {
    expect(paths("bodemgebruik")).toContain("cbs/bestand-bodemgebruik-2017");
    expect(paths("bodemgebruik")).not.toContain("cbs/bestand-bodemgebruik-2015");
  });
  test("feedback sets only on request", () => {
    expect(paths("bgt")).not.toContain("kadaster/bgt-terugmeldingen");
    expect(paths("bgt terugmeldingen")).toContain("kadaster/bgt-terugmeldingen");
  });
  test("coverage says how much of the question the title covers", () => {
    expect(matchPdok("gewaspercelen", APIS)[0]?.dekking).toBe(1);
    expect(matchPdok("risico op funderingsproblemen in Gouda", APIS)[0]?.dekking).toBeLessThan(1);
  });
  test("at most three", () => {
    for (const q of ["waterschappen keringen kunstwerken waterbeheergebieden", "bodemgebruik natura 2000 wetlands parken"]) expect(paths(q).length).toBeLessThanOrEqual(3);
  });

  // as important as the hits: these belong to another tool, or to no PDOK API at all
  test.each([
    "",
    "hoeveel inwoners heeft Utrecht",
    "gemiddelde WOZ-waarde per gemeente",
    "geregistreerde misdrijven per wijk",
    "waterstand Lobith",
    "gemeentegrenzen",
    "kadastraal perceel Dam 1",
    "parkeren",
    "verkeersongelukken op wegen",
    "speed limits",
    "bouwjaar van gebouwen",
    "population by age",
    "wijken en buurten",
    "laadpalen Rotterdam",
    "aanbestedingen",
  ])("no PDOK API for '%s'", (q) => {
    expect(paths(q)).toEqual([]);
  });
});

describe("sameData", () => {
  const byTitle = pdokByTitle(APIS);
  test.each([
    ["exact title", ngr("a", "Nationale Parken", []), "rvo/nationale-parken"],
    ["case and spacing", ngr("a", "nationale  parken", []), "rvo/nationale-parken"],
    ["INSPIRE marker is part of the title", ngr("a", "Nationale Parken (INSPIRE Geharmoniseerd)", []), "rvo/nationale-parken-geharmoniseerd"],
    ["another title", ngr("a", "Nationale Parken 2019", []), undefined],
    ["another publisher", ngr("a", "Nationale Parken", [], { organization: { name: "data-rotterdam" } }), undefined],
    ["organisation as object", ngr("a", "Nationale Parken", [], { organization: { name: "nationaalgeoregister-nl" } }), "rvo/nationale-parken"],
  ])("%s", (_why, d, want) => {
    expect(sameData(d, byTitle)?.pad).toBe(want);
  });
});
