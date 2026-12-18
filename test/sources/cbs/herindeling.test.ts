import { describe, expect, test } from "bun:test";
import { herindelingen, herindelingenOf } from "../../../src/sources/cbs/herindeling.ts";
import { json, runTest, world } from "../../support/effect.ts";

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

describe("herindelingenOf", () => {
  test("one filtered RegioSCodes request, cached", async () => {
    const route = (u: URL) => (u.pathname.endsWith("/RegioSCodes") ? json({ value: [{ Identifier: "GM0363", Description: AMSTERDAM }] }) : undefined);
    const r = await runTest(herindelingenOf("GM0363"), { route });
    expect(r).toEqual([{ datum: "2022-03-24", codes: ["GM0363", "GM0457"] }]);
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("$filter")).toBe("Identifier eq 'GM0363'");
  });
});
