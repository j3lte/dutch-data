/** The current year comes from Effect's Clock in Europe/Amsterdam, not from the process clock (which tests run in UTC). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { pickYears } from "../../../src/sources/cbs/aggregate.ts";
import { latestTable } from "../../../src/sources/cbs/catalog.ts";
import { GEBIEDEN } from "../../../src/sources/cbs/tables.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES, GEBIEDEN_2026 } from "../../fixtures/cbs/tables.ts";
import { drive, testSession, type TestSession } from "../../support/effect.ts";

// 31 Dec 2026 23:30 UTC = 1 Jan 2027 00:30 in Amsterdam
const NEW_YEAR_EVE_UTC = Date.UTC(2026, 11, 31, 23, 30);
const GEBIEDEN_2027 = { ...GEBIEDEN_2026, id: "88888NED", title: "Gebieden in Nederland 2027" };

let session: TestSession;
beforeEach(() => {
  session = testSession({ route: fakeCbs([...ALL_TABLES, GEBIEDEN_2027]), clock: "test" });
});
afterEach(() => session.dispose());

const atNewYear = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(NEW_YEAR_EVE_UTC), e);

describe("the year from the Effect clock", () => {
  test("latestTable: a table of the Amsterdam year is current, not early", async () => {
    const t = await session.run(drive(atNewYear(latestTable(GEBIEDEN))));
    expect(t.title).toBe("Gebieden in Nederland 2027");
  });
  test("pickYears: no time dimension takes the Amsterdam year's classification", async () => {
    const p = await session.run(drive(atNewYear(pickYears([9999]))));
    expect(p.get(9999)).toBe(2027);
  });
});
