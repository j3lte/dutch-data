/** Debat Direct client (src/sources/tk/debatdirect.ts): URL builders, timestamps, cached GETs, errors. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Breaker } from "../../../src/core/breaker.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { today } from "../../../src/lib/dates.ts";
import {
  clipUrl,
  ddAgenda,
  ddDebate,
  ddMs,
  ddPeople,
  ddTtl,
  type DdDebate,
  DD_BREAKER,
  DD_LIVE_STALE_S,
  pageUrl,
} from "../../../src/sources/tk/debatdirect.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { count } from "../../../src/sources/tk/odata.ts";
import { json } from "../../support/effect.ts";
import { h, mock, run, useSession } from "./harness.ts";

useSession();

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
    expect(pageUrl({ ...DEBATE, categoryIds: [] })).toBe(
      "https://debatdirect.tweedekamer.nl/2026-12-16/overig/troelstrazaal/sociale-media-en-kinderrechten-10-00",
    );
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
    const calls = mock((url) => (url.pathname === "/api/agenda/2026-12-16" ? json({ date: "2026-12-16", debates: [DEBATE] }) : undefined));
    expect((await run(ddAgenda("2026-12-16"))).map((d) => d.id)).toEqual([DEBATE.id]);
    await run(ddAgenda("2026-12-16"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toStartWith("https://cdn.debatdirect.tweedekamer.nl/api/");
  });
  test("ddDebate: 404 is bad input, 500 an upstream error", async () => {
    mock((url) => (url.pathname.endsWith("/missing") ? json({ statusCode: 404 }, 404) : json({ message: "boom" }, 500)));
    await expect(run(ddDebate("missing"))).rejects.toBeInstanceOf(ToolInputError);
    const err = await run(ddDebate("broken")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).message).toStartWith("Debat Direct (experimental API): ");
  });
  test("ddPeople: politicians with their fractie", async () => {
    mock(() =>
      json({
        politicians: [
          { id: "p1", name: "Mona Keijzer", partyId: "x", title: "Tweede Kamerlid" },
          { id: "p2", name: "Thierry Aartsen", title: "Minister van Werk en Participatie" },
        ],
        parties: [{ id: "x", shorthand: "BBB", name: "BoerBurgerBeweging" }],
      }),
    );
    const people = await run(ddPeople("2026-12-16"));
    expect(people.get("p1")).toEqual({ naam: "Mona Keijzer", fractie: "BBB", functie: null });
    expect(people.get("p2")).toEqual({ naam: "Thierry Aartsen", fractie: null, functie: "Minister van Werk en Participatie" });
  });
});

describe("its own breaker and staleness", () => {
  test("Debat Direct failing opens only tk-debatdirect: the gegevensmagazijn still answers", async () => {
    mock((url) => (url.host === "cdn.debatdirect.tweedekamer.nl" ? json({ message: "down" }, 503) : json({ "@odata.count": 3, value: [] })));
    // no retries: five counted failures without waiting for backoff and throttle slots
    const once = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    for (let i = 0; i < 5; i++) await run(ddDebate(`d${i}`).pipe(once)).catch(() => undefined);
    const state = await run(
      Effect.gen(function* () {
        const b = yield* Breaker;
        return [yield* b.state(DD_BREAKER), yield* b.state("tk")];
      }),
    );
    expect(state[0]?._tag).toBe("open");
    expect(state[1]?._tag).toBe("closed");
    expect(await run(count("Zaak"))).toBe(3);
  });
  test("a running day's routes stand in for an hour at most, settled days keep the default", async () => {
    expect(DD_LIVE_STALE_S).toBe(3600);
    mock(() => json({ debates: [] }));
    await run(ddAgenda(today()));
    await run(ddAgenda("2012-03-07"));
    const rows = await run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        return [yield* store.get("tk", `dd:/agenda/${today()}`), yield* store.get("tk", "dd:/agenda/2012-03-07")];
      }),
    );
    expect(rows.map((r) => (r ? (r.staleUntil - r.fetchedAt) / 1000 : null))).toEqual([3600, 30 * 86_400]);
    expect(h.calls).toHaveLength(2);
  });
});
