import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { contentTypeFor, Downloads, headerText, safeFilename, wholeDocument, type Downloadable, type DownloadOffer } from "../../src/core/downloads.ts";
import { runTest } from "../support/effect.ts";

const DOC: Downloadable = {
  request: { source: "test", url: "https://example.org/doc", headers: { "x-api-key": "made-up-key" }, throttle: { key: "test", perSecond: 10 } },
  filename: "document.json",
  licence: "Bron: Voorbeeld, CC0 1.0",
};
const HINTS = { parts: "Ask for one part with deel=2.", cli: "Save it with dutch-data test get." };

describe("wholeDocument", () => {
  test.each<[DownloadOffer, Record<string, string>]>([
    [
      { _tag: "link", url: "https://mcp.example.org/download/abc", expiresAt: Date.UTC(2026, 11, 24, 12, 15), downloads: 3 },
      {
        url: "https://mcp.example.org/download/abc",
        geldigTot: "2026-12-24T12:15:00.000Z",
        licentie: "Bron: Voorbeeld, CC0 1.0",
        let_op: "Temporary link: give it to the user as it is. Anyone who has it can download the document until it expires, at most 3 times.",
      },
    ],
    [{ _tag: "off" }, { let_op: "The whole document is not available on this server (its owner has not turned on download links). Ask for one part with deel=2." }],
    [{ _tag: "local" }, { let_op: "Save it with dutch-data test get. Ask for one part with deel=2." }],
  ])("%j", (offer, expected) => {
    expect(wholeDocument(offer, DOC, HINTS)).toEqual(expected);
  });
});

describe("safeFilename", () => {
  test.each([
    ["document.json", "document.json"],
    ["../../etc/passwd", "etc-passwd"],
    ['a"b\r\nc.json', "a-b-c.json"],
    ["Gemeente Súdwest-Fryslân.json", "Gemeente-Sudwest-Fryslan.json"],
    // an empty stem gets the default, whatever the extension: a dot file is an extension without a stem
    ["..hidden.", "document.hidden"],
    [".gitignore", "document.gitignore"],
    ["漢字.json", "document.json"],
    ["???.json", "document.json"],
    [".json", "document.json"],
    ["-a-", "a"],
    ["a_b-c.1.xml", "a_b-c.1.xml"],
    ["", "document"],
    ["...", "document"],
    ["漢字", "document"],
    [`${"a".repeat(300)}.json`, `${"a".repeat(95)}.json`],
    ["b".repeat(300), "b".repeat(100)],
    [`${"a".repeat(94)}-${"b".repeat(100)}.json`, `${"a".repeat(94)}.json`],
    [`a.${"x".repeat(300)}`, `a.${"x".repeat(98)}`],
  ])("%j", (name, expected) => {
    expect(safeFilename(name)).toBe(expected);
  });
});

describe("contentTypeFor", () => {
  test.each([
    ["a.json", "application/json"],
    ["a.GeoJSON", "application/geo+json"],
    ["a.xml", "application/xml"],
    ["a.gml", "application/xml"],
    ["a.txt", "text/plain; charset=utf-8"],
    ["a.csv", "text/csv; charset=utf-8"],
    ["a.PDF", "application/pdf"],
    ["a.zip", "application/zip"],
    ["a.html", "application/octet-stream"],
    ["a.svg", "application/octet-stream"],
    ["json", "application/octet-stream"],
    ["a.constructor", "application/octet-stream"],
    ["", "application/octet-stream"],
  ])("%j", (name, expected) => {
    expect(contentTypeFor(name)).toBe(expected);
  });
});

describe("headerText", () => {
  test.each([
    ["Bron: DSO-LV, CC-BY 4.0", "Bron: DSO-LV, CC-BY 4.0"],
    ["Fryslân", "Fryslan"],
    ["a\r\nSet-Cookie: x", "a Set-Cookie: x"],
    ["© Kadaster ", "Kadaster"],
  ])("%j", (s, expected) => {
    expect(headerText(s)).toBe(expected);
  });
});

describe("downloadsLayer", () => {
  test.each(["cli", "server"] as const)("offers local in %s mode, also with PUBLIC_URL set", async (processMode) => {
    const offer = await runTest(
      Downloads.use((d) => d.offer(DOC)),
      { processMode, env: { PUBLIC_URL: "https://mcp.example.org" } },
    );
    expect(offer).toEqual({ _tag: "local" });
  });
});
