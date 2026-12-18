import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { amsterdamIso } from "../../../src/lib/dates.ts";
import { ddapiFailure, latestRows } from "../../../src/sources/rws/observations.ts";

const LATEST = JSON.parse(readFileSync(new URL("../../fixtures/rws/latest.json", import.meta.url), "utf8")) as unknown;

describe("amsterdamIso", () => {
  test("winter +01:00, summer +02:00", () => {
    expect(amsterdamIso(Date.parse("2026-12-18T12:30:00Z"))).toBe("2026-12-18T13:30:00+01:00");
    expect(amsterdamIso(Date.parse("2026-07-01T08:00:00Z"))).toBe("2026-07-01T10:00:00+02:00");
  });
});

describe("latestRows", () => {
  const rows = latestRows(LATEST);
  test("one row per series, the 1988 series dropped (more than 2 days older than the location's newest)", () => {
    expect(rows.map((r) => `${r.locatie}/${r.procestype}`)).toEqual(["hoekvanholland/meting", "hoekvanholland/astronomisch", "lobith.bovenrijn.tolkamer/meting"]);
  });
  test("row shape, time in Europe/Amsterdam", () => {
    expect(rows[0]).toEqual({ locatie: "hoekvanholland", naam: "Hoek van Holland", grootheid: "WATHTE", procestype: "meting", waarde: -65, eenheid: "cm", hoedanigheid: "NAP", tijd: "2026-12-18T13:30:00+01:00" });
  });
  test("the newest point of a series wins; 999999999 is a missing value (null)", () => {
    expect(rows[2]?.tijd).toBe("2026-12-18T13:20:00+01:00");
    expect(rows[2]?.waarde).toBeNull();
  });
});

describe("ddapiFailure", () => {
  test("Succesvol false: the upstream message; true: undefined", () => {
    expect(ddapiFailure({ Succesvol: false, Foutmelding: "Geen gegevens gevonden" })).toBe("Geen gegevens gevonden");
    expect(ddapiFailure({ Succesvol: false })).toBe("the DD-API found no data");
    expect(ddapiFailure(LATEST)).toBeUndefined();
  });
});
