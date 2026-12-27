import { describe, expect, test } from "bun:test";
import { isFuzzy } from "../../../src/sources/algoritmes/match.ts";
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
    ["veiligheid", "veilige systemen"],
    ["voorspellend", "een voorspelling"],
    ["voorspellende", "een voorspelling"],
    ["rode", "een rood vlak"],
    ["ondersteunend", "ter ondersteuning"],
    ["mogelijkheden", "is het mogelijk"],
    ["auto's", "een auto"],
    ["betrouwbaarheid", "betrouwbare uitkomst"],
    ["verantwoordelijkheid", "de verantwoordelijke persoon"],
    ["persoonlijk", "de persoon zelf"],
    ["onzekerheid", "onzekere uitkomst"],
    ["herkenning", "kentekenherkenning"],
    ["AI", "een AI-systeem"],
    ["Awb", "niets"],
  ])("%s matches a record with %s", (zoek, text) => expect(isFuzzy(zoek, [rec(text)])).toBe(false));

  test.each([
    ["ChatGPT", "vat chatgesprekken samen"],
    ["onderwijs", "het onderwerp van een brief"],
    ["meting", "samen met de gemeente"],
    ["meter", "samen met de gemeente"],
    ["5G fraude", "fraude opsporen"],
    ["bomen", "tijdbommen"],
    ["Woo", "er wordt gewoon gezocht"],
    ["AI", "maintenance"],
    ["risicoprofilering", "een risicoprofiel"],
    ["bijstandsfraude", "bijstand en fraude"],
  ])("%s does not match a record with %s", (zoek, text) => expect(isFuzzy(zoek, [rec(text)])).toBe(true));

  test("one record with the words as typed settles it, whatever the others hold", () => {
    expect(isFuzzy("veiligheid", [rec("x"), rec("y"), rec("de veiligheid van"), rec("z")])).toBe(false);
  });

  test("every word must be there; a field name is not text", () => {
    expect(isFuzzy("chatbot qqqzzz", [rec("een chatbot")])).toBe(true);
    expect(isFuzzy("tags", [rec("niets")])).toBe(true);
  });

  test("stems in fewer than half of the records is a fallback, half is not", () => {
    expect(isFuzzy("parkeren", [rec("parkeerdruk"), rec("x")])).toBe(false);
    expect(isFuzzy("parkeren", [rec("parkeerdruk"), rec("x"), rec("y")])).toBe(true);
  });

  test("nothing to judge: no zoek, no word characters, no records", () => {
    expect(isFuzzy(undefined, [rec("x")])).toBe(false);
    expect(isFuzzy("??", [rec("x")])).toBe(false);
    expect(isFuzzy("fraude", [])).toBe(false);
  });
});

test("a text full of < is read", () => {
  expect(isFuzzy("parkeren", [rec(`parkeren ${"<".repeat(300_000)}`)])).toBe(false);
  expect(isFuzzy("parkeren", [rec(`<p title="parkeren">x</p> ${"<".repeat(300_000)}`)])).toBe(true);
});
