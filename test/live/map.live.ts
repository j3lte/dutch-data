/**
 * Live smoke test against cartomap.github.io (the files dutch_data_map links to): the index, one HEAD, and one GET of
 * the newest gemeente file (~170 KB). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live map`.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

export const cases: LiveCase[] = [
  {
    name: "gemeente: url and size from the live index and one HEAD, and the file parses",
    async run() {
      const r = (await callTool("dutch_data_map", { regio: "gemeente" })) as Row;
      const url = String(r["url"]);
      assert(/^https:\/\/cartomap\.github\.io\/nl\/wgs84\/gemeente_\d{4}\.geojson$/.test(url), `url: ${url}`);
      assert(typeof r["grootte_kb"] === "number" && r["grootte_kb"] > 50, `grootte_kb: ${String(r["grootte_kb"])}`);
      // the tool never fetches the file: one GET here proves the linked URL serves what the tool says
      const res = await fetch(url);
      assert(res.ok, `GET ${url}: ${res.status}`);
      const body = (await res.json()) as { features?: { properties?: Row }[] };
      const count = body.features?.length ?? 0;
      assert(count > 300, `features in the file: ${count}`);
      // recorded for the newest map only, which late in the year is next year's: absent, or the file's own number
      assert(r["features"] === undefined || r["features"] === count, `features: ${String(r["features"])}, the file has ${count}`);
      const first = body.features?.[0]?.properties?.["statcode"];
      assert(typeof first === "string" && first.startsWith("GM"), `first statcode: ${String(first)}`);
    },
  },
];
