import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { filterByName, pickBest, reduceDcat, reduceSources, reduceStatus, resolveOrg, statusByKey, type OrgSource, type StatusRow } from "../../../src/sources/raad/orgs.ts";
import { fixture } from "./support.ts";

const SOURCES = reduceSources(fixture("sources.json"));
const STATUS = statusByKey(reduceStatus(fixture("status.json")));

function resolve(input: string, status: ReadonlyMap<string, StatusRow> = STATUS) {
  return resolveOrg(input, SOURCES, status);
}

function withState(over: Record<string, Partial<StatusRow>>): Map<string, StatusRow> {
  const copy = new Map(STATUS);
  for (const [k, v] of Object.entries(over)) copy.set(k, { ...(STATUS.get(k) as StatusRow), ...v });
  return copy;
}

function failure(f: () => unknown): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a ToolInputError");
}

describe("reduce", () => {
  test("sources: aggregates are no council", () => {
    const keys = SOURCES.map((s) => s.key);
    expect(keys).not.toContain("all_ibabs");
    expect(keys).toContain("utrecht");
    expect(SOURCES.find((s) => s.key === "provincie_groningen")).toEqual({ key: "provincie_groningen", label: "Groningen", type: "provincie", supplier: expect.any(String), implemented: true });
  });

  test("an aggregate is recognised by isAggregate or by the type verzameling", () => {
    expect(reduceSources({ sources: [{ key: "a", label: "A", organizationType: "gemeente", isAggregate: true }, { key: "b", label: "B", organizationType: "verzameling", isAggregate: null }, { key: "c", label: "C", organizationType: "gemeente", isAggregate: null }] }).map((s) => s.key)).toEqual(["c"]);
  });

  test("status: dates in Amsterdam time, coverage ratio, successor of a discontinued council", () => {
    expect(STATUS.get("landgraaf")).toMatchObject({ state: "ok", cbsId: "GM0882", documenten: 1212, volledigheid: 1, nieuwsteVergadering: "2026-12-17", laatsteImport: "2026-12-21", stopgezet: null, opvolger: null });
    expect(STATUS.get("weesp")).toMatchObject({ state: "discontinued", stopgezet: "2022-03-24", opvolger: { key: "amsterdam", label: "Amsterdam" }, volledigheid: null });
    expect(STATUS.get("provincie_groningen")?.cbsId).toBeNull();
  });

  test("dcat: the oldest dated item per source key, from the dataset's period node", () => {
    const since = reduceDcat(fixture("dcat.json"));
    expect(since.utrecht).toBe("1996-11-26");
    expect(Object.keys(since)).toHaveLength(18);
    expect(reduceDcat({ "@graph": [] })).toEqual({});
  });
});

