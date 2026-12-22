/** CBS's PresentationType reaches the count check, so an average is never summed (review 2026-12-22). */
import { describe, expect, test } from "bun:test";
import { fakeCbs, type FakeTable } from "../../fixtures/cbs/fake.ts";
import { runTest } from "../../support/effect.ts";
import { getMeta } from "../../../src/sources/cbs/meta.ts";
import { isCount } from "../../../src/sources/cbs/rates.ts";

const TABLE: FakeTable = {
  id: "70072ned",
  title: "Regionale kerncijfers Nederland",
  backend: "v4",
  dims: [{ id: "Perioden", kind: "TimeDimension", codes: [{ id: "2025JJ00", title: "2025" }] }],
  measures: [
    { id: "TOD315", title: "Type: Eenpersoonshuishouden", unit: "1 000 euro", presentation: "Relative" },
    { id: "TOD1", title: "Aantal huishoudens", unit: "aantal", presentation: "Absolute" },
  ],
};

describe("measure presentation", () => {
  test("Relative is not a count, Absolute is", async () => {
    const meta = await runTest(getMeta("70072ned"), { route: fakeCbs([TABLE]) });
    expect(meta.measures.map(isCount)).toEqual([false, true]);
  });
});
