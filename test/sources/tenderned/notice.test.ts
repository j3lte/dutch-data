import { describe, expect, test } from "bun:test";
import { maskContact, noticeFacts, noticeText, parseAmount } from "../../../src/sources/tenderned/notice.ts";
import { fixtureText } from "./helpers.ts";

const EFORMS = fixtureText("notice-eforms.html");
const OLD = fixtureText("notice-old.html");

describe("noticeFacts: eForms", () => {
  const facts = noticeFacts(EFORMS);

  test("is recognised as eForms", () => {
    expect(facts.eforms).toBe(true);
  });

  test("amounts come with label, value, currency and lot; criteria weights are no money", () => {
    expect(facts.bedragen).toEqual([
      { label: "Waarde van alle contracten toegekend in deze kennisgeving", bedrag: 124500, valuta: "EUR", perceel: null },
      { label: "Waarde van de aanbesteding", bedrag: 124500, valuta: "EUR", perceel: "LOT-0000" },
      { label: "Waarde van de laagste ontvankelijke inschrijving", bedrag: 124500, valuta: "EUR", perceel: "LOT-0000" },
      { label: "Waarde van de hoogste ontvankelijke inschrijving", bedrag: 181000, valuta: "EUR", perceel: "LOT-0000" },
    ]);
    expect(facts.bedragen.some((b) => /gunningscriterium/i.test(b.label))).toBe(false);
  });

  test("the winner is the name under a Winnaar block, with its lot", () => {
    expect(facts.winnaars).toEqual([{ naam: "UH B.V.", perceel: "LOT-0000" }]);
  });

  test("the same label and amount in a lot is listed once", () => {
    const row = '<tr><td><span class="label">Waarde van de aanbesteding</span></td><td><span class="value" aria-label="Waarde van de aanbesteding">5 000</span><span class="text"> </span><span class="label">Euro</span></td></tr>';
    const f = noticeFacts(`<table>${row}${row}</table>`);
    expect(f.bedragen).toEqual([{ label: "Waarde van de aanbesteding", bedrag: 5000, valuta: "EUR", perceel: null }]);
  });

  test("a value without a currency is not an amount", () => {
    const row = '<tr><td><span class="label">Waarde</span></td><td><span class="value" aria-label="Geschatte waarde">5 000</span></td></tr>';
    expect(noticeFacts(`<table>${row}</table>`).bedragen).toEqual([]);
  });
});

describe("noticeFacts: old layout", () => {
  test("no amounts and no winners, never guessed from prose", () => {
    expect(noticeFacts(OLD)).toEqual({ eforms: false, bedragen: [], winnaars: [] });
  });
});

describe("noticeText: contact details", () => {
  test.each([
    ["eForms", EFORMS],
    ["old layout", OLD],
  ])("%s: no e-mail address, phone number or contact person survives", (_n, html) => {
    const t = noticeText(html);
    expect(t).not.toMatch(/@/);
    expect(t).not.toMatch(/\+31 ?\d/);
    expect(t).not.toContain("Voorbeeld");
    expect(t).not.toContain("mailto");
  });

  test("eForms contact rows are blanked, the organisation stays", () => {
    const t = noticeText(EFORMS);
    expect(t).toContain("Contactpunt: [verwijderd]");
    expect(t).toContain("E-mail: [verwijderd]");
    expect(t).toContain("Telefoon: [verwijderd]");
    expect(t).toContain("Officiële naam: Veiligheidsregio IJsselland");
  });

  test("old dt/dd rows are blanked; an empty value ('-') stays as is", () => {
    const t = noticeText(OLD);
    expect(t).toContain("Contactpersoon: [verwijderd]");
    expect(t).toContain("Telefoon: [verwijderd]");
    expect(t).toContain("Fax: -");
    expect(t).toContain("Officiële benaming: Luchtverkeersleiding Nederland");
  });

  test("label and value come out on one line, headings on their own", () => {
    const t = noticeText(EFORMS);
    expect(t).toContain("Titel: BOUW EN BEHEER TWEE WEBSITES");
    expect(t).toContain("Waarde van de aanbesteding: 124 500 Euro");
    expect(t.split("\n").some((l) => l.startsWith("6. Resultaten"))).toBe(true);
  });

  test("script and style content is dropped, entities are decoded", () => {
    const t = noticeText("<p>a &amp; b&nbsp;c</p><script>var x = 'a@b.nl';</script><style>p{}</style><p>x &lt; y</p>");
    expect(t).toBe("a & b c\nx < y");
  });

  test("a contact label with a stray e-mail elsewhere is masked by the backstop", () => {
    expect(maskContact("Meer info via jan@voorbeeld.test of 020-1234567")).toBe("Meer info via [e-mail] of [telefoon]");
    expect(maskContact("bel +31 (0)20 123 45 67 nu")).toBe("bel [telefoon] nu");
    expect(maskContact("bel 0031 20 123 45 67 nu")).toBe("bel [telefoon] nu");
    expect(maskContact("waarde 1 000 000 000 en 1 000 000 euro")).toBe("waarde 1 000 000 000 en 1 000 000 euro");
    expect(maskContact("Registratienummer: 34367959, datum 04/11/2026, 124 500 Euro")).toBe("Registratienummer: 34367959, datum 04/11/2026, 124 500 Euro");
  });

  test("long unbroken input stays fast (linear)", () => {
    const start = performance.now();
    noticeText(`<p>${"a".repeat(300_000)}</p>${"<b>x".repeat(50_000)}`);
    maskContact("0".repeat(200_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("parseAmount", () => {
  test.each([
    ["124 500", 124500],
    ["124\u00a0500", 124500],
    ["124500.00", 124500],
    ["1.234,56", 1234.56],
    ["1,234.56", 1234.56],
    ["1.234.567", 1234567],
    ["12,5", 12.5],
    ["0", 0],
  ])("%j → %j", (s, n) => {
    expect(parseAmount(s)).toBe(n);
  });
  test.each(["", "abc", "12 a", "-5"])("%j → null", (s) => {
    expect(parseAmount(s)).toBeNull();
  });
});

test("a tag that is never closed stays as text", () => {
  expect(noticeText("<p>a</p><b>b</b> <i c")).toBe("a\nb <i c");
  for (const open of ["<b ", "<b", "</td "]) expect(noticeText(`<p>a</p>${open.repeat(200_000)}`)).toStartWith("a\n");
});
