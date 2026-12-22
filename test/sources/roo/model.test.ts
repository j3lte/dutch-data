import { describe, expect, test } from "bun:test";
import { codeOf, lifeOf, pageUrl, uriOf } from "../../../src/sources/roo/model.ts";

const ID = "https://identifier.overheid.nl/tooi/id/";

describe("codes and URIs", () => {
  test.each([
    ["gm0153", "gemeente/gm0153"],
    ["pv26", "provincie/pv26"],
    ["ws0372", "waterschap/ws0372"],
    ["mnre1034", "ministerie/mnre1034"],
    ["oorg10123", "oorg/oorg10123"],
    ["so0697", "so/so0697"],
    ["zb100001", "zbo/zb100001"],
    ["col01", "col/col01"],
  ])("%s", (code, path) => {
    expect(uriOf(code)).toBe(ID + path);
    expect(codeOf(ID + path)).toBe(code);
  });

  test("the page on organisaties.overheid.nl", () => {
    expect(pageUrl("25100", "Gemeente Enschede")).toBe("https://organisaties.overheid.nl/25100/Gemeente_Enschede/");
    expect(pageUrl("9", "gemeente 's-Graveland")).toBe("https://organisaties.overheid.nl/9/gemeente_'s-Graveland/");
  });
});

describe("whether an organisation exists", () => {
  const today = "2026-12-22";
  test("no dates: it exists", () => {
    expect(lifeOf({}, today)).toEqual({ status: "bestaat" });
  });
  test("a past end date: opgeheven, with the date", () => {
    expect(lifeOf({ einddatum: "2001-12-31" }, today)).toEqual({ status: "opgeheven", tot: "2001-12-31" });
  });
  test("ends today: its last day, still there", () => {
    expect(lifeOf({ einddatum: today }, today)).toEqual({ status: "bestaat", tot: today });
  });
  test("ends later: exists until then", () => {
    expect(lifeOf({ begindatum: "2002-01-01", einddatum: "2026-12-31" }, today)).toEqual({ status: "bestaat", sinds: "2002-01-01", tot: "2026-12-31" });
  });
  test("begins later: not yet", () => {
    expect(lifeOf({ begindatum: "2027-01-01" }, today)).toEqual({ status: "nog niet opgericht", sinds: "2027-01-01" });
  });
});
