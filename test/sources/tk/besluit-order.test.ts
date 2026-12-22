// Offline: two votes on one day have a fixed order.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

describe("besluit order", () => {
  test.each([
    ["tk_vote", { reference: "2026Z1" }, "Agendapunt/Activiteit/Datum,Volgorde"],
    ["tk_case", { zaak: "2026Z1" }, "$orderby=Volgorde"],
    ["tk_dossier", { dossier: "36600" }, "Agendapunt/Activiteit/Datum desc,Volgorde desc"],
  ])("%s has a second key", async (tool, input, order) => {
    const calls = mock(() => json({ value: [] }));
    await call(tool, input).catch(() => undefined);
    expect(calls.map((c) => decodeURIComponent(c.url.replaceAll("+", " "))).join("\n")).toContain(order);
  });
});
