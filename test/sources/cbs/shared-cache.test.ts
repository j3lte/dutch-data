/**
 * Cross-source cache sharing: the politie and rws population/herindeling lookups and the cbs ones go through the same
 * level fetches, so a call of one source after another's makes no second request for rows already cached.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { herindelingenMany, herindelingenOf } from "../../../src/sources/cbs/herindeling.ts";
import { populationOf } from "../../../src/sources/cbs/population.ts";
import { population as politiePopulation } from "../../../src/sources/politie/population.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES } from "../../fixtures/cbs/tables.ts";
import { json, type Route, testSession, type TestSession } from "../../support/effect.ts";

let session: TestSession;
const cbs = fakeCbs(ALL_TABLES);
const route: Route = (u) => (u.pathname.endsWith("/03759ned/RegioSCodes") ? json({ value: [{ Identifier: "GM0363", Description: "Gemeentelijke herindeling per 24-03-2022, ontvangen van:\r\n- Weesp (GM0457),\r\n" }, { Identifier: "GM0457", Description: "Opgeheven per 24-03-2022, overgegaan naar:\r\n- Amsterdam (GM0363),\r\n" }, { Identifier: "GM0344", Description: null }] }) : cbs(u));

beforeEach(() => {
  session = testSession({ route });
});
afterEach(() => session.dispose());

const count = (part: string, entity: string) => session.world.calls.filter((c) => c.url.includes(part) && c.url.includes(entity)).length;

describe("cache keys shared across sources", () => {
  test("a politie population call, then a cbs one for other gemeenten: one 03759ned Observations request", async () => {
    await session.run(politiePopulation(["GM0344", "GM0363"], [2025]));
    const pop = await session.run(populationOf(["GM0307", "GM0518", "GM0344"], [2025]));
    expect(count("03759ned", "/Observations")).toBe(1);
    expect(pop.get("GM0307", 2025)).not.toBeNull();
  });
  test("an rws-style herindelingenOf, then an aggregate's herindelingenMany: one RegioSCodes request", async () => {
    const one = await session.run(herindelingenOf("GM0363"));
    const many = await session.run(herindelingenMany(["GM0344", "GM0363"]));
    expect(count("03759ned", "/RegioSCodes")).toBe(1);
    expect(many.get("GM0363")).toEqual(one);
  });
});
