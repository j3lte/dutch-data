import { describe, expect, test } from "bun:test";
import { addressLine, isSameAddress, statusOf, type AskedAddress, type RegisterAddress, type Status } from "../../../src/sources/rce/shape.ts";

const RM = "https://data.cultureelerfgoed.nl/term/id/rn/2/b2d9a59a-fe1e-4552-9a05-3c2acddff864";
const GEEN = "https://data.cultureelerfgoed.nl/term/id/rn/2/3e79bb7c-b459-4998-a9ed-78d91d069227";
const VOOR = "https://data.cultureelerfgoed.nl/term/id/rn/2/2e93edd1-098f-4f31-ae7e-72cb77f4d2ca";

test.each<[string[], Status]>([
  [[RM], "rijksmonument"],
  [[GEEN], "geen rijksmonument"],
  [[VOOR], "voorbeschermd"],
  // never present a doubtful one as protected
  [[RM, GEEN], "geen rijksmonument"],
  [[], "onbekend"],
])("statusOf(%p)", (input, expected) => {
  expect(statusOf(input)).toBe(expected);
});

describe("register addresses (huisnummer may hold letter and toevoeging)", () => {
  const a = (huisnummer: string, more: RegisterAddress = {}): RegisterAddress => ({ straat: "Dam", huisnummer, postcode: "1012JS", woonplaats: "Amsterdam", ...more });

  test.each([
    [a("9"), "Dam 9, 1012JS Amsterdam"],
    [a("2 A"), "Dam 2 A, 1012JS Amsterdam"],
    [a("9", { huisletter: "B", toevoeging: "1" }), "Dam 9B-1, 1012JS Amsterdam"],
    [a("1 D 1", { huisletter: "D", toevoeging: "1" }), "Dam 1 D 1, 1012JS Amsterdam"],
    [{ straat: "Dam", woonplaats: "Amsterdam" }, "Dam, Amsterdam"],
  ])("%#", (address, line) => {
    expect(addressLine(address)).toBe(line);
  });

  const asked: AskedAddress = { huisnummer: "9", huisletter: "A", toevoeging: "", vbo: "0363010000614573" };
  test.each([
    ["same letter", a("9", { huisletter: "a" }), true],
    ["letter inside the number", a("9 A"), true],
    ["the whole number", a("9"), true],
    ["another letter", a("9 B"), false],
    ["another letter, same BAG object", a("9 B", { vbo: "0363010000614573" }), true],
    ["another number", a("19"), false],
  ])("%s", (_name, address, same) => {
    expect(isSameAddress(address, asked)).toBe(same);
  });
});
