/** The address safety profile when months are missing, and fuzzy geocoding (review 2026-12-22). */
import { describe, expect, test } from "bun:test";
import { fakePolitie } from "../../fixtures/politie/fake.ts";
import { json } from "../../support/effect.ts";
import { call, useRoute, useSession } from "./harness.ts";

type Row = Record<string, unknown>;
type Profile = { vergelijking: Row[]; let?: string; benadering?: boolean };
useSession();

/** The buurt's rows of the monthly wijk/buurt table, changed. */
function buurtRows(change: (rows: Row[]) => Row[]): void {
  const f = fakePolitie();
  useRoute(async (u: URL) => {
    const r = f(u);
    if (!r || !u.pathname.includes("47022NED/TypedDataSet")) return r;
    const b = (await r.json()) as { value: Row[] };
    return json({ value: change(b.value) });
  });
}

const isBuurt = (x: Row): boolean => String(x.WijkenEnBuurten).startsWith("BU0363AE02");
const profile = () => call<Profile>("politie_neighbourhood_profile", { location: "Dam 1, Amsterdam" });

describe("neighbourhood profile with missing months", () => {
  test.each([
    ["no rows", (rows: Row[]) => rows.filter((x) => !isBuurt(x))],
    ["only nulls", (rows: Row[]) => rows.map((x) => (isBuurt(x) ? { ...x, GeregistreerdeMisdrijven_1: null } : x))],
  ])("%s: unknown, not 0", async (_name, change) => {
    buurtRows(change);
    const o = await profile();
    expect(o.vergelijking[0]).toMatchObject({ code: "BU0363AE02", misdrijven12m: null, per1000: null });
    expect(o.let).toContain("BU0363AE02: geen cijfers");
  });

  test("some months: the count says how many", async () => {
    buurtRows((rows) => rows.map((x) => (isBuurt(x) && x.Perioden === "2026MM02" ? { ...x, GeregistreerdeMisdrijven_1: null } : x)));
    const o = await profile();
    expect(o.let).toContain("BU0363AE02: 11 van 12 maanden");
  });

  test("all months: no note about months", async () => {
    expect((await profile()).let ?? "").not.toContain("months");
  });
});

describe("a fuzzy geocoder match is said", () => {
  test.each([
    ["politie_neighbourhood_profile", { location: "Damm 9, Amsterdam" }],
    ["politie_news", { near: "Damm 9, Amsterdam" }],
  ])("%s", async (name, input) => {
    const f = fakePolitie();
    useRoute((u) => {
      // nothing for the exact street and number: the fuzzy query answers
      if (u.hostname === "api.pdok.nl" && u.searchParams.get("fq")?.includes("straatnaam")) return json({ response: { numFound: 0, docs: [] } });
      if (u.hostname === "api.pdok.nl")
        return json({ response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363", wijkcode: "WK0363AE", buurtcode: "BU0363AE02" }] } });
      return f(u);
    });
    expect((await call<Profile>(name, input)).benadering).toBe(true);
  });
});
