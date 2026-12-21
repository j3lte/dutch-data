import { describe, expect, test } from "bun:test";
import { isFuzzy, needles } from "../../../src/sources/algoritmes/match.ts";
import { FUZZY, SEARCH } from "./helpers.ts";

function rec(goal: string) {
  return { goal, tags: null, lawful_basis_grouping: [{ title: "Awb", link: null }] };
}

describe("isFuzzy", () => {
  test("real answers: fraude matched; risicoprofilering came back with similar words only", () => {
    expect(isFuzzy("fraude", SEARCH.results ?? [])).toBe(false);
    expect(FUZZY.total_count).toBe(64);
    expect(isFuzzy("risicoprofilering", FUZZY.results ?? [])).toBe(true);
  });

  test.each([
    ["parkeren", "<p>Parkeerdruk meten</p>"],
    ["huizen", "waarde van een huis"],
    ["bomen", "Elke boom in de gemeente"],
    ["uitkeringen", "een uitkering aanvragen"],
    ["Privé", "prive-adres"],
    ["kenteken", "automatische kentekenherkenning"],
    ["herkenning", "kentekenherkenning"],
    ["AI", "een AI-systeem"],
    ["Awb", "niets"],
  ])("%s matches a record with %s", (zoek, text) => expect(isFuzzy(zoek, [rec(text)])).toBe(false));

  test("every word must be there; a field name is not text", () => {
    expect(isFuzzy("chatbot qqqzzz", [rec("een chatbot")])).toBe(true);
    expect(isFuzzy("tags", [rec("niets")])).toBe(true);
    expect(isFuzzy("AI", [rec("maintenance")])).toBe(true);
    expect(isFuzzy("Woo", [rec("er wordt gewoon gezocht")])).toBe(true);
  });

  test("fewer than half of the records is a fallback, half is not", () => {
    expect(isFuzzy("fraude", [rec("fraude"), rec("x")])).toBe(false);
    expect(isFuzzy("fraude", [rec("fraude"), rec("x"), rec("y")])).toBe(true);
  });

  test("nothing to judge: no zoek, no word characters, no records", () => {
    expect(isFuzzy(undefined, [rec("x")])).toBe(false);
    expect(isFuzzy("??", [rec("x")])).toBe(false);
    expect(isFuzzy("fraude", [])).toBe(false);
  });
});

describe("needles", () => {
  test("words under three letters count only when there is nothing longer; short words stay as written", () => {
    expect(needles("AI chatbot")).toEqual([{ text: "chatb", folded: true }]);
    expect(needles("AI")).toEqual([{ text: " ai", folded: false }]);
    expect(needles("Woo")).toEqual([{ text: " woo", folded: false }]);
  });
});
