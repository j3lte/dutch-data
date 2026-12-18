import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isToestand, parseToestand, selectArtikel } from "../../../src/sources/wetten/toestand.ts";

const fixture = (name: string): string => readFileSync(new URL(`../../fixtures/wetten/${name}`, import.meta.url), "utf8");
const small = fixture("toestand-small.xml");
const PEIL = "2026-12-11";

function find(xml: string, peil: string, nr: string, bijlage = false) {
  const a = parseToestand(xml, peil).artikelen.find((x) => x.nr === nr && x.inBijlage === bijlage);
  if (!a) throw new Error(`artikel ${nr} not found`);
  return a;
}

test("isToestand", () => {
  expect(isToestand(small)).toBe(true);
  expect(isToestand(fixture("not-toestand.html"))).toBe(false);
  expect(isToestand("")).toBe(false);
  expect(isToestand("<toestand></toestand>")).toBe(false);
  expect(isToestand('<?xml version="1.0"?><toestand><regeling/></toestand>')).toBe(true);
});

test("artikelen and citeertitel", () => {
  const t = parseToestand(small, PEIL);
  expect(t.citeertitel).toBe("Algemene wet bestuursrecht");
  expect(t.artikelen.map((a) => a.nr)).toEqual(["1:1", "3:4", "3:30", "9:36", "1"]);
});

test("pad, label, kop and bijlage", () => {
  expect(find(small, PEIL, "1:1").pad).toBe("Hoofdstuk 1 › Titeldeel 1.1");
  expect(find(small, PEIL, "9:36").pad).toBe("Hoofdstuk 9 › Titeldeel 9.2 › Afdeling 9.2.3");
  expect(find(small, PEIL, "3:4").label).toBe("Artikel 3:4");
  const b = find(small, PEIL, "1", true);
  expect(b).toMatchObject({ inBijlage: true, pad: "Bijlage 2 › Divisie 1", kop: "Geen beroep", label: "Artikel 1" });
  expect(find(small, PEIL, "3:4").inBijlage).toBe(false);
  expect(find(small, PEIL, "3:4").bron).toBe("Stb.1994-1");
  expect(find(small, PEIL, "3:4").inWerking).toBe("1994-01-01");
});

test("three statuses", () => {
  expect(find(small, PEIL, "3:4").status).toBe("geldend");
  expect(find(small, PEIL, "3:30").status).toBe("vervallen");
  expect(find(small, "2026-05-01", "9:36").status).toBe("nog niet in werking");
  expect(find(small, "2026-06-04", "9:36").status).toBe("geldend");
});

test("leden and lijst/li text", () => {
  const a = find(small, PEIL, "1:1");
  expect(a.leden.map((l) => l.nr)).toEqual(["1", "2", "3", "4"]);
  expect(a.leden[0]?.tekst).toBe(
    "Onder bestuursorgaan wordt verstaan:\na. een orgaan van een rechtspersoon die krachtens publiekrecht is ingesteld, of\nb. een ander persoon of college, met enig openbaar gezag bekleed.",
  );
  expect(a.tekst.startsWith("1. Onder bestuursorgaan")).toBe(true);
  expect(a.tekst).toContain("\n\n2. ");
  const b = find(small, PEIL, "1", true);
  expect(b.leden).toEqual([]);
  expect(b.tekst).toStartWith("Tegen een besluit");
});

test("nested lijst inside li stays linear and complete", () => {
  const xml = `<toestand><artikel bwb-ng-variabel-deel="/Hoofdstuk1/Artikel1" label="Artikel 1" status="goed"><kop><nr>1</nr></kop>
    <lid><lidnr>1</lidnr><al>Intro</al><lijst><li><li.nr>a.</li.nr><al>eerst</al><lijst><li><li.nr>1°.</li.nr><al>diep</al></li></lijst></li>
    <li><li.nr>b.</li.nr><al>tweede</al></li></lijst></lid></artikel></toestand>`;
  const a = find(xml, PEIL, "1");
  expect(a.leden[0]?.tekst).toBe("Intro\na. eerst\n1°. diep\nb. tweede");
});

test("selectArtikel narrows to lid and onderdeel", () => {
  const t = parseToestand(small, PEIL);
  const lid2 = selectArtikel(t, { artikel: "3:4", lid: "2" });
  expect("artikel" in lid2 && lid2.tekst).toStartWith("De voor een of meer belanghebbenden");
  expect("artikel" in lid2 && lid2.tekst).not.toContain("Het bestuursorgaan weegt");
  const ond = selectArtikel(t, { artikel: "1:1", lid: "1", onderdeel: "b" });
  expect("artikel" in ond && ond.tekst).toBe("b. een ander persoon of college, met enig openbaar gezag bekleed.");
  const whole = selectArtikel(t, { artikel: "3:4" });
  expect("artikel" in whole && whole.tekst).toContain("1. Het bestuursorgaan");
});

test("selectArtikel suggestions", () => {
  const t = parseToestand(small, PEIL);
  expect(selectArtikel(t, { artikel: "3:5" })).toEqual({ suggestions: ["3:4", "3:30"] });
  expect(selectArtikel(t, { artikel: "77:1" })).toEqual({ suggestions: [] });
  expect(selectArtikel(t, { artikel: "3:4", lid: "9" })).toEqual({ suggestions: ["3:4 lid 1", "3:4 lid 2"] });
});

test("a 3.4 MB toestand parses linearly", () => {
  const start = small.indexOf("<artikel");
  const end = small.lastIndexOf("</artikel>") + "</artikel>".length;
  const body = small.slice(start, end);
  const reps = Math.ceil(3_400_000 / body.length);
  const xml = `${small.slice(0, start)}${body.repeat(reps)}${small.slice(end)}`;
  expect(xml.length).toBeGreaterThan(3_400_000);
  const t0 = performance.now();
  const t = parseToestand(xml, PEIL);
  const ms = performance.now() - t0;
  expect(t.artikelen.length).toBe(5 * reps);
  expect(ms).toBeLessThan(500);
});
