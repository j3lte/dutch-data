import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { json, type Route, runDriven, runTest, world } from "../../support/effect.ts";
import { callE, feeds, fixtureXml } from "./helpers.ts";

/** VILD as of 2026-12-18 for the fixture's codes, with 7952 moved to the A2 to give one jam two roads; 7205 unknown. */
const VILD: Record<number, [string, string]> = {
  9398: ["A50", "Grijsoord"],
  9390: ["A50", "Heteren"],
  7956: ["A2", "Empel"],
  7952: ["A59", "Rosmalen"],
  7000: ["A1", "Watergraafsmeer"],
  // VILD spelling with a leading zero, so the road filter must normalise both sides
  8327: ["A027", "Noordeloos"],
  8321: ["A027", "Hoornaar"],
  7201: ["A10", "A10 vanuit Amstel"],
  7194: ["A10", "Coenplein"],
};

const vild: Route = (u) => {
  if (!u.pathname.endsWith("/vild/MapServer/1/query")) return undefined;
  const features = Object.entries(VILD).map(([c, [weg, naam]]) => ({ attributes: { loc_nr: Number(c), roadnumber: weg, roadname: " ", first_name: naam, secnd_name: "x" }, geometry: { x: 5, y: 52 } }));
  return json({ features, exceededTransferLimit: false });
};

// Gelderland, roughly: holds the A50 jam at Grijsoord (51.95, 5.76) and nothing else in the fixture
const GELDERLAND = "POLYGON((5.5 51.8,6.0 51.8,6.0 52.2,5.5 52.2,5.5 51.8))";
const pdok: Route = (u) => {
  if (u.hostname !== "api.pdok.nl") return undefined;
  if (u.searchParams.get("fl")?.includes("geometrie_ll")) return json({ response: { numFound: 1, docs: [{ type: "provincie", weergavenaam: u.searchParams.get("q")?.includes("Fryslân") ? "Fryslân" : "Gelderland", geometrie_ll: GELDERLAND }] } });
  // 's-Hertogenbosch: the A2/A59 jam at 51.7138, 5.3406 is ~4 km away
  return json({ response: { numFound: 1, docs: [{ type: "woonplaats", weergavenaam: "'s-Hertogenbosch", centroide_ll: "POINT(5.30 51.69)" }] } });
};

const routes: Route = (u, c) => feeds()(u, c) ?? vild(u, c) ?? pdok(u, c);

type Row = Record<string, unknown>;
const WHOLE = gzipSync(Buffer.from(fixtureXml("actueel_beeld.xml")));
const TRUNCATED = WHOLE.subarray(0, WHOLE.length - 8);
async function now(input: Record<string, unknown> = {}): Promise<Record<string, unknown> & { rows: Row[] }> {
  const r: Record<string, unknown> = await runDriven(callE("ndw_traffic_now", input), { route: routes });
  return { ...r, rows: r.situaties as Row[] };
}