describe("resolveOrg", () => {
  test.each([
    // keys, labels, spellings
    ["utrecht", "utrecht"],
    ["provincie-utrecht", "provincie-utrecht"],
    ["Utrecht", "utrecht"],
    ["UTRECHT", "utrecht"],
    ["gemeente Utrecht", "utrecht"],
    ["Gemeente Utrecht", "utrecht"],
    ["provincie Utrecht", "provincie-utrecht"],
    ["gemeenteraad Utrecht", "utrecht"],
    ["gemeenteraad van Utrecht", "utrecht"],
    ["raad van de gemeente Utrecht", "utrecht"],
    ["de gemeente Utrecht", "utrecht"],
    ["de raad van Utrecht", "utrecht"],
    ["de gemeenteraad van Utrecht", "utrecht"],
    ["Utrecht (gemeente)", "utrecht"],
    ["Utrecht (provincie)", "provincie-utrecht"],
    ["Utrecht (PV)", "provincie-utrecht"],
    ["Limburg (waterschap)", "waterschap_limburg"],
    ["Provinciale Staten Utrecht", "provincie-utrecht"],
    ["Provinciale Staten van Utrecht", "provincie-utrecht"],
    ["Staten van de provincie Utrecht", "provincie-utrecht"],
    ["Provincie Utrecht", "provincie-utrecht"],
    ["Houten", "houten"],
    ["Amsterdam", "amsterdam"],
    ["Amsterdam Noord", "amsterdam_noord"],
    ["Weesp", "weesp"],
    // labels the key generator got wrong, and official names
    ["Den Haag", "den_haag"],
    ["'s-Gravenhage", "den_haag"],
    ["s-Gravenhage", "den_haag"],
    ["Den Bosch", "den_bosch"],
    ["'s-Hertogenbosch", "den_bosch"],
    ["Capelle aan den IJssel", "capelle_ad_ijssel"],
    ["Capelle Ad Ijssel", "capelle_ad_ijssel"],
    // shared labels: the type word picks one
    ["Groningen", "groningen"],
    ["gemeente Groningen", "groningen"],
    ["provincie Groningen", "provincie_groningen"],
    ["Limburg", "provincie_limburg"],
    ["provincie Limburg", "provincie_limburg"],
    ["waterschap Limburg", "waterschap_limburg"],
    // CBS codes, any case
    ["GM0014", "groningen"],
    ["gm0014", "groningen"],
    ["GM0321", "houten"],
    // GM0363: every Amsterdam stadsdeel has it; the council itself wins
    ["GM0363", "amsterdam"],
    // one council, two systems: the one that imports now wins
    ["Landgraaf", "landgraaf"],
    ["GM0882", "landgraaf"],
  ])("%s -> %s", (input, key) => {
    expect(resolve(input).org.key).toBe(key);
  });

  test("Groningen: the alternative is named with the key to use", () => {
    const r = resolve("Groningen");
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain("provincie_groningen");
    expect(r.notes[0]).toContain("provincie");
  });

  test("Limburg: provincie before waterschap, the waterschap named", () => {
    expect(resolve("Limburg").notes[0]).toContain("waterschap_limburg");
  });

  test("a name that is only one council has no note", () => {
    expect(resolve("provincie Groningen").notes).toEqual([]);
    expect(resolve("Houten").notes).toEqual([]);
  });

  test("GM0363 names the stadsdelen as alternatives", () => {
    const r = resolve("GM0363");
    expect(r.notes[0]).toContain("amsterdam_centrum");
  });

  test("GM0882: both keys known, the other one named", () => {
    expect(resolve("GM0882").notes[0]).toContain("landgraaf_ibabs");
    expect(resolve("Landgraaf").notes[0]).toContain("landgraaf_ibabs");
  });

  test("the tie rule: a system that imports now beats one that fails, even when it holds fewer documents", () => {
    const swapped = withState({ landgraaf: { state: "failing" }, landgraaf_ibabs: { state: "ok" } });
    expect(resolve("Landgraaf", swapped).org.key).toBe("landgraaf_ibabs");
    expect(resolve("GM0882", swapped).org.key).toBe("landgraaf_ibabs");
  });

  test("the tie rule: both failing, the one with more documents", () => {
    const both = withState({ landgraaf: { state: "failing" }, landgraaf_ibabs: { state: "failing" } });
    expect(resolve("GM0882", both).org.key).toBe("landgraaf_ibabs");
  });

  test("a name resolves without a status list; a code does not", () => {
    expect(resolve("Utrecht", new Map()).org.key).toBe("utrecht");
    expect(failure(() => resolve("GM0344", new Map())).message).toContain("cannot look up");
  });

  test("an unknown code or a provincie code is an input error", () => {
    expect(failure(() => resolve("GM9999")).message).toContain("no council with code GM9999");
    expect(failure(() => resolve("PV26")).hint).toContain("gemeente codes");
  });

  test("not found: the closest labels with their keys, and where else to look", () => {
    const e = failure(() => resolve("Utrechtt"));
    expect(e.message).toContain('no council found under the name "Utrechtt"');
    expect(e.hint).toContain("Closest: ");
    expect(e.hint).toContain("Utrecht (utrecht)");
    expect(e.hint).toContain("raad_sources");
    expect(e.hint).toContain("bekendmakingen_search");
  });

  test("not found with nothing near: no Closest list, still the pointers", () => {
    const e = failure(() => resolve("Zzzzzzzzzzzzzz"));
    expect(e.hint).not.toContain("Closest");
    expect(e.hint).toContain("raad_sources");
  });

  test("an aggregate is not a council", () => {
    expect(failure(() => resolve("all_ibabs")).message).toContain("no council found");
  });

  test("an explicit type with no such council is not found", () => {
    expect(failure(() => resolve("waterschap Houten")).message).toContain("no council found");
  });
});

