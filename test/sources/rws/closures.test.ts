import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { closuresAt, closuresPeriod } from "../../../src/sources/rws/closures.ts";
import { json, runDriven, text, world } from "../../support/effect.ts";
import type { Route } from "../../support/effect.ts";

const NOW = Date.parse("2026-12-18T14:37:00Z");

function item(id: number, nr: number, extra: Record<string, unknown> = {}) {
  return {
    ntsSummaryId: id,
    ntsType: "FTM",
    ntsNumber: { organisation: "Rijkswaterstaat", year: 2026, number: nr, serialNumber: 1 },
    fairwayName: "Maas",
    startDate: Date.parse("2026-12-19T07:00:00Z"),
    limitationCode: "NOSERV",
    locationName: `Brug ${nr}`,
    location: [{ lat: 51.7, lon: 5.6 }],
    ...extra,
  };
}

const BLOCKED = [
  item(1, 100, { startDate: Date.parse("2026-12-20T07:00:00Z"), endDate: Date.parse("2026-12-20T15:00:00Z") }),
  item(2, 200, { fairwayName: "Middenhaven te Medemblik\tWesterhaven, Dokhaven te Medemblik", locationName: "Sluis Medemblik" }),
];
const HINDER = [item(2, 200), item(3, 300, { limitationCode: "CLEHEI", fairwayName: "Waal" })];

function frp(o: { blocked?: unknown } = {}): Route {
  return (u) => {
    if (!u.pathname.startsWith("/frp/api/messages/")) return undefined;
    if (u.pathname.endsWith("/nts/summaries")) return json(u.searchParams.get("limitationGroup") === "HINDERANCE" ? HINDER : (o.blocked ?? BLOCKED));
    if (u.pathname.endsWith("/ftm/Rijkswaterstaat-2026-100")) return json({ reasonCode: "REPAIR", contents: "Geen bediening\r\nwegens onderhoud." });
    if (u.pathname.endsWith("/ftm/Rijkswaterstaat-2026-200")) return text("Bad Request", 400);
    if (u.pathname.endsWith("/ftm/Rijkswaterstaat-2026-300")) return json({ reasonCode: "WORK", contents: "  " });
    return undefined;
  };
}

function summaryParams(): URLSearchParams[] {
  return world().calls.map((c) => new URL(c.url)).filter((u) => u.pathname.endsWith("/summaries")).map((u) => u.searchParams);
}

const BASE = { ookHinder: false, metReden: false, limit: 50 };

describe("closuresPeriod", () => {
  test("default: this hour to 7 days later, whole hours (stable cache key)", () => {
    expect(closuresPeriod(undefined, undefined, NOW)).toEqual([Date.parse("2026-12-18T14:00:00Z"), Date.parse("2026-12-25T14:00:00Z")]);
  });
  test("tot before van, or more than 31 days: input error", () => {
    expect(() => closuresPeriod("2026-12-20", "2026-12-19", NOW)).toThrow(ToolInputError);
    expect(() => closuresPeriod("2026-12-01", "2027-01-15", NOW)).toThrow(ToolInputError);
  });
});

