/** Source-agnostic name/string helpers (src/lib/text.ts). */
import { describe, expect, test } from "bun:test";
import { aliasPhrases, base, escapeRegExp, norm, normQuotes, placeAlias, slug, splitList, tidyLines } from "../../src/lib/text.ts";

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
