/** Source-agnostic name/string helpers (src/lib/text.ts). */
import { describe, expect, test } from "bun:test";
import { aliasPhrases, base, called, escapeRegExp, inOtherProvince, nameKey, norm, normQuotes, placeAlias, slug, spellings, splitList, tidyLines } from "../../src/lib/text.ts";

describe("norm", () => {
  test.each([
    ["  Fryslân  ", "fryslan"],
    ["STRAATRÓÓF", "straatroof"],
    ["a \t  b", "a b"],
    ["'s-Hertogenbosch", "'s-hertogenbosch"],
  ])("%j → %j", (s, want) => {
    expect(norm(s)).toBe(want);
  });
});

describe("nameKey", () => {
  // CBS writes "(NH.)" and "(L.)" in the gemeenten of 2026, "(NH)" and "(LI)" in those of 2027
  test.each([
    ["Bergen (NH.)", "Bergen (NH)"],
    ["Bergen (N.H.)", "bergen (nh)"],
    ["Bergen (L.)", "Bergen (L)"],
    ["Bergen (LI)", "Bergen (L.)"],
    ["Bergen (LI.)", "Bergen (L)"],
    ["Hengelo (O.)", " Hengelo  (O) "],
    ["Rijswijk (ZH.)", "RIJSWIJK (ZH)"],
  ])("%j and %j are one name", (a, b) => {
    expect(nameKey(a)).toBe(nameKey(b));
  });
  test.each([
    ["Bergen (NH.)", "Bergen (L.)"],
    ["Bergen (NH.)", "Bergen"],
    ["Bergen (NH)", "Bergen NH"],
    ["Hengelo (Gld)", "Hengelo (O.)"],
    ["Haren-West e.o.", "Haren-West eo"],
    ["Lithium (Li-ion)", "Lithium (L-ion)"],
  ])("%j and %j are two", (a, b) => {
    expect(nameKey(a)).not.toBe(nameKey(b));
  });
  test("without brackets it is norm", () => {
    for (const s of ["St. Anna ter Muiden", "'s-Gravenhage", "Súdwest-Fryslân", "a (b"]) expect(nameKey(s)).toBe(norm(s));
  });
  test("linear on many open brackets", () => {
    const s = "(".repeat(200_000);
    const started = performance.now();
    expect(nameKey(s)).toBe(s);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("spellings", () => {
  test.each([
    ["Bergen (LI)", ["Bergen (LI)", "Bergen (L)"]],
    ["Bergen (li.)", ["Bergen (li.)", "Bergen (L)"]],
    ["Bergen (L)", ["Bergen (L)", "Bergen (LI)"]],
    ["Bergen (L.)", ["Bergen (L.)", "Bergen (LI)"]],
    ["Bergen (NH.)", ["Bergen (NH.)"]],
    ["Bergen", ["Bergen"]],
  ])("%j → %j", (name, want) => {
    expect(spellings(name)).toEqual(want);
  });
});

describe("inOtherProvince", () => {
  test.each([
    ["Rijswijk (NB)", "Rijswijk (ZH.)", true],
    ["Hengelo (Gld.)", "Hengelo (O.)", true],
    ["Bergen (Noord-Holland)", "Bergen (LI)", true],
    ["Bergen (Noord Holland)", "Bergen (NH.)", false],
    ["Hengelo (Overijssel)", "Hengelo (O.)", false],
    ["Hengelo (OV)", "Hengelo (O.)", false],
    ["Bergen (LB)", "Bergen (LI)", false],
    // no provincie in one of the two, or a suffix that says something else
    ["Rijswijk", "Rijswijk (ZH.)", false],
    ["Rijswijk (NB)", "Rijswijk", false],
    ["Utrecht (gemeente)", "Utrecht (PV)", false],
    ["Haren (GR)", "Haren (gemeente)", false],
    ["Rijswijk (NB) oost", "Rijswijk (ZH.)", false],
  ])("%j and %j: %p", (a, b, want) => {
    expect(inOtherProvince(a, b)).toBe(want);
    expect(inOtherProvince(b, a)).toBe(want);
  });

  const PROVINCES = [
    ["GR", "Gn.", "Groningen"],
    ["F", "Fr.", "FRL", "Fryslân", "Friesland"],
    ["Dr.", "Drenthe"],
    ["O.", "OV", "Overijssel"],
    ["Fl.", "Flevoland"],
    ["Gld.", "Gelderland"],
    ["U", "Ut.", "Utrecht"],
    ["NH.", "Noord-Holland", "Noord Holland"],
    ["ZH.", "Zuid-Holland", "Zuid Holland"],
    ["Z.", "Zl.", "Zeeland"],
    ["NB.", "Noord-Brabant", "Noord Brabant"],
    ["L.", "LI", "LB", "Limburg"],
  ];
  const FORMS = PROVINCES.flatMap((forms, province) => forms.map((form) => ({ form, province })));
  test.each(FORMS)("($form) is its own provincie and no other", ({ form, province }) => {
    const others = FORMS.filter((o) => inOtherProvince(`A (${form})`, `A (${o.form})`));
    expect(others).toEqual(FORMS.filter((o) => o.province !== province));
  });
});

describe("called", () => {
  const LIST = ["Bergen op Zoom", "Bergen (L.)", "Bergen (NH.)", "Hengelo (O.)", "Utrecht (gemeente)"].map((naam) => ({ naam }));
  test.each<[string, string[]]>([
    ["Bergen (NH.)", ["Bergen (NH.)"]],
    ["Bergen (NH)", ["Bergen (NH.)"]],
    ["bergen (l)", ["Bergen (L.)"]],
    ["Bergen (LI)", ["Bergen (L.)"]],
    ["Hengelo (O)", ["Hengelo (O.)"]],
    ["Hengelo", ["Hengelo (O.)"]],
    ["Utrecht", ["Utrecht (gemeente)"]],
    // still a question back: two gemeenten, and no suffix that tells which
    ["Bergen", ["Bergen (L.)", "Bergen (NH.)"]],
    // an unknown suffix tells nothing; that of a provincie excludes the others
    ["Bergen (dorp)", ["Bergen (L.)", "Bergen (NH.)"]],
    ["Bergen (Gld)", []],
    ["Bergen (Limburg)", ["Bergen (L.)"]],
    ["Hengelo (OV)", ["Hengelo (O.)"]],
    ["Hengelo (Gld)", []],
    ["Berg", []],
  ])("%j → %j", (name, want) => {
    expect(called(LIST, name).map((x) => x.naam)).toEqual(want);
  });

  test("the whole name goes before one with a suffix", () => {
    const list = [{ naam: "Hengelo" }, { naam: "Hengelo (Gld)" }];
    expect(called(list, "Hengelo")).toEqual([{ naam: "Hengelo" }]);
  });
});

describe("normQuotes", () => {
  test.each([
    ["’s-Hertogenbosch", "'s-hertogenbosch"],
    ["`t Hooft", "'t hooft"],
    ["  Mr. A.‘B’  Ç ", "mr. a.'b' c"],
  ])("%j → %j", (s, want) => {
    expect(normQuotes(s)).toBe(want);
  });
});

describe("escapeRegExp", () => {
  test.each(["a.b", "(a+)+", "x|y", "[a-z]*", "$1 ^ \\d {2}", "path/to-x?"])("%j matches only itself", (s) => {
    const re = new RegExp(`^${escapeRegExp(s)}$`);
    expect(re.test(s)).toBe(true);
    expect(re.test(`${s}x`)).toBe(false);
  });
  test("the escaped form", () => {
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
  });
});

describe("slug", () => {
  test.each([
    ["Aantal inwoners (%)", "aantal_inwoners_pct"],
    ["Ophelderingen (%)", "ophelderingen_pct"],
    ["Gemiddelde WOZ-waarde (€)", "gemiddelde_woz_waarde_eur"],
    ["Emigratie inclusief administratieve c...", "emigratie_inclusief_administratieve_c"],
    ["Reactietijd 0  tot 15 minuten", "reactietijd_0_tot_15_minuten"],
    ["Máximapark", "maximapark"],
  ])("%j → %j", (s, want) => {
    expect(slug(s)).toBe(want);
  });
});

describe("base", () => {
  test.each([
    ["Utrecht (gemeente)", "utrecht"],
    ["Utrecht (PV)", "utrecht"],
    ["Hengelo (O.)", "hengelo"],
    ["Den Haag", "'s-gravenhage"],
    ["The Hague", "'s-gravenhage"],
    ["Den Bosch", "'s-hertogenbosch"],
    // the provincie is called Fryslân in CBS and Politie titles
    ["Friesland", "fryslan"],
    ["Fryslân (PV)", "fryslan"],
    // a leading "'s-" is often typed without its apostrophe or hyphen
    ["s Hertogenbosch", "'s-hertogenbosch"],
    ["s-Hertogenbosch", "'s-hertogenbosch"],
    ["'s Hertogenbosch", "'s-hertogenbosch"],
    ["’s-Hertogenbosch", "'s-hertogenbosch"],
    ["`s-Hertogenbosch", "'s-hertogenbosch"],
    ["'s-Hertogenbosch", "'s-hertogenbosch"],
    ["'S-GRAVENHAGE (gemeente)", "'s-gravenhage"],
    ["Ljouwert", "leeuwarden"],
    // names that merely start with an s stay as they are
    ["Soest", "soest"],
    ["Sint-Michielsgestel", "sint-michielsgestel"],
    ["s", "s"],
    // not an alias: Object.prototype names stay plain names
    ["constructor", "constructor"],
    ["__proto__", "__proto__"],
  ])("%j → %j", (s, want) => {
    expect(base(s)).toBe(want);
  });
});

describe("placeAlias", () => {
  test.each<[string, string | undefined]>([
    ["Ljouwert", "leeuwarden"],
    ["  Friesland ", "fryslan"],
    ["Den Haag", "'s-gravenhage"],
    ["Utrecht", undefined],
    ["constructor", undefined],
  ])("%j → %j", (s, want) => {
    expect(placeAlias(s)).toBe(want);
  });
});

describe("splitList", () => {
  test("splits on commas outside parentheses, drops empty parts", () => {
    expect(splitList("Utrecht (PV), Amsterdam,GM0599")).toEqual(["Utrecht (PV)", "Amsterdam", "GM0599"]);
    expect(splitList("Centrum (Amsterdam, Noord),Jordaan")).toEqual(["Centrum (Amsterdam, Noord)", "Jordaan"]);
    expect(splitList(" , a ,, b ")).toEqual(["a", "b"]);
    expect(splitList("")).toEqual([]);
  });
});

describe("aliasPhrases", () => {
  test.each([
    ["spui den haag", "spui 's-gravenhage"],
    ["the hague centraal", "'s-gravenhage centraal"],
    ["markt den bosch", "markt 's-hertogenbosch"],
    ["ljouwert, friesland", "leeuwarden, fryslan"],
    ["den haagweg", "den haagweg"],
    ["frieslandlaan", "frieslandlaan"],
  ])("%s", (input, want) => {
    expect(aliasPhrases(input)).toBe(want);
  });
});

describe("tidyLines", () => {
  test.each([
    ["a  \t\nb", "a\nb"],
    ["a\n\n\n\nb", "a\n\nb"],
    ["a\n  \n \t\n\nb", "a\n\nb"],
    ["  a b  c \n", "a b  c"],
    ["a \r\nb", "a \r\nb"],
    ["", ""],
  ])("%j → %j", (s, want) => {
    expect(tidyLines(s)).toBe(want);
  });
  test("a long run of spaces inside a line stays", () => {
    const line = `a${" ".repeat(300_000)}b`;
    expect(tidyLines(`${line}  \n`)).toBe(line);
  });
});