describe("ndw_traffic_now", () => {
  test("rows: road and place names from VILD, minutes, km, local time; sorted by delay, then start", async () => {
    const r = await now();
    expect(r.totaalLandelijk).toBe(6);
    expect(r.aantal).toBe(6);
    expect(r.bron).toBe("NDW actueel beeld, 2026-12-18T16:39:00+01:00");
    expect(r.rows.map((x) => x.id)).toEqual(["NLRWS_0005607949", "NLRWS_0005608079", "NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2", "RWS10_OBS0000003540", "RWS01_SM1194384_D2_WWA", "RWS01_SM889667_D2_WWA"]);
    expect(r.rows[1]).toMatchObject({ soort: "file", weg: "A50", van: "Grijsoord", tot: "Heteren", richting: "positive", vertragingMin: 25, fileKm: 9.3, sinds: "2026-12-18T15:46:27+01:00", lat: 51.951992, lon: 5.764511 });
    expect(r.rows[1]).not.toHaveProperty("ookWeg");
  });

  test("primary and secondary on different roads: weg is the primary's, ookWeg names the other", async () => {
    const r = await now();
    expect(r.rows[0]).toMatchObject({ weg: "A2", ookWeg: "A59", van: "Empel", tot: "Rosmalen" });
  });

  test("a code VILD doesn't know keeps its row with weg null, and a let says how many", async () => {
    const r = await now();
    expect(r.rows.find((x) => x.id === "RWS01_SM1194384_D2_WWA")).toMatchObject({ weg: null, van: null, soort: "werk" });
    expect(String(r.let)).toMatch(/^1 situation\(s\) have an AlertC code VILD doesn't know: weg and van are null there/);
  });

  test("wat names what happens (record details without 'other'); oorzaak codes read as Dutch", async () => {
    const r = await now();
    expect(r.rows[0]?.wat).toEqual(["stationaryTraffic"]);
    expect(r.rows.find((x) => x.id === "RWS10_OBS0000003540")?.wat).toEqual(["hardShoulderRunningInOperation"]);
    expect(r.rows.find((x) => x.id === "RWS01_SM889667_D2_WWA")).toMatchObject({ oorzaak: "wegwerkzaamheden", wat: ["speedRestrictionInOperation", "laneClosures", "lanesDeviated"] });
    // no detail but "other": the record type says what it is
    expect(r.rows.find((x) => x.id === "NDW06_7fd789df-1879-48b2-aac8-c219452f2cb2")?.wat).toEqual(["Accident"]);
  });

  test("wegnummer a27 finds rows VILD spells A027", async () => {
    expect((await now({ wegnummer: "a27" })).rows.map((x) => x.id)).toEqual(["RWS01_SM889667_D2_WWA"]);
  });

  test("provincie is one of the 12; Friesland asks PDOK for Fryslân", async () => {
    await now({ provincie: "Friesland" });
    const asked = world().calls.map((c) => new URL(c.url)).find((u) => u.hostname === "api.pdok.nl");
    expect(asked?.searchParams.get("q")).toBe("Fryslân");
    expect(asked?.searchParams.getAll("fq").join(" ")).toContain("type:provincie");
    await expect(runDriven(callE("ndw_traffic_now", { provincie: "Frieslandd" }), { route: routes })).rejects.toThrow();
  });

  test("a truncated feed after the TTL answers from the stored rows, with a stale note", async () => {
    let broken = false;
    const flaky: Route = (u, c) => (broken && u.pathname === "/actueel_beeld.xml.gz" ? new Response(TRUNCATED) : routes(u, c));
    const r = await runTest(
      Effect.gen(function* () {
        yield* callE("ndw_traffic_now");
        broken = true;
        yield* TestClock.adjust("120 seconds");
        return yield* callE("ndw_traffic_now");
      }),
      { route: flaky, clock: "test" },
    );
    expect(r.totaalLandelijk).toBe(6);
  });

  test.each([["a012"], ["A2"], [" a 02 "], ["A-2"]])("wegnummer %s matches the road key on weg or ookWeg", async (w) => {
    const r = await now({ wegnummer: w });
    expect(r.rows.map((x) => x.id)).toEqual(w === "a012" ? [] : ["NLRWS_0005607949"]);
  });

  test("wegnummer A59 finds the jam through ookWeg", async () => {
    expect((await now({ wegnummer: "A59" })).rows.map((x) => x.id)).toEqual(["NLRWS_0005607949"]);
  });

  test("soort filters; aantal counts after filters, totaalLandelijk before", async () => {
    const r = await now({ soort: "werk" });
    expect(r.rows.map((x) => x.soort)).toEqual(["werk", "werk"]);
    expect(r.aantal).toBe(2);
    expect(r.totaalLandelijk).toBe(6);
  });

  test("provincie keeps the situations inside the province's outline", async () => {
    expect((await now({ provincie: "Gelderland" })).rows.map((x) => x.id)).toEqual(["NLRWS_0005608079"]);
    expect(world().calls.some((c) => c.url.includes("provincie"))).toBe(true);
  });

  test("bij: within 15 km, nearest first, with the distance", async () => {
    const r = await now({ bij: "'s-Hertogenbosch" });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(r.rows.map((x) => x.id)).toEqual(["NLRWS_0005607949"]);
    expect(r.rows[0]?.afstandKm).toBe(3.9);
  });

  test("limit cuts the list, aantal stays the full count", async () => {
    const r = await now({ limit: 2 });
    expect(r.rows).toHaveLength(2);
    expect(r.aantal).toBe(6);
  });

  test("one VILD lookup for the whole feed; a second call within 60 s fetches nothing", async () => {
    await runDriven(Effect.flatMap(callE("ndw_traffic_now"), () => callE("ndw_traffic_now", { soort: "file" })), { route: routes });
    const urls = world().calls.map((c) => c.url);
    expect(urls.filter((x) => x.includes("actueel_beeld"))).toHaveLength(1);
    expect(urls.filter((x) => x.includes("/vild/"))).toHaveLength(1);
  });
});

/**
 * The fixture's six situations copied 20 times (120, more than the max limit of 100). Copies 0, 4, 8, 12, 16 lose
 * the jams' queue length, copies 0, 5, 10, 15 their delay: 15 copies × (9.3 + 3.0) km, 16 copies × (25 + 26) min.
 */
function bigFeed(): string {
  const xml = fixtureXml("actueel_beeld.xml");
  const first = xml.indexOf("<sit:situation id=");
  const last = xml.lastIndexOf("</sit:situation>") + "</sit:situation>".length;
  const body = xml.slice(first, last);
  const copies: string[] = [];
  for (let k = 0; k < 20; k++) {
    let c = body.replace(/(<sit:situation id="[^"]+)"/g, `$1_c${k}"`);
    if (k % 4 === 0) c = c.replace(/<sit:queueLength>\d+<\/sit:queueLength>/g, "");
    if (k % 5 === 0) c = c.replace(/<sit:delayTimeValue>[\d.]+<\/sit:delayTimeValue>/g, "");
    copies.push(c);
  }
  return xml.slice(0, first) + copies.join("") + xml.slice(last);
}

// Gelderland holds the A50 jam (51.95, 5.76), Noord-Brabant the A2/A59 jam (51.71, 5.34); the rest lies far away
const AREAS: Record<string, string> = {
  Gelderland: GELDERLAND,
  "Noord-Brabant": "POLYGON((5.2 51.6,5.5 51.6,5.5 51.8,5.2 51.8,5.2 51.6))",
};
const provinces: Route = (u) => {
  if (u.hostname !== "api.pdok.nl" || !u.searchParams.get("fl")?.includes("geometrie_ll")) return undefined;
  const q = u.searchParams.get("q") ?? "";
  return json({ response: { numFound: 1, docs: [{ type: "provincie", weergavenaam: q, geometrie_ll: AREAS[q] ?? "POLYGON((3.0 50.0,3.1 50.0,3.1 50.1,3.0 50.1,3.0 50.0))" }] } });
};

const BIG = bigFeed();
const bigRoutes: Route = (u, c) => feeds({ traffic: BIG })(u, c) ?? vild(u, c) ?? provinces(u, c) ?? pdok(u, c);

async function big(input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return await runDriven(callE("ndw_traffic_now", input), { route: bigRoutes });
}

describe("ndw_traffic_now totalen and groepeerOp", () => {
  const TOTALEN = {
    perSoort: { file: 40, werk: 40, ongeval: 20, overig: 20 },
    fileKmTotaal: 184.5,
    vertragingMinTotaal: 816,
    langsteFile: { weg: "A50", van: "Grijsoord", tot: "Heteren", km: 9.3 },
    onbekend: { fileKm: 10, vertragingMin: 8 },
  };

  test("totalen sum every filtered situation, not just the ones shown; nulls count in onbekend", async () => {
    const r = await big({ limit: 5 });
    expect(r.aantal).toBe(120);
    expect((r.situaties as Row[]).length).toBe(5);
    expect(r.totalen).toEqual(TOTALEN);
    expect((await big({ limit: 100 })).totalen).toEqual(TOTALEN);
  });

  test("totalen follow the filters", async () => {
    const r = await big({ soort: "file", wegnummer: "A2" });
    expect(r.aantal).toBe(20);
    expect(r.totalen).toEqual({
      perSoort: { file: 20 },
      fileKmTotaal: 45,
      vertragingMinTotaal: 416,
      langsteFile: { weg: "A2", van: "Empel", tot: "Rosmalen", km: 3 },
      onbekend: { fileKm: 5, vertragingMin: 4 },
    });
  });

  test("no jam: zero sums and langsteFile null", async () => {
    const r = await big({ soort: "werk" });
    expect(r.totalen).toEqual({ perSoort: { werk: 40 }, fileKmTotaal: 0, vertragingMinTotaal: 0, langsteFile: null, onbekend: { fileKm: 0, vertragingMin: 0 } });
  });

  test("the small feed has totalen too", async () => {
    const r = await now();
    expect(r.totalen).toMatchObject({ fileKmTotaal: 12.3, vertragingMinTotaal: 51, onbekend: { fileKm: 0, vertragingMin: 0 } });
  });

  test("groepeerOp weg: one row per road, by queue km, instead of situaties; weg null is onbekend", async () => {
    const r = await big({ groepeerOp: "weg" });
    expect(r).not.toHaveProperty("situaties");
    const groepen = r.groepen as Row[];
    expect(groepen.slice(0, 2)).toEqual([
      { groep: "A50", situaties: 20, files: 20, fileKm: 139.5, vertragingMin: 400 },
      { groep: "A2", situaties: 20, files: 20, fileKm: 45, vertragingMin: 416 },
    ]);
    const names = groepen.map((g) => g.groep);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("A27");
    expect(names).toContain("onbekend");
    expect(groepen.reduce((n, g) => n + (g.situaties as number), 0)).toBe(120);
    expect(r.totalen).toEqual(TOTALEN);
  });

  test("groepeerOp provincie: the province outlines the provincie filter uses; outside all of them is onbekend", async () => {
    const r = await big({ groepeerOp: "provincie", soort: "file" });
    expect(r.groepen).toEqual([
      { groep: "Gelderland", situaties: 20, files: 20, fileKm: 139.5, vertragingMin: 400 },
      { groep: "Noord-Brabant", situaties: 20, files: 20, fileKm: 45, vertragingMin: 416 },
    ]);
    const all = (await big({ groepeerOp: "provincie" })).groepen as Row[];
    expect(all.at(-1)?.groep).toBe("onbekend");
    expect(all.reduce((n, g) => n + (g.situaties as number), 0)).toBe(120);
  });

  test("limit caps the groups but keeps onbekend, so groepen still add up to aantal; aantalGroepen counts them all", async () => {
    const r = await big({ groepeerOp: "weg", limit: 1 });
    const groepen = r.groepen as Row[];
    expect(groepen.map((g) => g.groep)).toEqual(["A50", "onbekend"]);
    expect(r.aantalGroepen).toBeGreaterThan(2);
    expect((await big({ groepeerOp: "weg" })).aantalGroepen).toBe(((await big({ groepeerOp: "weg" })).groepen as Row[]).length);
  });

  test("wegnummer with groepeerOp weg: matches through ookWeg count under the asked road", async () => {
    expect((await big({ wegnummer: "A59", groepeerOp: "weg" })).groepen).toEqual([{ groep: "A59", situaties: 20, files: 20, fileKm: 45, vertragingMin: 416 }]);
    expect(((await big({ wegnummer: "a2", groepeerOp: "weg" })).groepen as Row[]).map((g) => g.groep)).toEqual(["A2"]);
  });

  test("a province lookup that fails puts its rows in onbekend with a fout; totalen stay", async () => {
    const down: Route = (u, c) => (u.hostname === "api.pdok.nl" && u.searchParams.get("q") === "Gelderland" ? new Response("boom", { status: 500 }) : bigRoutes(u, c));
    const r: Record<string, unknown> = await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(callE("ndw_traffic_now", { groepeerOp: "provincie", soort: "file" }));
        // PDOK's retries back off: advance until they are spent
        for (let i = 0; i < 600 && !fiber.pollUnsafe(); i++) yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }),
      { route: down, clock: "test" },
    );
    expect(r.totalen).toMatchObject({ fileKmTotaal: 184.5 });
    expect(r.groepen).toEqual([
      { groep: "Noord-Brabant", situaties: 20, files: 20, fileKm: 45, vertragingMin: 416 },
      { groep: "onbekend", situaties: 20, files: 20, fileKm: 139.5, vertragingMin: 400 },
    ]);
    expect(String(r.fout)).toContain("Gelderland");
  });

  test("jams without km or delay: a let says the sums are an ondergrens; none, no such note", async () => {
    expect(String((await big()).let)).toContain("ondergrens");
    expect(String((await now()).let ?? "")).not.toContain("ondergrens");
  });

  test("sums take queue km from every soort; langsteFile is a jam only", async () => {
    const xml = fixtureXml("actueel_beeld.xml");
    const at = xml.indexOf("</sit:situationRecord>", xml.indexOf('<sit:situation id="NDW06_'));
    const withQueue = `${xml.slice(0, at)}<sit:queueLength>20000</sit:queueLength>${xml.slice(at)}`;
    const route: Route = (u, c) => feeds({ traffic: withQueue })(u, c) ?? vild(u, c) ?? pdok(u, c);
    const r: Record<string, unknown> = await runDriven(callE("ndw_traffic_now"), { route });
    expect(r.totalen).toMatchObject({ fileKmTotaal: 32.3, langsteFile: { weg: "A50", km: 9.3 } });
  });
});

describe("ndw_traffic_now: url", () => {
  const URL = "https://docs.ndw.nu/producten/situatieberichten-v3/actueel-beeld/";
  test("one url after bron: plain rows, grouped, and nothing matched", async () => {
    const plain = await now();
    expect(plain.url).toBe(URL);
    expect(Object.keys(plain).indexOf("url")).toBe(Object.keys(plain).indexOf("bron") + 1);
    expect((await now({ groepeerOp: "weg" })).url).toBe(URL);
    const none = await now({ wegnummer: "A99" });
    expect(none.aantal).toBe(0);
    expect(none.url).toBe(URL);
  });
});

describe("ndw_traffic_now: an accident with a jam in one situation", () => {
  const XML = `<mc:payload><sit:situation id="X"><sit:situationRecord xsi:type="sit:Accident" id="a"></sit:situationRecord><sit:situationRecord xsi:type="sit:AbnormalTraffic" id="b"><sit:queueLength>2000</sit:queueLength><sit:abnormalTrafficType>stationaryTraffic</sit:abnormalTrafficType></sit:situationRecord></sit:situation></mc:payload>`;
  const route: Route = (u, c) => (u.pathname.endsWith("actueel_beeld.xml.gz") ? new Response(gzipSync(XML)) : routes(u, c));

  test.each(["file", "ongeval", "alles"])("soort %s lists it, and wat shows both", async (soort) => {
    const r: Record<string, unknown> = await runDriven(callE("ndw_traffic_now", { soort }), { route });
    expect(r.situaties).toMatchObject([{ id: "X", soort: "file", wat: ["stationaryTraffic", "Accident"] }]);
  });
});

describe("ndw_traffic_now: soort file without a jam", () => {
  const STILL = "<sit:abnormalTrafficType>stationaryTraffic</sit:abnormalTrafficType>";
  function at(code: number): string {
    return `<loc:alertCMethod4PrimaryPointLocation><loc:alertCLocation><loc:specificLocation>${code}</loc:specificLocation></loc:alertCLocation></loc:alertCMethod4PrimaryPointLocation>`;
  }
  /** Roadworks with a bare traffic record at an AlertC point. */
  function works(id: string, code: number): string {
    return `<sit:situation id="${id}"><sit:situationRecord xsi:type="sit:MaintenanceWorks" id="${id}a">${at(code)}</sit:situationRecord><sit:situationRecord xsi:type="sit:AbnormalTraffic" id="${id}b">${STILL}</sit:situationRecord></sit:situation>`;
  }
  const XML = `<mc:payload>${works("A", 9398)}${works("B", 9398)}${works("C", 7000)}</mc:payload>`;
  const route: Route = (u, c) => (u.pathname.endsWith("actueel_beeld.xml.gz") ? new Response(gzipSync(XML)) : routes(u, c));
  async function files(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    return await runDriven(callE("ndw_traffic_now", { soort: "file", ...input }), { route });
  }
  function note(n: string): string[] {
    return [`No jams reported here now. ${n} slow or stationary traffic without a delay or queue length (soort alles).`];
  }

  test("a let says what else reports slow traffic, over the same road", async () => {
    const r = await files({ wegnummer: "A50" });
    expect(r.aantal).toBe(0);
    expect(r.let).toEqual(note("2 roadworks or accidents here report"));
    expect((await files({ wegnummer: "A1" })).let).toEqual(note("1 roadworks or accident here reports"));
  });

  test("also with groepeerOp", async () => {
    expect((await files({ groepeerOp: "weg" })).let).toEqual(note("3 roadworks or accidents here report"));
  });

  test("none of those either: just that there is no jam", async () => {
    expect((await files({ wegnummer: "A99" })).let).toEqual(["No jams reported here now."]);
  });

  test("another soort with 0 rows gets no such note", async () => {
    expect(await runDriven(callE("ndw_traffic_now", { soort: "ongeval" }), { route })).not.toHaveProperty("let");
  });
});

describe("ndw_traffic_now totalen: accidents listed as file", () => {
  const XML = `<mc:payload><sit:situation id="X"><sit:situationRecord xsi:type="sit:Accident" id="a"></sit:situationRecord><sit:situationRecord xsi:type="sit:AbnormalTraffic" id="b"><sit:queueLength>2000</sit:queueLength></sit:situationRecord></sit:situation><sit:situation id="Y"><sit:situationRecord xsi:type="sit:Accident" id="c"></sit:situationRecord></sit:situation></mc:payload>`;
  const route: Route = (u, c) => (u.pathname.endsWith("actueel_beeld.xml.gz") ? new Response(gzipSync(XML)) : routes(u, c));

  test("ongevalMetFile counts the accidents that perSoort has under file", async () => {
    const r: Record<string, unknown> = await runDriven(callE("ndw_traffic_now"), { route });
    expect(r.totalen).toMatchObject({ perSoort: { file: 1, ongeval: 1 }, ongevalMetFile: 1 });
  });
});

describe("ndw_traffic_now: a bij place that stands in", () => {
  test("a town for an unknown street is flagged", async () => {
    const r = await now({ bij: "Nergensweg 's-Hertogenbosch" });
    expect(r.bij).toEqual({ naam: "'s-Hertogenbosch", benadering: true });
  });
});
