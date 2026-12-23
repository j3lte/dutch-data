import { describe, expect, test } from "bun:test";
import { classifyParkeren, siteName, type ParkeerKlasse } from "../../../src/sources/rdw/parking-soort.ts";

/** Real names from the registry on 2026-12-23: areaname (mz4f-59fw) and areadesc (adw6-9hsg). */
const CASES: [(string | null)[], ParkeerKlasse][] = [
  [["Garage Meent", "Garage Meent (Rotterdam)"], "garage"],
  [[null, "Garage Raaks (Haarlem)"], "garage"],
  [["Brink garage"], "garage"],
  [["Stationsgarage"], "garage"],
  [["GAR061RKN Rokingarage"], "garage"],
  [["Parkeerdak Aarhof"], "garage"],
  [["Kruisstraat", "Garage Kruisstraat"], "garage"],
  [["Parkeerterrein P-Noord"], "terrein"],
  [["Parkeerplaats Unnaplein"], "terrein"],
  [[null, "Terrein De Zuid (Zandvoort) 812502"], "terrein"],
  [["PR Kralingse Zoom"], "parkride"],
  [["P+R Genneper Parken"], "parkride"],
  [["GAR042PRN P&R Noord", "P+R Noord"], "parkride"],
  [["GAR064ZB3 Zeeburg III P+R"], "parkride"],
  [["P + R Transferium"], "parkride"],
  [["Camperplaats"], "anders"],
  [["Gehandicapten parkeren tijd 1"], "anders"],
  [[null, "Paraplugebied Garage Parkeren"], "anders"],
  [["Betaald parkeren Enka"], "anders"],
  [["Skidatagarage fictief"], "test"],
  [[null, "Handhaaftijden testgebied"], "test"],
  [["P2 - Parkeergarage/terrein Sports"], "onduidelijk"],
  [["GAR059P07 Garage P7 Science Park", "Parkeerterrein P7 Science Park"], "onduidelijk"],
  [["Varkensweide"], "onduidelijk"],
  [["Gemeentehuis"], "onduidelijk"],
  [[null, null], "onduidelijk"],
];

describe("classifyParkeren", () => {
  test.each(CASES)("%j → %s", (names, klasse) => {
    expect(classifyParkeren(names)).toBe(klasse);
  });
});

describe("siteName", () => {
  test.each([
    ["P+R Kralingse Zoom (Rotterdam)", "PR Kralingse Zoom", "Rotterdam"],
    ["ROTTERDAM-Coolsingel", "Garage Coolsingel", "Rotterdam"],
    ["AMSTERDAM-Prins & Keizer", "Garage Prins & Keizer (Amsterdam)", "Amsterdam"],
    ["DEN HAAG-Strandweg", "Garage Strandweg (Den Haag)", "'s-Gravenhage"],
    ["Parkeergarage De Meent", "Meent (3011)", "Rotterdam"],
    ["P & R Noord", "Noord P+R", "Amsterdam"],
    ["Prins & Keizer", "Garage Prins en Keizer", "Amsterdam"],
  ])("%j and %j are one site in %s", (a, b, gemeente) => {
    expect(siteName(a, gemeente)).not.toBe("");
    expect(siteName(a, gemeente)).toBe(siteName(b, gemeente));
  });

  test.each([
    ["Parkeergarage spoorlaan (boven)", "Parkeergarage spoorlaan (onder)"],
    ["Garage P1", "Garage P2"],
    ["Garage Centrum Noord", "Garage Centrumnoord Oost"],
    // the gemeente name is dropped at the start or end only
    ["Garage Plein Utrecht Oost", "Garage Plein Oost"],
  ])("%j and %j stay apart", (a, b) => {
    expect(siteName(a, "Utrecht")).not.toBe(siteName(b, "Utrecht"));
  });

  test("a name of only generic words is empty, so it is never merged", () => {
    for (const n of ["Parkeergarage", "P+R station", "De garage (Utrecht)", "Utrecht"]) expect(siteName(n, "Utrecht")).toBe("");
  });
});
