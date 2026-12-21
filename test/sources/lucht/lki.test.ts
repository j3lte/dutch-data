import { describe, expect, test } from "bun:test";
import { LKI_NOTE, lkiKlasse } from "../../../src/sources/lucht/lki.ts";

describe("lkiKlasse", () => {
  test.each([
    [0.9, "goed"],
    [1, "goed"],
    [3, "goed"],
    [3.1, "matig"],
    [4, "matig"],
    [6, "matig"],
    [6.01, "onvoldoende"],
    [7, "onvoldoende"],
    [8, "onvoldoende"],
    [8.5, "slecht"],
    [9, "slecht"],
    [10, "slecht"],
    [10.2, "zeer slecht"],
    [11, "zeer slecht"],
    [14, "zeer slecht"],
    [0, null],
    [-1, null],
    [null, null],
    [undefined, null],
    [Number.NaN, null],
  ] as const)("%p → %p", (v, klasse) => {
    expect(lkiKlasse(v)).toBe(klasse);
  });

  test("the note names the scale, the classes and the source", () => {
    for (const w of ["1–11", "NO2", "PM10", "PM2.5", "O3", "round up", "1–3 goed", "4–6 matig", "7–8 onvoldoende", "9–10 slecht", "11 zeer slecht", "rivm.nl/publicaties/luchtkwaliteitsindex", "luchtmeetnet.nl"]) expect(LKI_NOTE).toContain(w);
  });
});
