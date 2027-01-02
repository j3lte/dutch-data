// Offline: outcome filters follow the deciding vote, removed rows are filtered in lambdas, withdrawn questions are not open.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

type Calls = { url: string }[];
function filterOf(calls: Calls, entity: string): string {
  const u = calls.map((c) => new URL(c.url)).find((x) => x.pathname.endsWith(`/${entity}`));
  return u?.searchParams.get("$filter") ?? u?.searchParams.get("$apply") ?? "";
}

const besluit = (soort: string, datum: string) => ({ Soort: `Stemmen - ${soort}`, Agendapunt: { Activiteit: { Datum: `${datum}T00:00:00+01:00` } } });

describe("tk_motions outcome", () => {
  test("drops a motie whose deciding vote went another way, and says so", async () => {
    mock((u) =>
      new URL(u).pathname.endsWith("/Zaak")
        ? json({
            "@odata.count": 2,
            value: [
              { Nummer: "2026Z1", Soort: "Motie", Besluit: [besluit("aangehouden", "2026-11-01"), besluit("verworpen", "2026-12-01")] },
              { Nummer: "2026Z2", Soort: "Motie", Besluit: [besluit("aangehouden", "2026-11-01"), besluit("uitstellen", "2026-12-01")] },
            ],
          })
        : undefined,
    );
    const r = (await call("tk_motions", { outcome: "aangehouden" })) as { getoond: number; items: { nummer: string }[]; let_op?: string };
    expect(r.items.map((i) => i.nummer)).toEqual(["2026Z2"]);
    expect(r.getoond).toBe(1);
    expect(r.let_op).toContain("ooit");
  });
});

describe("tk_success_rate", () => {
  test("says that an outcome means ever voted so", async () => {
    mock(() => json({ "@odata.count": 0, value: [] }));
    const r = (await call("tk_success_rate", { since: "2026-01-01" })) as { noot: string };
    expect(r.noot).toContain("ooit");
  });
});

describe("tk_case besluiten", () => {
  test("carry their date, oldest first", async () => {
    mock((u) =>
      new URL(u).pathname.endsWith("/Zaak")
        ? json({ value: [{ Nummer: "2026Z1", Besluit: [besluit("verworpen", "2026-12-01"), besluit("aangehouden", "2026-11-01")] }] })
        : undefined,
    );
    const r = (await call("tk_case", { zaak: "2026Z1" })) as { Besluit: Record<string, unknown>[] };
    expect(r.Besluit.map((b) => b.Datum)).toEqual(["2026-11-01", "2026-12-01"]);
    expect(r.Besluit[0]).not.toHaveProperty("Agendapunt");
  });
});

describe("removed rows in lambdas", () => {
  test.each([
    ["tk_motions", { party: "SGP" }, "Zaak", "a/Verwijderd eq false and a/Rol eq 'Indiener'"],
    ["tk_questions", { party: "SGP" }, "Zaak", "a/Verwijderd eq false and a/Rol eq 'Indiener'"],
    ["tk_questions", { addressedTo: "financiën" }, "Zaak", "a/Verwijderd eq false and a/Rol eq 'Gericht aan'"],
    ["tk_vote", { reference: "2026D61434" }, "Zaak", "d/Verwijderd eq false and d/Nummer eq"],
    ["tk_ranking", { since: "2026-01-01" }, "ZaakActor", "Zaak/Verwijderd eq false"],
    ["tk_success_rate", { since: "2026-01-01" }, "ZaakActor", "Zaak/Verwijderd eq false"],
  ])("%s %o", async (tool, input, entity, clause) => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call(tool, input).catch(() => undefined);
    expect(filterOf(calls, entity)).toContain(clause);
  });
});

describe("withdrawn questions", () => {
  const INTREKKING = "Mededeling (intrekking schriftelijke vragen)";

  test("open: true leaves them out", async () => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_questions", { open: true });
    expect(filterOf(calls, "Zaak")).toContain(`d/Soort eq '${INTREKKING}'`);
  });

  test("listed otherwise, they are marked and do not age", async () => {
    mock(() => json({ "@odata.count": 1, value: [{ Nummer: "2026Z1", Datum: "2026-01-05T00:00:00+01:00", Document: [{ Soort: INTREKKING }] }] }));
    const r = (await call("tk_questions", {})) as { items: { beantwoord: unknown; dagenOpen: unknown }[] };
    expect(r.items[0]).toMatchObject({ beantwoord: "ingetrokken", dagenOpen: null });
  });
});
