import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Schema } from "effect";
import type { AppConfig } from "../../src/core/config.ts";
import { contentTypeFor, copyRequest, Downloads, ExportsTable, headerText, noLinks, safeFilename, wholeDocument, type Downloadable, type DownloadOffer, type DownloadRequest } from "../../src/core/downloads.ts";
import type { ToolInputError } from "../../src/core/errors.ts";
import { runTool } from "../../src/core/runner.ts";
import { defineTool } from "../../src/core/tool.ts";
import { withKey, withOptionalKey, type KeyInfo } from "../../src/core/keys.ts";
import { runTest, runTestExit } from "../support/effect.ts";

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

/** `DOC` with what a source that passes on a whole RequestSpec would leave on its request. */
const carrying = (extra: Record<string, unknown>): Downloadable => ({ ...DOC, request: { ...DOC.request, ...extra } });

describe("a field a link cannot keep", () => {
  test.each<[string, unknown]>([
    ["method", "POST"],
    ["body", "made-up-body"],
    ["cache", { key: "made-up-body" }],
    ["allowStatus", [404]],
  ])("%s is a bug that is not dropped in silence, also without links", async (field, value) => {
    for (const offer of [Downloads.use((d) => d.offer(carrying({ [field]: value }))), noLinks.offer(carrying({ [field]: value }))]) {
      const exit = await runTestExit(offer);
      if (!Exit.isFailure(exit)) throw new Error("expected a defect");
      const reason = exit.cause.reasons[0];
      if (reason?._tag !== "Die") throw new Error(Cause.pretty(exit.cause));
      expect((reason.defect as Error).message).toBe(`DownloadRequest has no field "${field}": a link cannot keep it (a bug in the source)`);
    }
  });

  test("an undefined one is fine", async () => {
    expect(await runTest(noLinks.offer(carrying({ method: undefined, body: undefined })))).toEqual({ _tag: "off" });
  });

  test("publicOnly is one it keeps", async () => {
    expect(copyRequest({ ...DOC.request, publicOnly: true }).publicOnly).toBe(true);
    expect(await runTest(noLinks.offer(carrying({ publicOnly: true })))).toEqual({ _tag: "off" });
  });
});

describe("a key on a DownloadRequest", () => {
  const info: KeyInfo = { name: "RDW_APP_TOKEN", header: "x-api-key", hosts: ["example.org"], unlocks: "nothing", request: "https://example.org/key" };
  const key = "made-up-key-0123456789";

  test("withKey and withOptionalKey take one and give one back, with the header and the secret", async () => {
    // the annotations are the compile-time check: what comes back can be offered as it is
    const required: Effect.Effect<DownloadRequest, ToolInputError, AppConfig> = withKey(DOC.request, info);
    const optional: Effect.Effect<DownloadRequest, never, AppConfig> = withOptionalKey(DOC.request, info);
    const got = await runTest(Effect.all([required, optional]), { env: { RDW_APP_TOKEN: key } });
    for (const request of got) expect(request).toEqual({ ...DOC.request, headers: { "x-api-key": key }, secret: key });
  });
});

const FILE = { source: "test", filename: "table.csv", licence: "Bron: Voorbeeld, CC BY 4.0" };

function defectText(exit: Exit.Exit<unknown, unknown>): string {
  if (!Exit.isFailure(exit)) throw new Error("expected a defect");
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Die") throw new Error(Cause.pretty(exit.cause));
  return (reason.defect as Error).message;
}

describe("a file without links", () => {
  test.each([
    ["local", Downloads.use((d) => Effect.succeed(d))],
    ["off", Effect.succeed(noLinks)],
  ] as const)("%s: the mode says so, offerFile dies and writes nothing", async (mode, service) => {
    let written = false;
    const write = () => Effect.sync(() => void (written = true));
    for (const exports of [true, false]) {
      const exit = await runTestExit(
        Effect.flatMap(service, (d) => {
          expect(d.mode).toBe(mode);
          return Effect.provideService(d.offerFile(FILE, write), ExportsTable, exports);
        }),
      );
      expect(defectText(exit)).toContain("offerFile");
    }
    expect(written).toBe(false);
  });
});

describe("ExportsTable", () => {
  const seen = (exportsTable: boolean) =>
    defineTool({
      name: "fake_table",
      description: "Fake.",
      parameters: Schema.Struct({}),
      readOnly: true,
      ...(exportsTable ? { exportsTable: true as const } : {}),
      handler: () => Effect.map(ExportsTable, (exports) => ({ exports })),
    });

  test("is false without a tool call", async () => {
    expect(await runTest(Effect.map(ExportsTable, (v) => v))).toBe(false);
  });

  test.each([true, false])("the runner sets it from the tool: %p, with and without a deadline", async (exportsTable) => {
    for (const deadline of [true, false]) {
      const outcome = await runTest(runTool(seen(exportsTable), {}, { decode: true, deadline, format: "json" }));
      expect(JSON.parse(outcome.text)).toEqual({ exports: exportsTable });
    }
  });
});

describe("wholeDocument of a file", () => {
  test("says how large it is", () => {
    const offer = { _tag: "link", url: "https://mcp.example.org/download/abc", expiresAt: 0, downloads: 5, bytes: 1234 } as const;
    expect(wholeDocument(offer, FILE, HINTS)).toMatchObject({ url: offer.url, bytes: 1234, licentie: FILE.licence });
  });
});