describe("names that need more than their label", () => {
  const src = (key: string, label: string, type: string): OrgSource => ({ key, label, type, supplier: null, implemented: true });
  // keys and labels as the live list has them
  const REAL = [
    src("bergen", "Bergen", "gemeente"),
    src("bergen_nh", "Bergen Nh", "gemeente"),
    src("nuenen", "Nuenen", "gemeente"),
    src("rijnland", "Rijnland", "waterschap"),
    src("stichtse_rijnlanden", "Stichtse Rijnlanden", "waterschap"),
    src("de-dommel", "De Dommel", "waterschap"),
    src("hunze-en-aa", "Hunze En Aa", "waterschap"),
    src("hoogheemraadschap_hollands_noorderkwartier", "Hoogheemraadschap Hollands Noorderkwartier", "waterschap"),
  ];
  const real = (input: string) => resolveOrg(input, REAL, new Map());

  test.each([
    ["Bergen (NH.)", "bergen_nh"],
    ["Bergen (NH)", "bergen_nh"],
    ["gemeente Bergen (NH.)", "bergen_nh"],
    ["Bergen (L.)", "bergen"],
    ["Nuenen, Gerwen en Nederwetten", "nuenen"],
    ["Hunze en Aa's", "hunze-en-aa"],
    ["waterschap Hunze en Aa's", "hunze-en-aa"],
    ["het algemeen bestuur van hoogheemraadschap Rijnland", "rijnland"],
    ["algemeen bestuur van het hoogheemraadschap van Rijnland", "rijnland"],
    ["het waterschap De Dommel", "de-dommel"],
    ["HHNK", "hoogheemraadschap_hollands_noorderkwartier"],
    ["Hoogheemraadschap De Stichtse Rijnlanden", "stichtse_rijnlanden"],
    ["Hoogheemraadschap van Rijnland", "rijnland"],
    ["waterschap De Dommel", "de-dommel"],
    ["De Dommel", "de-dommel"],
  ])("%s -> %s, without a note", (input, key) => {
    expect(real(input)).toMatchObject({ org: { key }, notes: [] });
  });

  test("Bergen alone names the other Bergen, as a name and as a key", () => {
    for (const input of ["Bergen", "bergen", "gemeente Bergen"]) {
      expect(real(input).org.key).toBe("bergen");
      expect(real(input).notes.join()).toContain("bergen_nh");
    }
  });

  test("raad_sources lists only the Bergen that was named", () => {
    expect(filterByName("Bergen (NH.)", REAL, new Map()).map((s) => s.key)).toEqual(["bergen_nh"]);
    expect(filterByName("Bergen", REAL, new Map()).map((s) => s.key)).toEqual(["bergen", "bergen_nh"]);
  });
});

test("an exact key that is also a shared name keeps its council and names the others", () => {
  const r = resolve("groningen");
  expect(r.org.key).toBe("groningen");
  expect(r.notes.join()).toContain("provincie_groningen");
  expect(resolve("provincie_groningen").notes).toEqual([]);
});

describe("pickBest", () => {
  const src = (key: string, label: string): OrgSource => ({ key, label, type: "gemeente", supplier: null, implemented: true });
  const row = (key: string, state: string, documenten: number): StatusRow => ({ key, state, cbsId: null, laatsteImport: null, nieuwsteVergadering: null, documenten, volledigheid: null, stopgezet: null, opvolger: null });

  test("without a root key: still imported, then ok, then most documents, then key", () => {
    const pool = [src("x_b", "X"), src("x_a", "X"), src("x_c", "X")];
    const status = new Map([row("x_a", "failing", 10), row("x_b", "failing", 50), row("x_c", "ok", 1)].map((r) => [r.key, r]));
    expect(pickBest(pool, status).key).toBe("x_c");
    status.set("x_c", row("x_c", "failing", 1));
    expect(pickBest(pool, status).key).toBe("x_b");
    status.set("x_b", row("x_b", "failing", 10));
    expect(pickBest(pool, status).key).toBe("x_a");
  });

  test("a council no longer imported loses to one that is", () => {
    const pool = [{ ...src("y_a", "Y"), implemented: false }, src("y_b", "Y")];
    expect(pickBest(pool, new Map()).key).toBe("y_b");
  });

  test("a root key beats parts that are importing", () => {
    const pool = [src("z", "Z"), src("z_noord", "Z Noord")];
    const status = new Map([row("z", "failing", 1), row("z_noord", "ok", 99)].map((r) => [r.key, r]));
    expect(pickBest(pool, status).key).toBe("z");
  });
});

describe("filterByName (raad_sources)", () => {
  const keys = (input: string) => filterByName(input, SOURCES, STATUS).map((s) => s.key).sort();

  test.each([
    ["groningen", ["groningen", "provincie_groningen"]],
    ["gemeente groningen", ["groningen"]],
    ["limburg", ["provincie_limburg", "waterschap_limburg"]],
    ["landgraaf", ["landgraaf", "landgraaf_ibabs"]],
    ["GM0363", ["amsterdam", "amsterdam_centrum", "amsterdam_noord", "amsterdam_weesp"]],
    ["amsterdam", ["amsterdam", "amsterdam_centrum", "amsterdam_noord", "amsterdam_weesp"]],
    ["den haag", ["den_haag"]],
    ["xyzxyz", []],
    ["!!", []],
  ])("%s", (input, expected) => {
    expect(keys(input)).toEqual(expected);
  });
});
