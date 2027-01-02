/** politie_find_region: the best names first, a cut list is said, an outage is not an empty answer (review 2026-12-22). */
import { describe, expect, test } from "bun:test";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { json } from "../../support/effect.ts";
import { call, outcome, useRoute, useSession } from "./harness.ts";

type Hit = { code: string; naam: string; kind: string };
useSession();

/** The wijk/buurt search answers with these titles. */
function wijken(titles: [string, string][]): void {
  const f = fakePolitie();
  useRoute((u) =>
    u.pathname.includes("47022NED/WijkenEnBuurten") && u.searchParams.get("$filter")?.includes("substringof")
      ? json({ value: titles.map(([Key, Title]) => ({ Key, Title, Municipality: "GM0344" })) })
      : f(u),
  );
}

const names = (hits: Hit[]): string[] => hits.map((h) => h.naam);

describe("politie_find_region order", () => {
  test("exact name, then gemeenten and larger regions, then names starting with it, then fragments", async () => {
    wijken([
      ["BU03440001", "Oud-Amersfoortkwartier"],
      ["BU03440002", "Amersfoortseweg"],
    ]);
    const o = await call<Hit[]>("politie_find_region", { query: "Amers" });
    expect(names(o)).toEqual(["Amersfoort", "Amersfoortseweg (GM0344)", "Oud-Amersfoortkwartier (GM0344)"]);
  });

  test("an exact wijk or woonplaats comes before a region that only contains the name", async () => {
    const o = await call<Hit[]>("politie_find_region", { query: "Haren" });
    expect(o[0]?.naam).toBe("Haren");
  });

  test.each([
    ["Bergen (NH)", ["GM0373", "WP3047"]],
    ["Bergen (NH.)", ["GM0373", "WP3047"]],
    ["Bergen (L)", ["GM0893"]],
    ["Utrecht (PV)", ["PV26"]],
  ])("a name with its suffix comes before the others of that name: %s", async (query, first) => {
    const o = await call<Hit[]>("politie_find_region", { query, top: 50 });
    expect(o.slice(0, first.length).map((h) => h.code)).toEqual(first);
    expect(o.length).toBeGreaterThan(first.length);
  });

  test("a cut list says how many there are", async () => {
    wijken(Array.from({ length: 8 }, (_, i) => [`BU0344000${i}`, `Amersfoortlaan ${i}`]));
    const o = await call<{ totaal: number; regios: Hit[]; let: string }>("politie_find_region", { query: "Amersfoort", top: 3 });
    expect(o.totaal).toBe(9);
    expect(o.regios.map((h) => h.code)[0]).toBe("GM0307");
    expect(o.regios).toHaveLength(3);
    expect(o.let).toContain("top");
  });

  test("an outage of the wijk/buurt search is a failure, not fewer hits", async () => {
    const f = fakePolitie();
    useRoute((u) => (u.pathname.includes("/WijkenEnBuurten") ? new Response("down", { status: 503 }) : f(u)));
    const r = await outcome("politie_find_region", { query: "Amersfoort" });
    expect(r.isError).toBe(true);
  });

  test("no wijk/buurt of that name is no error", async () => {
    wijken([]);
    expect(names(await call<Hit[]>("politie_find_region", { query: "Amersfoort" }))).toEqual(["Amersfoort"]);
  });
  test("buurten with exactly the asked name do not push the gemeente out", async () => {
    wijken(Array.from({ length: 3 }, (_, i) => [`BU0344000${i}`, "Amersfoort"]));
    const o = await call<{ regios: Hit[] }>("politie_find_region", { query: "Amersfoort", top: 2 });
    expect(o.regios[0]?.code).toBe("GM0307");
  });

  test("without a suffix a buurt of exactly that name does not go before the gemeenten", async () => {
    wijken([["BU03730001", "Bergen"]]);
    const o = await call<Hit[]>("politie_find_region", { query: "Bergen" });
    expect(o.slice(0, 2).map((h) => h.code)).toEqual(["GM0373", "GM0893"]);
  });

  test("names that start with it, then a later word, then fragments inside a word with regions first", async () => {
    wijken([
      ["BU03440001", "Vredenburg"],
      ["BU03440002", "Nieuw-Ede"],
      ["BU03440003", "Edeseweg"],
    ]);
    const o = names(await call<Hit[]>("politie_find_region", { query: "Ede", top: 50 }));
    expect(o.slice(0, 3)).toEqual(["Edeseweg (GM0344)", "Nieuw-Ede (GM0344)", "Nederland"]);
    expect(o.at(-1)).toBe("Vredenburg (GM0344)");
  });

  test("an exact wijk or buurt: the fragments still count", async () => {
    wijken([
      ["BU03440001", "Lombok"],
      ["BU03440002", "Lombok-Oost"],
    ]);
    expect(names(await call<Hit[]>("politie_find_region", { query: "Lombok" }))).toEqual(["Lombok (GM0344)", "Lombok-Oost (GM0344)"]);
  });

  test("a cut list of hundreds is an exact count, and the hint does not promise that gemeente filters regions", async () => {
    wijken(Array.from({ length: 250 }, (_, i) => [`BU0344${String(i).padStart(4, "0")}`, `Zeeweg ${i}`]));
    const o = await call<{ totaal: number; let: string }>("politie_find_region", { query: "Zeeweg", top: 3 });
    expect(o.let).toContain("3 of 250 shown");
    expect(o.let).not.toContain("or more");
    expect(o.let).toContain("gemeente narrows wijken/buurten only");
  });

});
