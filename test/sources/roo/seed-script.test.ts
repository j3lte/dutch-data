import { describe, expect, test } from "bun:test";
import seedJson from "../../../src/sources/roo/changes-seed.json" with { type: "json" };
import { buildSeed, detailsNeeded, isChangeable, reusable } from "../../../scripts/roo-changes.ts";

const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";

function org(path: string, type: string, label: string) {
  return { uri: ID + path, type: DEF + type, label };
}

const list = [
  org("gemeente/gm0001", "Gemeente", "gemeente Oud"),
  org("gemeente/gm0002", "Gemeente", "gemeente Nieuw"),
  org("zbo/zb000001", "Zbo", "Gestopt"),
  org("zbo/zb000002", "Zbo", "Zonder classificatie"),
  org("zbo/zb000003", "Zbo", "Met classificatie"),
];
const active = new Set([`${ID}gemeente/gm0002`, `${ID}zbo/zb000003`]);

describe("the seed of the change events", () => {
  test("every body's own record is asked (its afkorting), but not a geographic one an event ended", () => {
    const asked = detailsNeeded(list, active, new Map([["gm0001", "2018-12-31"]]));
    expect(asked).toEqual(list.map((o) => o.uri).filter((u) => !u.endsWith("gm0001")));
  });

  test("the register's afkorting of a body that exists goes with its name, that of a former one does not", () => {
    const seed = buildSeed({
      today: "2026-12-22",
      list,
      active,
      events: [],
      versions: [],
      details: [
        { uri: `${ID}zbo/zb000003`, afkorting: "MC" },
        { uri: `${ID}zbo/zb000001`, afkorting: "GS", einddatum: "2020-05-01" },
      ],
    });
    expect(seed.namen).toContainEqual(["zb000003", "zbo", "Met classificatie", "MC"]);
    expect(seed.namen).toContainEqual(["zb000001", "zbo", "Gestopt"]);
  });

  test("a refresh asks again what can have changed, and nothing else", () => {
    const before = { gecontroleerd: "2026-12-22", former: { zb000001: "2020-05-01" }, events: [{ id: "so/wzg_1", datum: "2027-01-01" }, { id: "so/wzg_2", datum: "2019-01-01" }, { id: "so/wzg_3", datum: "" }] };
    expect(isChangeable("zb000002", before)).toBe(true);
    expect(isChangeable("zb000001", before)).toBe(false);
    expect(isChangeable("wzg_1", before)).toBe(true);
    expect(isChangeable("wzg_3", before)).toBe(true);
    expect(isChangeable("wzg_2", before)).toBe(false);
    expect(isChangeable("hv_1", before)).toBe(false);
    expect(isChangeable("list", before)).toBe(true);
    expect(isChangeable("events", before)).toBe(true);
  });

  test("a kept answer that can change is used again within one run, not at a later refresh", () => {
    const day = 86_400_000;
    expect(reusable(true, 2 * day)).toBe(true);
    expect(reusable(true, 8 * day)).toBe(false);
    expect(reusable(false, 800 * day)).toBe(true);
  });

  test("a former geographic body that no event ended is asked for its end date", () => {
    expect(detailsNeeded(list, active, new Map())).toContain(`${ID}gemeente/gm0001`);
    const seed = buildSeed({ today: "2026-12-22", list, active, events: [], versions: [], details: [{ uri: `${ID}gemeente/gm0001`, einddatum: "2017-12-20" }] });
    expect(seed.former).toEqual({ gm0001: "2017-12-20" });
  });

  test("the names of all bodies are kept, so a lookup by name needs no list", () => {
    const seed = buildSeed({ today: "2026-12-22", list, active, events: [], versions: [], details: [] });
    expect(seed.namen).toContainEqual(["zb000001", "zbo", "Gestopt"]);
    expect(seed.namen).toHaveLength(5);
  });

  test("in the committed seed every former body has its last day", () => {
    expect(Object.entries(seedJson.former).filter(([, tot]) => tot === "")).toEqual([]);
  });

  test("former: every geographic body without a classification, and others with a past end date", () => {
    const seed = buildSeed({
      today: "2026-12-22",
      list,
      active,
      events: [{ uri: `${ID}gemeente/wzg_1`, type: `${DEF}Uitbreiding`, tijdstipWijziging: "2019-01-01T00:00:00+01:00", invalidated: [`${ID}gemeente/gm0001`], used: [`${ID}gemeente/gm0002`] }],
      versions: [{ uri: `${ID}gemeente/hv_9`, label: "gemeente Vroeger", einddatumHV: "2018-12-31", specializationOf: `${ID}gemeente/gm0002` }],
      details: [
        { uri: `${ID}zbo/zb000001`, einddatum: "2020-05-01" },
        { uri: `${ID}zbo/zb000002` },
      ],
    });
    expect(seed.gecontroleerd).toBe("2026-12-22");
    expect(seed.former).toEqual({ gm0001: "2018-12-31", zb000001: "2020-05-01" });
    expect(seed.current).toEqual(["zb000002"]);
    expect(seed.was).toEqual({ hv_9: { code: "gm0002", naam: "gemeente Vroeger", tot: "2018-12-31" } });
    expect(seed.events.map((e) => e.id)).toEqual(["gemeente/wzg_1"]);
  });

  test("an end date still ahead is kept too, unless an announced event is about the body: that can still move", () => {
    const seed = buildSeed({
      today: "2026-12-22",
      list,
      active,
      events: [{ uri: `${ID}zbo/wzg_2`, type: `${DEF}Opheffing`, tijdstipWijziging: "2027-01-01T00:00:00+01:00", invalidated: [`${ID}zbo/zb000002`] }],
      versions: [],
      details: [
        { uri: `${ID}zbo/zb000003`, einddatum: "2028-04-30", afkorting: "MC" },
        { uri: `${ID}zbo/zb000002`, einddatum: "2026-12-31" },
      ],
    });
    expect(seed.former).toEqual({ gm0001: "", zb000003: "2028-04-30" });
    expect(seed.namen).toContainEqual(["zb000003", "zbo", "Met classificatie", "MC"]);
    expect(seed.current).toContain("zb000002");
  });
});
