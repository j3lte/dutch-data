/** ndw_raw: the first situations of a feed as DATEX II XML, for fields the tools don't read. */
import { Effect } from "effect";
import { elements } from "../../lib/xml-scan.ts";
import { type FEEDS, feedXml } from "./feed.ts";

const MAX_CHARS = 200_000;

export const rawFeed = Effect.fn("ndw.rawFeed")(function* (i: { feed: (typeof FEEDS)[number]; limit: number }) {
  const xml = yield* feedXml(i.feed);
  const all = elements(xml, "sit:situation");
  const parts: string[] = [];
  let size = 0;
  for (const s of all.slice(0, i.limit)) {
    const part = `<sit:situation ${s.open}>${s.inner}</sit:situation>`;
    if (size + part.length > MAX_CHARS) break;
    parts.push(part);
    size += part.length;
  }
  return { feed: i.feed, situaties: all.length, getoond: parts.length, xml: parts.join("\n") };
});
