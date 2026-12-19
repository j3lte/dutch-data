import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { herindelingen, herindelingenMany, herindelingenOf } from "../../../src/sources/cbs/herindeling.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES } from "../../fixtures/cbs/tables.ts";
import { json, type Route, runTest, testSession, world } from "../../support/effect.ts";

/** 03759ned's RegioS descriptions as published (2026-12-18), shortened. */
const AMSTERDAM =
  "Gemeentelijke herindeling per 24-03-2022, ontvangen van:\r\n- Amsterdam (GM0363),\r\n... 16540 hectare met 458397 woningen en 882633 inwoners \r\n- Weesp (GM0457),\r\n... 2272 hectare met 9526 woningen en 20766 inwoners\r\n\r\nGrenswijziging per 01-01-2014, ontvangen van:\r\n- Haarlemmermeer (GM0394),\r\n... 1 hectare met 0 woningen en 170 inwoners\r\n";
const VOORNE =
  "Ontstaan per 01-01-2023, ontvangen van:\r\n- Brielle (GM0501),\r\n... 2755 hectare met 8301 woningen en 18024 inwoners\r\n- Hellevoetsluis (GM0530),\r\n... x\r\n- Westvoorne (GM0614),\r\n... x\r\n\r\n";

describe("herindelingen", () => {
  test("whole gemeenten received (herindeling, ontstaan) with their date; grenswijzigingen left out", () => {
    expect(herindelingen("GM0363", AMSTERDAM)).toEqual([{ datum: "2022-03-24", codes: ["GM0363", "GM0457"] }]);
    expect(herindelingen("GM1992", VOORNE)).toEqual([{ datum: "2023-01-01", codes: ["GM0501", "GM0530", "GM0614"] }]);
  });
  test("a herindeling that doesn't list the gemeente itself still counts it; nothing: empty", () => {
    expect(herindelingen("GM0439", "Gemeentelijke herindeling per 01-01-2022, ontvangen van:\r\n- Beemster (GM0370),\r\n")).toEqual([{ datum: "2022-01-01", codes: ["GM0439", "GM0370"] }]);
    expect(herindelingen("GM0344", "")).toEqual([]);
  });
});

/** 03759ned's RegioSCodes: every GM code with its description, answering the startswith filter like CBS. */
const DESC: Record<string, string> = { GM0363: AMSTERDAM, GM1992: VOORNE };
function regioCodes(): Route {
  const cbs = fakeCbs(ALL_TABLES);
  return (u) => {
    if (!u.pathname.endsWith("/03759ned/RegioSCodes")) return cbs(u);
    const rows = ["GM0307", "GM0344", "GM0363", "GM1992"].map((id) => ({ Identifier: id, Description: DESC[id] ?? null }));
    return json({ value: rows });
  };
}
const herCalls = () => world().calls.filter((c) => c.url.includes("/03759ned/RegioSCodes"));

describe("herindelingenOf", () => {
  test("one startswith(Identifier,'GM') RegioSCodes request for every gemeente", async () => {
    const r = await runTest(herindelingenOf("GM0363"), { route: regioCodes() });
    expect(r).toEqual([{ datum: "2022-03-24", codes: ["GM0363", "GM0457"] }]);
    expect(herCalls()).toHaveLength(1);
    expect(new URL(herCalls()[0]?.url ?? "").searchParams.get("$filter")).toBe("startswith(Identifier,'GM')");
  });
  test("a gemeente without herindelingen, or unknown: empty", async () => {
    expect(await runTest(herindelingenOf("GM0344"), { route: regioCodes() })).toEqual([]);
    expect(await runTest(herindelingenOf("GM9999"), { route: regioCodes() })).toEqual([]);
  });
});

describe("herindelingen cache sharing", () => {
  test("herindelingenOf and herindelingenMany for other codes share one request", async () => {
    const s = testSession({ route: regioCodes() });
    try {
      await s.run(herindelingenOf("GM0363"));
      const many = await s.run(herindelingenMany(["GM1992", "GM0344", "GM0363"]));
      expect([...many.keys()].sort()).toEqual(["GM0363", "GM1992"]);
      await s.run(herindelingenOf("GM1992"));
      expect(s.world.calls.filter((c) => c.url.includes("/03759ned/RegioSCodes"))).toHaveLength(1);
    } finally {
      await s.dispose();
    }
  });
  test("a new Modified stamp on 03759ned refetches the herindelingen", async () => {
    const s = testSession({ route: regioCodes() });
    try {
      await s.run(herindelingenOf("GM0363"));
      const stored = await s.run(
        Effect.gen(function* () {
          const row = yield* (yield* CacheStore).get("cbs", "herindelingen2:03759ned");
          expect(row).toBeDefined();
          return row!;
        }),
      );
      const body = JSON.parse(stored.read()!) as { stamp: string; byCode: Record<string, unknown> };
      expect(Object.keys(body.byCode).sort()).toEqual(["GM0363", "GM1992"]);
      await s.run(herindelingenOf("GM0363"));
      expect(s.world.calls.filter((c) => c.url.includes("/03759ned/RegioSCodes"))).toHaveLength(1);
      // the table changed upstream: the stored Modified is older than the catalog's
      await s.run(Effect.flatMap(CacheStore, (st) => st.put("cbs", { ...stored, body: JSON.stringify({ ...body, stamp: "2000-01-01T00:00:00" }) })));
      await s.run(herindelingenOf("GM0363"));
      expect(s.world.calls.filter((c) => c.url.includes("/03759ned/RegioSCodes"))).toHaveLength(2);
    } finally {
      await s.dispose();
    }
  });
});
