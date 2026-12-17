// Offline: output shape and upstream-error handling of the old-style tk tools not covered in tools.test.ts (the Effect
// tools: effect-handlers.test.ts).
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runTool } from "../../../src/mcp/tools.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, useTempConfig } from "../../helpers.ts";
import { call, entity, param, tool } from "./tk-helpers.ts";

beforeEach(() => useTempConfig());
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

/** Every tool below turns an upstream 500 into an isError result with the source's message, never a stack. */
const ERROR_CASES: [string, Record<string, unknown>][] = [
  ["tk_search", { query: "stikstof" }],
  ["tk_case", { zaak: "2026Z26558" }],
  ["tk_document", { document: "2026D61434" }],
];

describe("upstream error → isError", () => {
  test.each(ERROR_CASES)("%s", async (name, input) => {
    mockFetch(() => new Response("boom", { status: 503 }));
    const t = tool(name);
    const res = await runTool(t, t.inputSchema.parse(input));
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("tk upstream error (HTTP 503)");
  });
});

describe("output shapes", () => {
  test("tk_search: zaken and documents with totaal/getoond", async () => {
    const calls = mockFetch((url) =>
      entity(url) === "Document"
        ? json({ "@odata.count": 9, value: [{ DocumentNummer: "2026D1", Soort: "Motie", Onderwerp: "Stikstof", Datum: "2026-12-01T00:00:00+01:00", Volgnummer: 5, Kamerstukdossier: [{ Nummer: 35334, Toevoeging: null }] }] })
        : json({ "@odata.count": 4, value: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "Stikstof", GestartOp: "2026-12-01T00:00:00+01:00", Afgedaan: false }] }),
    );
    expect(await call("tk_search", { query: "Stikstof", top: 1 })).toEqual({
      totaal: 4,
      getoond: 1,
      items: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "Stikstof", Afgedaan: false, datum: "2026-12-01" }],
    });
    expect(await call("tk_search", { query: "stikstof", target: "document", top: 1 })).toEqual({
      totaal: 9,
      getoond: 1,
      items: [{ DocumentNummer: "2026D1", Soort: "Motie", Onderwerp: "Stikstof", datum: "2026-12-01", kamerstuk: "35334 nr. 5" }],
    });
    expect(param(new URL(calls[0]?.url ?? ""), "$filter")).toContain("contains(tolower(Onderwerp),'stikstof')");
  });

  test("tk_case: the zaak without annotations; bad number and not found → ToolInputError", async () => {
    mockFetch((url) =>
      param(url, "$filter").includes("2026Z26558") ? json({ value: [{ Id: "z1", Nummer: "2026Z26558", Soort: "Motie", "@odata.etag": "x", Besluit: [] }] }) : json({ value: [] }),
    );
    expect(await call("tk_case", { zaak: "2026Z26558" })).toEqual({ Id: "z1", Nummer: "2026Z26558", Soort: "Motie", Besluit: [] });
    await expect(call("tk_case", { zaak: "2026D1" })).rejects.toThrow(/not a zaak number/);
    await expect(call("tk_case", { zaak: "2026Z99999" })).rejects.toThrow(/not found/);
  });

  test("tk_document: metadata plus resource URL; bad number → ToolInputError", async () => {
    mockFetch(() => json({ value: [{ Id: "d1", DocumentNummer: "2026D61434", Soort: "Motie", ContentType: "application/pdf", Zaak: [] }] }));
    expect(await call("tk_document", { document: "2026D61434" })).toEqual({
      Id: "d1",
      DocumentNummer: "2026D61434",
      Soort: "Motie",
      ContentType: "application/pdf",
      Zaak: [],
      resource: "https://gegevensmagazijn.tweedekamer.nl/OData/v4/2.0/Document/d1/resource",
    });
    await expect(call("tk_document", { document: "37020-XIV nr 87" })).rejects.toThrow(/not a document number/);
  });

});
