import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { gantries } from "../../../src/sources/ndw/msi.ts";
import { type Route, runDriven, world } from "../../support/effect.ts";
import { callE, fixtureXml, gz } from "./helpers.ts";

// fixture (live 2026-12-18): A13 L km 15.9 lanes 1-2 blank, 3 closed (its display event comes before its location);
// km 16.19 lanes 1-2 restriction_end, 3 closed; A12 L two blank signs; A13 parallel carriageway g km 18.7 "80" red ring
const XML = fixtureXml("msi.xml");

function event(uuid: string, body: string): string {
  return `<event><ts_event>2026-12-18T15:00:00Z</ts_event><ts_state>2026-12-18T15:00:00.000Z</ts_state><sign_id><uuid>${uuid}</uuid></sign_id>${body}</event>`;
}
function sign(uuid: string, lane: number, km: number, display: string): string {
  return event(uuid, `<lanelocation><road>A2</road><carriageway>R</carriageway><lane>${lane}</lane><km>${km}</km></lanelocation>`) + event(uuid, `<display>${display}</display>`);
}
const SPEEDS = `<x>${sign("a", 1, 50.1, '<speedlimit flashing="false" red_ring="true">80</speedlimit>')}${sign("b", 2, 50.1, '<speedlimit flashing="false" red_ring="false">90</speedlimit>')}${sign("c", 3, 50.1, '<lane_closed_ahead flashing="true"><merge_left/></lane_closed_ahead>')}${sign("d", 4, 50.1, '<lane_open flashing="false"/>')}${sign("e", 1, 51.0, '<something_new/>')}</x>`;

describe("gantries", () => {
  test("signs pair with their location whatever the event order; one gantry per road, carriageway and km, lanes in order", () => {
    const g = gantries(XML);
    expect(g.find((x) => x.weg === "A13" && x.km === 15.9)).toEqual({ weg: "A13", rijbaan: "L", km: 15.9, banen: ["", "", "X"], sinds: "2026-12-18T11:57:54+01:00" });
    expect(g.find((x) => x.km === 16.19)?.banen).toEqual(["einde", "einde", "X"]);
    expect(g.find((x) => x.rijbaan === "g")?.banen).toEqual(["80"]);
  });

  test("displays: red ring is the limit, without it advice; merge arrows; open; unknown kept by name", () => {
    const g = gantries(SPEEDS);
    expect(g.find((x) => x.km === 50.1)?.banen).toEqual(["80", "90 advies", "naar links (knippert)", "open"]);
    expect(g.find((x) => x.km === 51)?.banen).toEqual(["something_new"]);
  });
});

const route = (xml = XML): Route => (u) => (u.pathname === "/Matrixsignaalinformatie.xml.gz" ? gz(xml) : undefined);

describe("ndw_matrix_signs", () => {
  test("a road's gantries by km; all-blank gantries left out unless ookLeeg; road spelled any way", async () => {
    const r = await runDriven(callE("ndw_matrix_signs", { wegnummer: "a013" }), { route: route() });
    expect((r.portalen as { km: number }[]).map((x) => x.km)).toEqual([15.9, 16.19, 18.7]);
    expect(r.aantal).toBe(3);
    const blank = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A12", ookLeeg: true }), { route: route() });
    expect(blank.aantal).toBe(2);
    expect((await runDriven(callE("ndw_matrix_signs", { wegnummer: "A12" }), { route: route() })).aantal).toBe(0);
  });

  test("km range and rijbaan filter", async () => {
    const r = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A13", vanKm: 16, totKm: 20, rijbaan: "L" }), { route: route() });
    expect((r.portalen as { km: number }[]).map((x) => x.km)).toEqual([16.19]);
  });

  test("limit, and a second call within 60 s fetches nothing", async () => {
    const r = await runDriven(Effect.flatMap(callE("ndw_matrix_signs", { wegnummer: "A13", limit: 1 }), () => callE("ndw_matrix_signs", { wegnummer: "A13", limit: 1 })), { route: route() });
    expect((r.portalen as unknown[]).length).toBe(1);
    expect(r.aantal).toBe(3);
    expect(world().calls).toHaveLength(1);
  });
});

describe("ndw_matrix_signs: url", () => {
  test("one url after bron, also for a road without gantries", async () => {
    const r = await runDriven(callE("ndw_matrix_signs", { wegnummer: "a013" }), { route: route() });
    expect(r.url).toBe("https://docs.ndw.nu/producten/msi/");
    expect(Object.keys(r).indexOf("url")).toBe(Object.keys(r).indexOf("bron") + 1);
    const none = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A99" }), { route: route() });
    expect(none.aantal).toBe(0);
    expect(none.url).toBe("https://docs.ndw.nu/producten/msi/");
  });
});

describe("ndw_matrix_signs: why there is nothing", () => {
  test("blank signs and no signs read differently", async () => {
    const blank = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A12" }), { route: route() });
    expect(String(blank.let)).toBe("2 gantries here, all blank (ookLeeg lists them).");
    const none = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A99" }), { route: route() });
    expect(String(none.let)).toBe("No matrix signs here: check the road, km range and rijbaan.");
    const shown = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A13" }), { route: route() });
    expect(shown.let).toBeUndefined();
  });
});

describe("ndw_matrix_signs: one blank gantry", () => {
  test("is singular", async () => {
    const xml = `<x>${sign("a", 1, 50.1, "<blank/>")}</x>`;
    const r = await runDriven(callE("ndw_matrix_signs", { wegnummer: "A2" }), { route: route(xml) });
    expect(String(r.let)).toBe("1 gantry here, blank (ookLeeg lists it).");
  });
});
