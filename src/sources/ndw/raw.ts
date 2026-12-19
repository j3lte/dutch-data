/** ndw_raw: the first situations of a feed as DATEX II XML, for fields the tools don't read. */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { elements } from "../../lib/xml-scan.ts";
import { type FEEDS, feedXml, SOURCE } from "./feed.ts";

const MAX_CHARS = 200_000;
/** The tool's `limit` maximum: the most situations any call shows, so the cache keeps that many. */
export const RAW_MAX = 20;

interface Head {
  total: number;
  parts: string[];
}

const load = Effect.fn("ndw.rawHead")(function* (feed: (typeof FEEDS)[number]) {
  const all = elements(yield* feedXml(feed), "sit:situation");
  return { total: all.length, parts: all.slice(0, RAW_MAX).map((s) => `<sit:situation ${s.open}>${s.inner}</sit:situation>`) } satisfies Head;
});

export const rawFeed = Effect.fn("ndw.rawFeed")(function* (i: { feed: (typeof FEEDS)[number]; limit: number }) {
  // the same 60 s as the traffic snapshot: a repeated call reads the stored head, not the feed
  const head = yield* (yield* Cache).cached({ source: SOURCE, key: `raw:v1:${i.feed}`, ttlSeconds: 60, staleSeconds: 600 }, load(i.feed));
  const parts: string[] = [];
  let size = 0;
  for (const part of head.parts.slice(0, i.limit)) {
    if (size + part.length > MAX_CHARS) break;
    parts.push(part);
    size += part.length;
  }
  return { feed: i.feed, situaties: head.total, getoond: parts.length, xml: parts.join("\n") };
});
