// Retired services, and the PDOK API that replaces an outdated catalog record (pure, no network).
import { describe, expect, test } from "bun:test";
import { accessOf, classify, goneService, needsPdok, wfsNames } from "../../../src/sources/overheid/access.ts";
import { reducePdok } from "../../../src/sources/overheid/pdok-index.ts";
import { pdokByTitle } from "../../../src/sources/overheid/pdok-match.ts";
import { DEAD_WFS, FUNDERING, INDEX_BODY, LIVE_WFS, ngr, PARKEN, WEG } from "./pdok-fixture.ts";

const BY_TITLE = pdokByTitle(reducePdok(INDEX_BODY) ?? []);
const api = (pad: string) => `https://api.pdok.nl/${pad}`;

describe("retired services", () => {
  test.each([
    [DEAD_WFS, "geodata.nationaalgeoregister.nl"],
    ["http://GEODATA.nationaalgeoregister.nl:80/x", "geodata.nationaalgeoregister.nl"],
    ["https://service.pdok.nl/lvnl/drone-no-flyzones/wfs/v1_0", "service.pdok.nl/lvnl/drone-no-flyzones"],
    ["https://test.geodata.nationaalgeoregister.nl/x/wfs", "test.geodata.nationaalgeoregister.nl"],
    ["https://secure.geodata2.nationaalgeoregister.nl/x", undefined],
    ["https://acceptatie.geodata.nationaalgeoregister.nl/x", undefined],
    ["https://www.geodata.nationaalgeoregister.nl/x", undefined],
    [LIVE_WFS, undefined],
    ["https://geodata.nationaalgeoregister.nl.example/x", undefined],
    ["https://service.pdok.nl/lvnl/drone-no-flyzones-new/wfs", undefined],
    ["https://example.org/?u=https://geodata.nationaalgeoregister.nl/x", undefined],
  ])("%s", (url, want) => {
    expect(goneService(url)).toBe(want as string);
  });

  test("a dead link gives no route while a live one does", () => {
    expect(classify(FUNDERING)).toMatchObject({ type: "wfs", endpoint: LIVE_WFS });
  });
  test("only dead links: vervallen, no endpoint", () => {
    expect(classify(WEG)).toEqual({ type: "vervallen", endpoint: null, tabel: null, skill: null });
  });
  test("a dead link next to a mere web page: vervallen", () => {
    expect(classify(ngr("a", "x", [["WFS_SRVC", DEAD_WFS], ["HTML", "https://www.example.org/x.html"]])).type).toBe("vervallen");
  });
  test("a web page on a retired host is not offered", () => {
    expect(classify(ngr("a", "x", [["HTML", "https://geodata.nationaalgeoregister.nl/"]]))).toMatchObject({ type: "vervallen", endpoint: null });
  });
  test("wfsNames does not list the layers or services of a dead link", () => {
    const d = ngr("a", "x", [["WFS_SRVC", `${DEAD_WFS}&typeName=oud`], ["WFS_SRVC", `${LIVE_WFS}&typeName=nieuw`]]);
    expect(wfsNames(d, LIVE_WFS)).toEqual({ namen: ["nieuw"], uitUrl: ["nieuw"], elders: [] });
  });
});

describe("accessOf", () => {
  test.each([
    ["dead links, same title: the PDOK API", FUNDERING, "ogc-api", api("rvo/indicatieve-aandachtsgebieden-funderingsproblematiek/ogc/v1")],
    ["no queryable route, same title: the PDOK API", ngr("a", "Nationale Parken", [["WMS_SRVC", "https://service.pdok.nl/rvo/x/wms/v1_0"]]), "ogc-api", api("rvo/nationale-parken/ogc/v1")],
    ["a live WFS without dead links stays", PARKEN, "wfs", LIVE_WFS],
    ["dead only, no PDOK API: vervallen", WEG, "vervallen", null],
    ["dead only, same title: the PDOK API", ngr("a", "Nationale Parken", [["WFS_SRVC", DEAD_WFS]]), "ogc-api", api("rvo/nationale-parken/ogc/v1")],
    ["another publisher keeps its own route", ngr("a", "Nationale Parken", [["WFS_SRVC", DEAD_WFS]], { organization: "data-rotterdam" }), "vervallen", null],
    [
      "a sibling source wins",
      ngr("a", "Nationale Parken", [["WMS_SRVC", DEAD_WFS]], { identifier: "https://opendata.rdw.nl/api/views/m9d7-ebf2" }),
      "socrata",
      "https://opendata.rdw.nl/resource/m9d7-ebf2.json",
    ],
  ])("%s", (_why, d, type, endpoint) => {
    expect(accessOf(d, BY_TITLE)).toMatchObject({ type, endpoint });
  });

  test.each([
    ["dead links", FUNDERING, true],
    ["live WFS", PARKEN, false],
    ["vervallen", WEG, true],
    ["another publisher, live file", ngr("a", "x", [["CSV", "https://x.example/a.csv"]], { organization: "data-rotterdam" }), false],
  ])("needsPdok: %s", (_why, d, want) => {
    expect(needsPdok(d)).toBe(want);
  });
});
