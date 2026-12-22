import { describe, expect, test } from "bun:test";
import { buildSeed, detailsNeeded } from "../../../scripts/roo-changes.ts";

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
  test("details are only asked for bodies without a classification that are not geographic", () => {
    expect(detailsNeeded(list, active)).toEqual([`${ID}zbo/zb000001`, `${ID}zbo/zb000002`]);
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
});