describe("closures", () => {
  test("FTM BLOCKED summaries for the period; rows sorted by start with local times", async () => {
    const r = await runDriven(closuresAt(BASE, NOW), { route: frp() });
    const p = summaryParams()[0];
    expect(p?.get("ntsTypes")).toBe("FTM");
    expect(p?.get("limitationGroup")).toBe("BLOCKED");
    expect(p?.get("validFrom")).toBe(String(Date.parse("2026-12-18T14:00:00Z")));
    expect(r.aantal).toBe(2);
    expect(r.stremmingen[0]).toMatchObject({ nts: "2026-200", object: "Sluis Medemblik", beperking: "NOSERV", van: "2026-12-19T08:00:00+01:00", tot: null, lat: 51.7, lon: 5.6 });
    expect(r.stremmingen[1]).toMatchObject({ nts: "2026-100", tot: "2026-12-20T16:00:00+01:00" });
    expect(r.let[0]).toContain("Experimental");
  });

  test("ookHinder: a second request for HINDERANCE (sic), merged and deduplicated", async () => {
    const r = await runDriven(closuresAt({ ...BASE, ookHinder: true }, NOW), { route: frp() });
    expect(summaryParams().map((p) => p.get("limitationGroup")).sort()).toEqual(["BLOCKED", "HINDERANCE"]);
    expect(r.stremmingen.map((s) => s.nts).sort()).toEqual(["2026-100", "2026-200", "2026-300"]);
  });

  test("vaarweg matches either part of a tab-joined fairway name", async () => {
    const r = await runDriven(closuresAt({ ...BASE, vaarweg: "westerhaven, dokhaven te medemblik" }, NOW), { route: frp() });
    expect(r.stremmingen.map((s) => s.nts)).toEqual(["2026-200"]);
  });

  test("an answer that is no array of messages is an UpstreamError naming the API", async () => {
    const e = await runDriven(Effect.flip(closuresAt(BASE, NOW)), { route: frp({ blocked: { error: "x" } }) });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("frp");
    const e2 = await runDriven(Effect.flip(closuresAt(BASE, NOW)), { route: frp({ blocked: [{ startDate: 1 }] }) });
    expect(e2).toBeInstanceOf(UpstreamError);
  });

  test("metReden: one detail per row; a failed detail keeps the row with reden null and a note", async () => {
    const r = await runDriven(closuresAt({ ...BASE, metReden: true, limit: 20 }, NOW), { route: frp() });
    const byNts = new Map(r.stremmingen.map((s) => [s.nts, s]));
    expect(byNts.get("2026-100")).toMatchObject({ reden: "REPAIR", tekst: "Geen bediening wegens onderhoud." });
    expect(byNts.get("2026-200")).toMatchObject({ reden: null });
    expect(byNts.get("2026-200")?.fout).toBeDefined();
  });

  test("metReden: blank contents is no text", async () => {
    const r = await runDriven(closuresAt({ ...BASE, ookHinder: true, vaarweg: "Waal", metReden: true, limit: 20 }, NOW), { route: frp() });
    expect(r.stremmingen[0]).toMatchObject({ nts: "2026-300", reden: "WORK", tekst: null });
  });

  test("metReden with a limit over 20 (the default 50): clamped to 20, a let note says so", async () => {
    const many = Array.from({ length: 30 }, (_, k) => item(1000 + k, 5000 + k));
    const r = await runDriven(closuresAt({ ...BASE, metReden: true }, NOW), { route: frp({ blocked: many }) });
    expect(r.stremmingen).toHaveLength(20);
    expect(r.let.join(" ")).toContain("20");
  });

  test("drift in optional fields: endDate null is open-ended; a non-string fairwayName is an UpstreamError", async () => {
    const r = await runDriven(closuresAt(BASE, NOW), { route: frp({ blocked: [item(1, 100, { endDate: null })] }) });
    expect(r.stremmingen[0]?.tot).toBeNull();
    const e = await runDriven(Effect.flip(closuresAt(BASE, NOW)), { route: frp({ blocked: [item(1, 100, { fairwayName: 5 })] }) });
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("a detail answering JSON null keeps the row with a note", async () => {
    const route: Route = (u, c) => (u.pathname.endsWith("/ftm/Rijkswaterstaat-2026-100") ? json(null) : frp()(u, c));
    const r = await runDriven(closuresAt({ ...BASE, metReden: true, limit: 20 }, NOW), { route });
    const row = r.stremmingen.find((x) => x.nts === "2026-100");
    expect(row).toMatchObject({ reden: null });
    expect(row?.fout).toBeDefined();
  });
});

describe("closures: url", () => {
  test("vaarweginformatie.nl, after bron, also for an empty period", async () => {
    const r = await runDriven(closuresAt(BASE, NOW), { route: frp() });
    expect(r.url).toBe("https://www.vaarweginformatie.nl");
    const none = await runDriven(closuresAt(BASE, NOW), { route: frp({ blocked: [] }) });
    expect(none.url).toBe("https://www.vaarweginformatie.nl");
  });
});
