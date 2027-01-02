// Offline: two votes on one day have a fixed order.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

describe("besluit order", () => {
  // Volgorde restarts per agendapunt (live 2026-12-22), so the day alone does not order two votes on it
  const ASC = "Agendapunt/Activiteit/Datum,Agendapunt/Activiteit/Aanvangstijd,Agendapunt/Volgorde,Volgorde,Id";
  const DESC = "Agendapunt/Activiteit/Datum desc,Agendapunt/Activiteit/Aanvangstijd desc,Agendapunt/Volgorde desc,Volgorde desc,Id";

  test.each([
    ["tk_vote", { reference: "2026Z1" }, ASC],
    ["tk_case", { zaak: "2026Z1" }, ASC],
    ["tk_dossier", { dossier: "36600" }, DESC],
  ])("%s orders votes across agendapunten of one day", async (tool, input, order) => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call(tool, input).catch(() => undefined);
    expect(calls.map((c) => decodeURIComponent(c.url.replaceAll("+", " "))).join("\n")).toContain(order);
  });
});
