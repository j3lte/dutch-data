/** Debat Direct client (src/sources/tk/debatdirect.ts): URL builders, timestamps, cached GETs, errors. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ToolInputError, UpstreamError } from "../../../src/errors.ts";
import { today } from "../../../src/lib/dates.ts";
import { clipUrl, ddAgenda, ddDebate, ddMs, ddPeople, ddTtl, type DdDebate, pageUrl } from "../../../src/sources/tk/debatdirect.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, useTempConfig } from "../../helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

const DEBATE: DdDebate = {
  id: "e396e9d2-36f5-40c6-9a6c-0ca3fda43743",
  name: "Sociale media en kinderrechten",
  slug: "sociale-media-en-kinderrechten-10-00",
  debateDate: "2026-12-16",
  startedAt: "2026-12-16T10:02:08+0100",
  endedAt: "2026-12-16T14:21:48+0100",
  locationId: "troelstrazaal",
  locationName: "Troelstrazaal",
  categoryIds: ["digitale-zaken"],
  video: { catchup: { url: "https://x/live.m3u8", vodUrl: "https://x/index.m3u8?hd=1" } },
};

describe("pageUrl", () => {
  test("date/category/location/slug", () => {
    expect(pageUrl(DEBATE)).toBe("https://debatdirect.tweedekamer.nl/2026-12-16/digitale-zaken/troelstrazaal/sociale-media-en-kinderrechten-10-00");
  });
  test("seek to a moment with pdt", () => {
    expect(pageUrl(DEBATE, "2026-12-16T10:30:00+0100")).toEndWith("?pdt=2026-12-16T10%3A30%3A00%2B0100&auto=1");
  });
  test("no category → overig", () => {
    expect(pageUrl({ ...DEBATE, categoryIds: [] })).toBe("https://debatdirect.tweedekamer.nl/2026-12-16/overig/troelstrazaal/sociale-media-en-kinderrechten-10-00");
  });
});

describe("clipUrl", () => {
  test("ended debate: VOD playlist cut to start/end", () => {
    expect(clipUrl(DEBATE, "2026-12-16T10:02:08+0100", "2026-12-16T14:21:48+0100")).toBe(
      "https://x/index.m3u8?hd=1&start=2026-12-16T10%3A02%3A08%2B0100&end=2026-12-16T14%3A21%3A48%2B0100",
    );
  });
  test("running debate: live catchup playlist from start, no end", () => {
    expect(clipUrl({ ...DEBATE, endedAt: null }, "2026-12-16T10:02:08+0100")).toBe("https://x/live.m3u8?start=2026-12-16T10%3A02%3A08%2B0100");
  });
  test("no video → null", () => {
    const { video: _video, ...bare } = DEBATE;
    expect(clipUrl(bare, "2026-12-16T10:02:08+0100")).toBeNull();
  });
});

describe("ddMs and ddTtl", () => {
  test("Debat Direct's +0100 offset parses", () => {
    expect(ddMs("2026-12-16T10:02:08+0100")).toBe(Date.parse("2026-12-16T09:02:08Z"));
    expect(ddMs("2026-12-16T10:00:00+01:00")).toBe(Date.parse("2026-12-16T09:00:00Z"));
    expect(ddMs("nonsense")).toBeNaN();
  });
  test("settled days keep a week, recent ones 15 minutes", () => {
    expect(ddTtl("2012-03-07")).toBe(604_800);
    expect(ddTtl(today())).toBe(900);
  });
});

describe("requests", () => {
  test("ddAgenda: the day's debates, cached", async () => {
    const calls = mockFetch((url) => (url.pathname === "/api/agenda/2026-12-16" ? json({ date: "2026-12-16", debates: [DEBATE] }) : undefined));
    expect((await ddAgenda("2026-12-16")).map((d) => d.id)).toEqual([DEBATE.id]);
    await ddAgenda("2026-12-16");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toStartWith("https://cdn.debatdirect.tweedekamer.nl/api/");
  });
  test("ddDebate: 404 is bad input, 500 an upstream error", async () => {
    mockFetch((url) => (url.pathname.endsWith("/missing") ? json({ statusCode: 404 }, 404) : json({ message: "boom" }, 500)));
    await expect(ddDebate("missing")).rejects.toBeInstanceOf(ToolInputError);
    await expect(ddDebate("broken")).rejects.toBeInstanceOf(UpstreamError);
  });
  test("ddPeople: politicians with their fractie", async () => {
    mockFetch(() =>
      json({
        politicians: [
          { id: "p1", name: "Mona Keijzer", partyId: "x", title: "Tweede Kamerlid" },
          { id: "p2", name: "Thierry Aartsen", title: "Minister van Werk en Participatie" },
        ],
        parties: [{ id: "x", shorthand: "BBB", name: "BoerBurgerBeweging" }],
      }),
    );
    const people = await ddPeople("2026-12-16");
    expect(people.get("p1")).toEqual({ naam: "Mona Keijzer", fractie: "BBB", functie: null });
    expect(people.get("p2")).toEqual({ naam: "Thierry Aartsen", fractie: null, functie: "Minister van Werk en Participatie" });
  });
});
