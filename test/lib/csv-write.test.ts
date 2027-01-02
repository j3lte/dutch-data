import { describe, expect, test } from "bun:test";
import { BOM, csvLine } from "../../src/lib/csv-write.ts";

describe("csvLine", () => {
  test.each<[string, string | number | null, string]>([
    ["plain text", "Utrecht", "Utrecht"],
    ["empty text", "", ""],
    ["nothing", null, ""],
    ["a whole number", 12345, "12345"],
    ["a decimal comma", 3.25, "3,25"],
    ["a negative number is a number", -4.5, "-4,5"],
    ["zero", 0, "0"],
    ["a code with a leading zero", "0738", '"=""0738"""'],
    ["two zeros", "00", '"=""00"""'],
    ["one zero is a number", "0", "0"],
    ["digits without a leading zero", "738", "738"],
    ["15 digits", "123456789012345", "123456789012345"],
    ["16 digits", "1234567890123456", '"=""1234567890123456"""'],
    ["groups with dots", "1.2.3", '"=""1.2.3"""'],
    ["groups with dashes", "2024-01-01", '"=""2024-01-01"""'],
    ["groups with slashes", "1/2", '"=""1/2"""'],
    ["an exponent", "12E3", '"=""12E3"""'],
    ["a small exponent", "1e5", '"=""1e5"""'],
    ["a municipality code", "GM0738", "GM0738"],
    ["a code with a space behind it", "0738 ", '"=""0738 """'],
    ["a code with a space in front", " 0738", '"="" 0738"""'],
    ["a date with spaces", " 1-2 ", '"="" 1-2 """'],
    ["a time", "10:30", '"=""10:30"""'],
    ["a time with seconds", "10:30:00", '"=""10:30:00"""'],
    ["a number with a point and an exponent", "1.5E3", '"=""1.5E3"""'],
    ["a negative exponent", "1E-5", '"=""1E-5"""'],
    ["a positive exponent", "1e+5", '"=""1e+5"""'],
    ["a number in brackets", "(5)", '"=""(5)"""'],
    ["a number with a point in brackets", "(5.5)", '"=""(5.5)"""'],
    ["a word in brackets", "(x)", "(x)"],
    ["a number with a comma stays", "12,5", "12,5"],
    ["a month name stays", "mei 2024", "mei 2024"],
    ["spaces around a word stay", " Utrecht ", " Utrecht "],
    ["not a number", Number.NaN, ""],
    ["infinity", Number.POSITIVE_INFINITY, ""],
    ["minus infinity", Number.NEGATIVE_INFINITY, ""],
    ["a small number with an exponent", 1e-7, "1e-7"],
    ["a decimal comma before an exponent", 1.5e-7, "1,5e-7"],
    ["a large number with an exponent", 1e21, "1e+21"],
    ["minus zero", -0, "0"],
    ["a dash at the end", "12-", "12-"],
    ["a formula", "=1+1", "'=1+1"],
    ["a plus", "+31", "'+31"],
    ["a minus", "-x", "'-x"],
    ["an at sign", "@SUM", "'@SUM"],
    ["a tab", "\tx", "'\tx"],
    ["a carriage return in front", "\rx", " x"],
    ["a line feed in front", "\nx", " x"],
    ["a formula after a line feed", "\n=1+1", "' =1+1"],
    ["a formula after spaces", "  =1+1", "'  =1+1"],
    ["a code after a line feed", "\n0738", '"="" 0738"""'],
    ["a run of line breaks is one space", "a\r\n\n\rb", "a b"],
    ["a formula on a next line", "a\n=1+1", "a =1+1"],
    ["a line separator", "a\u2028=1+1", "a =1+1"],
    ["a paragraph separator", "a\u2029=1+1", "a =1+1"],
    ["a formula after a line separator", "\u2028=1+1", "' =1+1"],
    ["a full-width equals sign", "＝1", "'＝1"],
    ["a full-width plus", "＋1", "'＋1"],
    ["a full-width minus", "－1", "'－1"],
    ["a full-width at", "＠1", "'＠1"],
    ["a formula character inside", "a=b", "a=b"],
    ["a semicolon", "a;b", '"a;b"'],
    ["a quote", 'a"b', '"a""b"'],
    ["a line break inside", "a\r\nb", "a b"],
    ["a formula that needs quotes", '=HYPERLINK("x";"y")', '"\'=HYPERLINK(""x"";""y"")"'],
    ["a comma stays", "a, b", "a, b"],
  ])("%s", (_name, cell, written) => {
    expect(csvLine([cell])).toBe(`${written}\r\n`);
  });

  test("cells are joined by a semicolon and an empty line has only its ending", () => {
    expect(csvLine(["a", 1.5, null, "b"])).toBe("a;1,5;;b\r\n");
    expect(csvLine([])).toBe("\r\n");
  });

  test("the byte order mark", () => {
    expect(BOM).toBe("\uFEFF");
  });

  test("a parser reads the cells back", () => {
    const rows = [
      ["Gemeente", "Code", "Aantal;personen"],
      ['"Bergen" (L.)', "a\r\nb", "x;y"],
      ["", "'", "q"],
    ];
    expect(parse(rows.map(csvLine).join(""))).toEqual(rows.map((row) => row.map((cell) => cell.replace("\r\n", " "))));
  });
});

/** A small reader of `;` and CRLF with RFC 4180 quoting. */
function parse(text: string): string[][] {
  const cell = /("(?:[^"]|"")*"|[^;\r\n]*)(;|\r\n)/gy;
  const rows: string[][] = [];
  let row: string[] = [];
  for (const [, raw = "", end] of text.matchAll(cell)) {
    row.push(raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw);
    if (end === ";") continue;
    rows.push(row);
    row = [];
  }
  return rows;
}
