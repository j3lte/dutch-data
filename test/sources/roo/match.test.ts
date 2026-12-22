import { describe, expect, test } from "bun:test";
import { findOrgs, readQuery } from "../../../src/sources/roo/match.ts";
import { typeFromUri } from "../../../src/sources/roo/model.ts";
import { codeOf } from "../../../src/sources/roo/model.ts";
import { LIST } from "../../fixtures/roo/register.ts";
import { SEED } from "./fake.ts";

const ORGS = LIST.map((o) => ({ code: codeOf(o.uri), type: typeFromUri(o.type), naam: o.label }));
const FORMER = new Set(Object.keys(SEED.former));

function codes(q: string): string[] {
  return findOrgs(q, ORGS, SEED.was, FORMER).hits.map((h) => h.code);
}

describe("a name people type", () => {
  test.each([
    ["Enschede", ["gm0153"]],
    ["gemeente Enschede", ["gm0153"]],
    ["Den Haag", ["gm0518"]],
    ["'s-Gravenhage", ["gm0518"]],
    ["gemeente Utrecht", ["gm0344"]],
    ["provincie Utrecht", ["pv26"]],
    ["Utrecht", ["gm0344", "pv26"]],
    ["Bergen", ["gm0373", "gm0893"]],
    ["Bergen (NH)", ["gm0373"]],
    ["Bergen NH", ["gm0373"]],
    ["Bergen (L)", ["gm0893"]],
    ["BZK", ["mnre1034"]],
    ["ministerie van BZK", ["mnre1034"]],
    ["Justitie en Veiligheid", ["mnre1058"]],
    ["ministerie van Justitie", ["mnre1058"]],
    ["Belastingdienst", ["oorg12368"]],
    ["RIVM", ["oorg10123"]],
    ["UWV", ["zb000117"]],
    ["Hoogheemraadschap van Delfland", ["ws0372"]],
    ["waterschap Delfland", ["ws0372"]],
    ["s-Graveland", ["gm0390"]],
    ["KGG", ["mnre1182"]],
  ])("%s", (q, expected) => {
    expect(codes(q)).toEqual(expected);
  });

  test("a wrong spelling gives the nearest names, not a hit", () => {
    const found = findOrgs("Enschde", ORGS, SEED.was, FORMER);
    expect(found.hits).toEqual([]);
    expect(found.near.map((o) => o.code)).toContain("gm0153");
  });

  test("nothing like it: no hits and no near names", () => {
    expect(findOrgs("zzzzqqq", ORGS, SEED.was, FORMER)).toMatchObject({ hits: [], near: [] });
  });
});

describe("what kind of input it is", () => {
  test.each([
    ["gm0153", { soort: "code", waarde: "gm0153" }],
    ["GM0153", { soort: "code", waarde: "gm0153" }],
    ["mnre1034", { soort: "code", waarde: "mnre1034" }],
    ["00000001001589623000", { soort: "oin", waarde: "00000001001589623000" }],
    ["OIN 00000001001589623000", { soort: "oin", waarde: "00000001001589623000" }],
    ["08215195", { soort: "kvkNummer", waarde: "08215195" }],
    ["KvK-nummer: 08215195", { soort: "kvkNummer", waarde: "08215195" }],
    ["001589623", { soort: "rsin", waarde: "001589623" }],
    ["RSIN 001589623", { soort: "rsin", waarde: "001589623" }],
    ["enschede.nl", { soort: "domein", waarde: "enschede.nl" }],
    ["https://www.enschede.nl/", { soort: "domein", waarde: "enschede.nl" }],
    ["https://www.enschede.nl/contact?x=1", { soort: "domein", waarde: "enschede.nl" }],
    ["iemand@enschede.nl", { soort: "domein", waarde: "enschede.nl" }],
    ["gemeente Utrecht", { soort: "naam", waarde: "gemeente Utrecht" }],
    ["St. Eustatius", { soort: "naam", waarde: "St. Eustatius" }],
  ])("%s", (q, expected) => {
    expect(readQuery(q)).toEqual(expected as never);
  });
});
