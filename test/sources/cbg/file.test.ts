import { describe, expect, test } from "bun:test";
import { MIN_ROWS, registerReader, type Register } from "../../../src/sources/cbg/file.ts";
import { BODY, FIXTURE, HEADER, ROWS } from "./helpers.ts";

const META = { etag: '"x"', bestandVan: "2026-12-09" };

function read(body: string, o: { minRows?: number; chunk?: number } = {}): Register {
  const bytes = new TextEncoder().encode(body);
  const reader = registerReader(o.minRows ?? 1);
  const size = o.chunk ?? bytes.length;
  for (let at = 0; at < bytes.length; at += size) if (reader.push(bytes.subarray(at, at + size))) break;
  return reader.finish(META);
}

function at(reg: Register, nummer: string): number {
  const i = reg.nummer.indexOf(nummer);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
}

const names = (reg: Register, column: "stof" | "hulp", i: number) => reg[column][i]?.map((id) => reg.dict[column][id]);

describe("reading the register file", () => {
  const reg = read(FIXTURE);

  test("every row, with the file's stamps", () => {
    expect(reg.nummer).toHaveLength(ROWS);
    expect(reg).toMatchObject({ etag: '"x"', bestandVan: "2026-12-09" });
  });

  test("rows are in name order", () => {
    expect(reg.naam).toEqual([...reg.naam].sort(new Intl.Collator("nl", { numeric: true }).compare));
  });

  test("$SEMICOLON$ separates dispensing statuses", () => {
    const status = reg.dict.aflevering[reg.aflevering[at(reg, "24254=52239")] as number];
    expect(status).toStartWith("Uitsluitend apotheek; Uitsluitend apotheek of drogist; Algemene verkoop - UA meer dan 50");
  });

  test("# separates values, stray spaces and repeats go, $HASHTAG$ is a literal #", () => {
    expect(names(reg, "hulp", at(reg, "24254=52239"))).toEqual(["MAÏSZETMEEL, GEPREGELATINEERD", "POVIDON K 30 (E 1201)", "STEARINEZUUR (E 570)"]);
    expect(names(reg, "stof", at(reg, "95186"))).toEqual(["JUGLANS REGIA"]);
    const kaletra = names(reg, "hulp", at(reg, "EU/1/01/172")) as string[];
    expect(kaletra.filter((n) => n.includes("$"))).toEqual([]);
    expect(kaletra.some((n) => n.includes("#"))).toBe(true);
    expect(reg.soort[at(reg, "91108")]).toBe("RVH");
    expect(reg.soort[at(reg, "24254=52239")]).toBe("RVG");
    expect(reg.soort[at(reg, "EU/1/06/357")]).toBe("EU");
  });

  test("the three date forms", () => {
    const i = at(reg, "24254=52239");
    expect([reg.ingeschreven[i], reg.smpcDatum[i], reg.bijsluiterDatum[i]]).toEqual(["1999-06-16", "2026-11-11", "2026-02-10"]);
    expect(reg.nieuws).toEqual([[at(reg, "03686"), expect.stringContaining("cbg-meb.nl/actueel"), "2026-11-12"]]);
  });

  test("an unfilled excipient list is not an empty one", () => {
    expect(reg.hulp[at(reg, "134685")]).toBeNull();
    expect(reg.hulp[at(reg, "126741//01800")]).toEqual([]);
  });

  test("a quote is a character like any other", () => {
    expect(reg.naam[at(reg, "16327")]).toContain('"Epithelia"');
  });

  test("an empty ATC is no code, several are several", () => {
    expect(reg.atc[at(reg, "91108")]).toEqual([]);
    expect(reg.atc[at(reg, "24254=52239")]?.map((id) => reg.dict.atc[id])).toEqual(["N02BE01 - Paracetamol"]);
  });

  test("columns are found by name, not by position", () => {
    const flipped = FIXTURE.trimEnd().split("\n").map((l) => l.split("|").reverse().join("|")).join("\n");
    expect(read(`${flipped}\n`)).toEqual(reg);
  });

  test("any chunking, CRLF included, reads the same", () => {
    expect(read(FIXTURE, { chunk: 7 })).toEqual(reg);
    expect(read(FIXTURE.replaceAll("\n", "\r\n"), { chunk: 1000 })).toEqual(reg);
  });
});

describe("a body that is not the register is refused", () => {
  const cases: [string, string, RegExp][] = [
    ["an HTML page", "<!DOCTYPE html>\n<html><body>storing</body></html>\n", /no column REGISTRATIENUMMER/],
    ["a renamed column", FIXTURE.replace("HULPSTOFFEN|", "HULPSTOF|"), /no column HULPSTOFFEN/],
    ["cut off inside a line", FIXTURE.slice(0, -40), /cut off/],
    ["a line with a field missing", `${FIXTURE}${HEADER.slice(1).join("|")}\n`, /fields/],
    ["an empty body", "", /empty/],
  ];
  test.each(cases)("%s", (_name, body, message) => {
    expect(() => read(body)).toThrow(message);
  });

  test("far fewer rows than the register has", () => {
    expect(MIN_ROWS).toBeGreaterThanOrEqual(15_000);
    expect(() => read(FIXTURE, { minRows: MIN_ROWS })).toThrow(/rows/);
  });
});

describe("a malformed line", () => {
  const bad = "999|half a row\n";

  test("is skipped and counted while the share is small", () => {
    const reg = read(`${BODY}${bad}${bad}`);
    expect(reg.overgeslagen).toBe(2);
    expect(reg.nummer).toHaveLength(MIN_ROWS + ROWS);
    expect(read(BODY).overgeslagen).toBe(0);
  });

  test("more than 0.5 % of them refuse the file", () => {
    const limit = Math.floor((MIN_ROWS + ROWS) * 0.005);
    expect(read(`${BODY}${bad.repeat(limit)}`).overgeslagen).toBe(limit);
    expect(() => read(`${BODY}${bad.repeat(limit + 2)}`)).toThrow(/fields/);
  });

  test("a changed header or a cut-off file is still refused", () => {
    expect(() => read(BODY.replace("HULPSTOFFEN|", "HULPSTOF|"))).toThrow(/no column/);
    expect(() => read(BODY.slice(0, -30))).toThrow(/cut off/);
  });
});

test("one big chunk reads the same as many", () => {
  expect(read(BODY, { chunk: 1000 })).toEqual(read(BODY));
});
