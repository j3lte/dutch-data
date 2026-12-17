// Offline: the Effect SRU client (sru.ts) and document lookups (documents.ts) that the old-style tools reach through
// legacy/ until Task 23 ports them.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Breaker } from "../../../src/core/breaker.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { fetchXmlText, resolveDocument } from "../../../src/sources/tk/documents.ts";
import { count } from "../../../src/sources/tk/odata.ts";
import { publicationUrl, SRU_BREAKER, sruSearch } from "../../../src/sources/tk/sru.ts";
import { json, text } from "../../support/effect.ts";
import { h, mock, run, useSession } from "./harness.ts";
import { entity, fixture, param } from "./tk-helpers.ts";

useSession();

describe("sruSearch", () => {
  test("parsed items, cached per URL", async () => {
    const calls = mock((url) => (url.hostname === "repository.overheid.nl" ? text(fixture("sru-sample.xml"), 200, "application/xml") : undefined));
    const r = await run(sruSearch({ term: "mantelzorg", top: 5 }));
    expect(r.totaal).toBeGreaterThan(0);
    expect(r.items.length).toBeGreaterThan(0);
    await run(sruSearch({ term: "mantelzorg", top: 5 }));
    expect(calls).toHaveLength(1);
    expect(param(new URL(calls[0]?.url ?? ""), "query")).toContain('cql.textAndIndexes="mantelzorg"');
  });
  test("an SRU diagnostic is a ToolInputError", async () => {
    mock(() => text(fixture("sru-diagnostic.xml"), 200, "application/xml"));
    const err = await run(sruSearch({ term: "x(" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toStartWith("full-text search rejected the query: ");
  });
  test("start past the first 10 000 hits is refused without a request", async () => {
    const calls = mock(() => undefined);
    await expect(run(sruSearch({ term: "x", start: 10_000 }))).rejects.toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
  });
  test("publicationUrl: only known publication hosts", async () => {
    const evil = fixture("sru-sample.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, "<gzd:url>http://169.254.169.254/latest/meta-data</gzd:url>");
    mock(() => text(evil, 200, "application/xml"));
    await expect(run(publicationUrl("kst-36713-8"))).rejects.toBeInstanceOf(ToolInputError);
    mock(() => text(fixture("sru-sample.xml"), 200, "application/xml"));
    const ok = await run(publicationUrl("kst-36713-9"));
    expect(new URL(ok?.url ?? "").hostname).toBe("repository.overheid.nl");
  });
  test("SRU failing opens only tk-sru: the gegevensmagazijn still answers", async () => {
    mock((url) => (url.hostname === "repository.overheid.nl" ? new Response("down", { status: 504 }) : json({ "@odata.count": 2, value: [] })));
    const once = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    for (let i = 0; i < 5; i++) await run(sruSearch({ term: `t${i}` }).pipe(once)).catch(() => undefined);
    const [sru, tk] = await run(
      Effect.gen(function* () {
        const b = yield* Breaker;
        return [yield* b.state(SRU_BREAKER), yield* b.state("tk")];
      }),
    );
    expect(sru?._tag).toBe("open");
    expect(tk?._tag).toBe("closed");
    expect(await run(count("Zaak"))).toBe(2);
  });
});

describe("documents", () => {
  test("resolveDocument: a zaak's main document, not a bijlage; none → ToolInputError", async () => {
    const calls = mock((url) =>
      entity(url) === "Document" && param(url, "$filter").includes("2026Z1")
        ? json({
            value: [
              { Id: "b", Soort: "Bijlage" },
              { Id: "m", Soort: "Motie" },
            ],
          })
        : json({ value: [] }),
    );
    expect((await run(resolveDocument("2026Z1"))).Id).toBe("m");
    expect(param(new URL(calls[0]?.url ?? ""), "$filter")).toStartWith("Verwijderd eq false and Zaak/any(z: z/Nummer eq '2026Z1')");
    await expect(run(resolveDocument("2026Z2"))).rejects.toBeInstanceOf(ToolInputError);
    await expect(run(resolveDocument("motie over stikstof"))).rejects.toBeInstanceOf(ToolInputError);
  });
  test("fetchXmlText strips the BOM", async () => {
    mock(() => text("\uFEFF<x/>", 200, "application/xml"));
    expect(await run(fetchXmlText("https://gegevensmagazijn.tweedekamer.nl/OData/v4/2.0/Verslag/v/resource"))).toBe("<x/>");
    expect(h.calls).toHaveLength(1);
  });
});
