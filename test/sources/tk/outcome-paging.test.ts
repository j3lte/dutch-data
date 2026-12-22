// Offline: tk_motions with an outcome refills its page and says what it did not see.
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";

useSession();

const entity = (url: URL) => url.pathname.split("/").at(-1);

const besluit = (soort: string, extra: object = {}) => ({ Soort: `Stemmen - ${soort}`, ...extra });
const zaak = (n: number, ...soorten: string[]) => ({ Nummer: `2026Z${n}`, Soort: "Motie", Besluit: soorten.map((s) => besluit(s)) });

describe("tk_motions outcome paging", () => {
  type R = { totaal: number; getoond: number; items: { nummer: string }[]; let_op?: string };
  function pages(total: number) {
    // odd numbers were aangehouden and later voted down
    return (u: URL) => {
      const url = new URL(u);
      if (entity(url) !== "Zaak") return undefined;
      const skip = Number(url.searchParams.get("$skip") ?? 0);
      const top = Number(url.searchParams.get("$top"));
      const value = Array.from({ length: Math.min(top, total - skip) }, (_, i) => skip + i).map((n) => (n % 2 ? zaak(n, "aangehouden", "verworpen") : zaak(n, "aangehouden")));
      return json({ "@odata.count": total, value });
    };
  }

  test("refills the page", async () => {
    const calls = mock(pages(100));
    const r = (await call("tk_motions", { outcome: "aangehouden", top: 4 })) as R;
    expect(r.items.map((i) => i.nummer)).toEqual(["2026Z0", "2026Z2", "2026Z4", "2026Z6"]);
    expect(calls).toHaveLength(2);
    expect(r.let_op).not.toContain("bekeken");
  });

  test("stops after 3 requests and says how many were seen", async () => {
    const calls = mock((u) => {
      const url = new URL(u);
      const skip = Number(url.searchParams.get("$skip") ?? 0);
      return json({ "@odata.count": 100, value: [zaak(skip, "aangehouden", "verworpen"), zaak(skip + 1, "aangehouden", "verworpen")] });
    });
    const r = (await call("tk_motions", { outcome: "aangehouden", top: 2 })) as R;
    expect(calls).toHaveLength(3);
    expect(r.getoond).toBe(0);
    expect(r.let_op).toContain("6 van 100 bekeken, verhoog top of vernauw de periode");
  });

  test("uitstellen is 'ever' also when the page holds everything", async () => {
    mock(pages(1));
    expect(((await call("tk_motions", { outcome: "uitstellen" })) as R).let_op).toContain("ooit uitgesteld");
  });
});
