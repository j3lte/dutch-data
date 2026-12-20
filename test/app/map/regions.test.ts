import { describe, expect, test } from "bun:test";
import { REGIO_ALIASES, REGIO_INFO, JOIN_TEXT, resolveRegio } from "../../../src/app/map/regions.ts";

const NAMES = Object.keys(REGIO_INFO);

describe("REGIO_INFO", () => {
  test("36 types", () => expect(NAMES.length).toBe(36));

  test.each(NAMES)("%s: text, example and a code that starts with the prefix", (regio) => {
    const info = REGIO_INFO[regio];
    expect(info?.wat.length).toBeGreaterThan(20);
    if (regio === "postcode4") {
      expect(info?.prefix).toBeUndefined();
      expect(info?.voorbeeld).toBe("1184");
    } else {
      expect(info?.prefix).toMatch(/^[A-Z]{2}$/);
      expect(info?.voorbeeld.startsWith(info?.prefix ?? "?")).toBe(true);
    }
  });

  test("every join key has its text", () => {
    for (const info of Object.values(REGIO_INFO)) for (const j of info.koppelen ?? []) expect(JOIN_TEXT[j]).toBeString();
  });
});

describe("resolveRegio", () => {
  test.each([
    ["gemeente", "gemeente"],
    ["Gemeenten", "gemeente"],
    ["municipality", "gemeente"],
    ["Municipalities", "gemeente"],
    ["provincies", "provincie"],
    ["provinces", "provincie"],
    ["wijken", "wijk"],
    ["districts", "wijk"],
    ["buurten", "buurt"],
    ["neighbourhoods", "buurt"],
    ["corop", "coropgebied"],
    ["GGD", "ggdregio"],
    ["veiligheidsregio's", "veiligheidsregio"],
    ["pc4", "postcode4"],
    ["postcode", "postcode4"],
    ["politie-eenheid", "regionale_eenheid"],
    ["rmc", "regionaalmeld_coordinatiepunt"],
    ["RES", "regionale_energiestrategie"],
    ["kvk", "kamervankoophandelregio"],
    ["nuts 1", "nuts1"],
    ["NUTS3", "nuts3"],
    ["nuts-2", "nuts2"],
    ["Grootstedelijke agglomeratie", "grootstedelijke_agglomeratie"],
  ])("%s -> %s", (word, regio) => expect(resolveRegio(word)).toBe(regio));

  test.each(["", "gemeenet", "kaart", "doorstroom"])("%j is no type", (word) => expect(resolveRegio(word)).toBeUndefined());

  test("every alias points at a real type", () => {
    for (const target of Object.values(REGIO_ALIASES)) expect(REGIO_INFO[target]).toBeDefined();
  });
});
