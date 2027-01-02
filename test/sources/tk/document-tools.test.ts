// Offline: the tk document and video tools (tk_case, tk_search, tk_document, tk_dossier, tk_questions,
// tk_fulltext_search, tk_text, tk_attachments, tk_video) against a mocked gegevensmagazijn / SRU / Debat Direct, one
// test session per test. PDF readers: a PdfText layer per call (`pdf` option), never module state.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ToolInputError } from "../../../src/core/errors.ts";
import { LICENTIE } from "../../../src/sources/tk/debatdirect.ts";
import { Effect } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { json, text } from "../../support/effect.ts";
import { call, decodes, h, mock, outcome, useSession } from "./harness.ts";
import { DOCUMENT_XML, entity, fixture, makeZip, param } from "./tk-helpers.ts";

useSession();

/** The Zaak rows a tk_dossier request asks for: the $filter lists the Soorten (`Soort eq 'Motie'`). */
function zakenFor(url: URL, rows: readonly object[]): Response {
  const asked = [...param(url, "$filter").matchAll(/Soort eq '([^']+)'/g)].map((m) => m[1]);
  return json({ value: rows.filter((r) => asked.includes((r as { Soort?: string }).Soort ?? "")) });
}

/** fresh and fallback seconds of every stored tk row whose key starts with `prefix`. */
async function lifetimes(prefix: string): Promise<Array<{ fresh: number; stale: number }>> {
  return (await h.session.run(
    Effect.flatMap(CacheStore, (st) => st.query("tk", `SELECT (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key LIKE '${prefix}%'`)),
  )) as Array<{ fresh: number; stale: number }>;
}

describe("publication lifetimes", () => {
  const PUBLICATION = { fresh: 30 * 86_400, stale: 60 * 86_400 };
  const doc = {
    Id: "d1",
    Nummer: "2026D61434",
    Soort: "Motie",
    Onderwerp: "Motie",
    Datum: "2026-11-26T00:00:00+01:00",
    Ondernummer: 87,
    ContentType: "application/pdf",
    Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
    HuidigeDocumentVersie: { Id: "v1", DocumentPublicatie: [{ Id: "pub1", DocumentType: "Xml", Identifier: "kst-37020-XIV-87" }] },
    BijlageDocument: [],
  };

  test("pubxml: 30 days fresh, 30 days more as fallback", async () => {
    mock((url) => {
      if (entity(url) === "Document") return json({ value: [doc] });
      if (entity(url) === "DocumentPublicatie/pub1/resource") return text(fixture("motie-kst-37020-XIV-87.xml"), 200, "application/xml");
      return undefined;
    });
    await call("tk_text", { reference: "37020-XIV nr 87" });
    expect(await lifetimes("pubxml:")).toEqual([PUBLICATION]);
  });

  test("pubtext: 30 days fresh, 30 days more as fallback", async () => {
    mock((url) => {
      if (url.hostname === "repository.overheid.nl" && url.pathname === "/sru") return text(fixture("sru-sample.xml"));
      if (url.pathname.endsWith("kst-36713-8.xml")) return text(fixture("motie-kst-37020-XIV-87.xml"));
      return undefined;
    });
    await call("tk_text", { reference: "kst-36713-8" });
    expect(await lifetimes("pubtext:")).toEqual([PUBLICATION]);
  });

  test("pubpdf: 30 days fresh, 30 days more as fallback", async () => {
    const pdfUrl = "https://repository.overheid.nl/frbr/officielepublicaties/blg/1/blg-1/1/pdf/blg-1.pdf";
    const sru = fixture("sru-sample.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, `<gzd:url>${pdfUrl}</gzd:url>`);
    mock((url) => {
      if (url.pathname.endsWith(".pdf")) return new Response(new Uint8Array([37, 80, 68, 70]), { headers: { "content-type": "application/pdf" } });
      if (url.hostname === "repository.overheid.nl") return text(sru, 200, "application/xml");
      return undefined;
    });
    await call("tk_text", { reference: "blg-1" }, { pdftotext: false, pdfJs: { pdfTextJs: async () => "x".repeat(300) } });
    expect(await lifetimes("pubpdf:")).toEqual([PUBLICATION]);
  });
});

describe("documents", () => {
  const motieDoc = {
    Id: "d1",
    Nummer: "2026D61434",
    Soort: "Motie",
    Onderwerp: "Motie van het lid Ten Hove c.s.",
    Datum: "2026-11-26T00:00:00+01:00",
    Ondernummer: 87,
    ContentType: "application/pdf",
    Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
    HuidigeDocumentVersie: { Id: "v1", DocumentPublicatie: [{ Id: "pub1", DocumentType: "Xml", Identifier: "kst-37020-XIV-87" }] },
    BijlageDocument: [],
  };

  test("tk_text: publication XML with motie clauses, cut at maxChars, cached", async () => {
    const calls = mock((url) => {
      if (entity(url) === "Document") return json({ value: [motieDoc] });
      if (entity(url) === "DocumentPublicatie/pub1/resource") return text(fixture("motie-kst-37020-XIV-87.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 200 })) as Record<string, unknown> & {
      motie: { dictum: string[]; indieners: string[] };
    };
    expect(r.document).toBe("2026D61434");
    expect(r.kamerstuk).toBe("37020-XIV nr. 87");
    expect(r.bron).toBe("publicatie-xml (kst-37020-XIV-87)");
    expect(r.motie.dictum[0]).toStartWith("verzoekt de regering");
    expect(r.motie.indieners).toEqual(["Ten Hove", "Keijzer", "Van der Plas"]);
    expect(r.afgekapt).toBe(true);
    expect(r.volgende).toBe(200);
    expect((r.tekst as string).length).toBe(200);
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("Ondernummer eq 87 and Kamerstukdossier/any(k: k/Nummer eq 37020 and k/Toevoeging eq 'XIV')");
    const again = (await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 200, offset: 200 })) as Record<string, unknown>;
    expect(again.vanaf).toBe(200);
    expect(calls.filter((c) => c.url.includes("/resource"))).toHaveLength(1);
  });

  test("tk_text: PDF without pdftotext is read by the built-in pdf.js reader", async () => {
    const pdf = readFileSync(join(import.meta.dirname, "../../fixtures/tk/motie.pdf"));
    mock((url) => {
      if (url.pathname.endsWith("/resource")) return new Response(pdf, { headers: { "content-type": "application/pdf" } });
      return entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined;
    });
    const r = (await call("tk_text", { reference: "2026D61434" }, { pdftotext: false, pdfJsTimeoutMs: 600_000 })) as Record<string, unknown>;
    expect(r.bron).toBe("pdf");
    expect(r.tekst).toBe("Motie van het lid Ten Hove\nverzoekt de regering de PDF-lezer te testen");
  });

  test("tk_text: a PDF without a text layer (scan) returns a message and the URL", async () => {
    mock((url) => {
      if (url.pathname.endsWith("/resource")) return new Response(new Uint8Array([37, 80, 68, 70]));
      return entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined;
    });
    const r = (await call("tk_text", { reference: "2026D61434" }, { pdftotext: false, pdfJs: { pdfTextJs: async () => "  \n" } })) as Record<string, unknown>;
    expect(r.tekst).toBeNull();
    expect(String(r.melding)).toContain("no text layer");
    expect(r.url).toBe("https://gegevensmagazijn.tweedekamer.nl/OData/v5/Document/d1/resource");
  });

  test("tk_text: no pdftotext and no built-in reader returns metadata, a message and the URL", async () => {
    const calls = mock((url) =>
      entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined,
    );
    const r = (await call("tk_text", { reference: "2026D61434" }, { pdftotext: false, pdfJs: null })) as Record<string, unknown>;
    expect(r.tekst).toBeNull();
    expect(r.bron).toBe("pdf");
    expect(r.url).toBe("https://gegevensmagazijn.tweedekamer.nl/OData/v5/Document/d1/resource");
    expect(String(r.melding)).toContain("pdftotext");
    expect(calls).toHaveLength(1); // no download without a reader
  });

  describe("tk_text: PDF publication (blg-…)", () => {
    const PDF_PUB = "https://repository.overheid.nl/frbr/officielepublicaties/blg/1/blg-1/1/pdf/blg-1.pdf";
    const sru = fixture("sru-sample.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, `<gzd:url>${PDF_PUB}</gzd:url>`);
    function route(onPdf: () => Response) {
      return mock((url) => {
        if (url.pathname.endsWith(".pdf")) return onPdf();
        if (url.hostname === "repository.overheid.nl") return text(sru, 200, "application/xml");
        return undefined;
      });
    }
    const downloads = (calls: { url: string }[]) => calls.filter((c) => c.url.endsWith(".pdf")).length;
    const bytes = () => new Response(new Uint8Array([37, 80, 68, 70]), { headers: { "content-type": "application/pdf" } });

    test("page 2 makes no second download", async () => {
      const calls = route(bytes);
      let reads = 0;
      const pdf = { pdftotext: false, pdfJs: { pdfTextJs: async () => (reads++, "x".repeat(300)) } };
      const first = (await call("tk_text", { reference: "blg-1", maxChars: 100 }, pdf)) as Record<string, unknown>;
      const second = (await call("tk_text", { reference: "blg-1", maxChars: 100, offset: 100 }, pdf)) as Record<string, unknown>;
      expect(first.volgende).toBe(100);
      expect(second.vanaf).toBe(100);
      expect(downloads(calls)).toBe(1);
      expect(reads).toBe(1);
    });

    test("a scan is remembered: no second download, same message", async () => {
      const calls = route(bytes);
      const pdf = { pdftotext: false, pdfJs: { pdfTextJs: async () => "  \n" } };
      const first = (await call("tk_text", { reference: "blg-1" }, pdf)) as Record<string, unknown>;
      const second = (await call("tk_text", { reference: "blg-1" }, pdf)) as Record<string, unknown>;
      expect(first.tekst).toBeNull();
      expect(String(first.melding)).toContain("no text layer");
      expect(second).toEqual(first);
      expect(downloads(calls)).toBe(1);
    });

    test("a failed download is not remembered as a scan", async () => {
      let down = true;
      const calls = route(() => (down ? new Response("down", { status: 503 }) : bytes()));
      const pdf = { pdftotext: false, pdfJs: { pdfTextJs: async () => "real text" } };
      await expect(call("tk_text", { reference: "blg-1" }, pdf)).rejects.toThrow();
      const before = downloads(calls);
      down = false;
      const ok = (await call("tk_text", { reference: "blg-1" }, pdf)) as Record<string, unknown>;
      expect(ok.tekst).toBe("real text");
      expect(downloads(calls)).toBe(before + 1);
    });

    test("no reader at all is not remembered as a scan", async () => {
      const calls = route(bytes);
      const none = (await call("tk_text", { reference: "blg-1" }, { pdftotext: false, pdfJs: null })) as Record<string, unknown>;
      expect(String(none.melding)).toContain("pdftotext");
      const ok = (await call("tk_text", { reference: "blg-1" }, { pdftotext: false, pdfJs: { pdfTextJs: async () => "now readable" } })) as Record<string, unknown>;
      expect(ok.tekst).toBe("now readable");
      expect(downloads(calls)).toBe(1);
    });
  });

  test("tk_text: unparseable reference and missing document → ToolInputError", async () => {
    mock(() => json({ value: [] }));
    await expect(call("tk_text", { reference: "de motie over stikstof" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_text", { reference: "2026D00001" })).rejects.toThrow(/no document found/);
  });

  test("tk_attachments: DOCX text through the zip reader, failures per bijlage", async () => {
    const docx = makeZip({ "word/document.xml": DOCUMENT_XML });
    mock((url) => {
      if (entity(url) === "Document")
        return json({
          value: [
            {
              ...motieDoc,
              Soort: "Brief regering",
              BijlageDocument: [
                {
                  Id: "b1",
                  Nummer: "2026D2",
                  Onderwerp: "Beslisnota",
                  ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  ContentLength: 2048,
                },
                { Id: "b2", Nummer: "2026D3", Onderwerp: "Rapport", ContentType: "application/pdf", ContentLength: 4096 },
              ],
            },
          ],
        });
      if (entity(url) === "Document/b1/resource") return new Response(docx, { headers: { "content-type": "application/octet-stream" } });
      return undefined;
    });
    const r = (await call("tk_attachments", { reference: "2026D61434", includeText: true }, { pdftotext: false, pdfJsTimeoutMs: 600_000 })) as {
      aantal: number;
      bijlagen: Record<string, unknown>[];
    };
    expect(r.aantal).toBe(2);
    expect(r.bijlagen[0]).toEqual({
      document: "2026D2",
      onderwerp: "Beslisnota",
      type: expect.stringContaining("wordprocessingml"),
      kb: 2,
      bron: "docx",
      tekens: 41,
      tekst: "Beslisnota\nBedrag: € 10 & meer\nRegel\ntwee",
      fout: null,
    });
    expect(r.bijlagen[1]?.tekst).toBeNull();
    expect(String(r.bijlagen[1]?.fout)).toContain("Document/b2/resource");
    expect(Object.keys(r.bijlagen[1] ?? {})).toEqual(Object.keys(r.bijlagen[0] ?? {}));
  });

  test("tk_fulltext_search: SRU query and parsed items; diagnostics → ToolInputError", async () => {
    const calls = mock((url) => (url.hostname === "repository.overheid.nl" ? text(fixture("sru-sample.xml"), 200, "application/xml") : undefined));
    const r = (await call("tk_fulltext_search", { query: "abonnementstarief", kind: "kamerstuk", top: 2 })) as {
      totaal: number;
      items: Record<string, unknown>[];
    };
    expect(r.totaal).toBe(1);
    expect(r.items[0]?.lezen).toBe("36713 nr 8");
    expect(r.items[0]?.xml).toBeUndefined();
    const q = new URL(calls[0]?.url ?? "").searchParams.get("query") ?? "";
    expect(q).toContain('cql.textAndIndexes="abonnementstarief"');
    expect(q).toContain('w.publicatienaam=="Kamerstuk"');
    expect(new URL(calls[0]?.url ?? "").searchParams.get("maximumRecords")).toBe("2");
    mock(() => text(fixture("sru-diagnostic.xml"), 200, "application/xml"));
    await expect(call("tk_fulltext_search", { query: "((" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_fulltext_search", {})).rejects.toThrow(/query or a dossier/);
  });

  test("tk_text: publication id via SRU lookup", async () => {
    mock((url) => {
      if (url.hostname === "repository.overheid.nl" && url.pathname === "/sru") return text(fixture("sru-sample.xml"));
      if (url.pathname.endsWith("kst-36713-8.xml")) return text(fixture("motie-kst-37020-XIV-87.xml"));
      return undefined;
    });
    const r = (await call("tk_text", { reference: "kst-36713-8" })) as Record<string, unknown>;
    expect(r.id).toBe("kst-36713-8");
    expect(r.bron).toBe("officielebekendmakingen");
    expect(String(r.tekst)).toContain("verzoekt de regering");
    expect(r.lezen).toBeUndefined();
  });

  test("tk_dossier: wetsvoorstellen, motie counts per outcome, documents", async () => {
    mock((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 37097, Toevoeging: null, Titel: "Rookverbod" }] });
      if (e === "Document")
        return json({
          "@odata.count": 1,
          value: [{ Nummer: "2026D1", Ondernummer: 2, Soort: "Voorstel van wet", Onderwerp: "Voorstel", Datum: "2026-12-14T00:00:00+01:00" }],
        });
      if (e === "Zaak")
        return zakenFor(url, [
          { Nummer: "2026Z1", Soort: "Wetgeving", Onderwerp: "Wet", Datum: "2026-12-14T00:00:00+01:00", Afgedaan: false, Besluit: [] },
          { Nummer: "2026Z2", Soort: "Motie", Besluit: [{ Soort: "Stemmen - aangenomen" }] },
          { Nummer: "2026Z3", Soort: "Motie", Besluit: [] },
        ]);
      return undefined;
    });
    const r = (await call("tk_dossier", { dossier: "37097" })) as Record<string, unknown>;
    expect(r.wetsvoorstellen).toEqual([
      { nummer: "2026Z1", soort: "Wetgeving", onderwerp: "Wet", gestart: "2026-12-14", uitslag: null, uitslagDatum: null, afgedaan: false },
    ]);
    expect(r.moties).toEqual({ totaal: 2, aangenomen: 1, "geen stemming": 1 });
    expect(r.amendementen).toBeUndefined();
    expect(r.documenten).toEqual([{ nr: 2, soort: "Voorstel van wet", onderwerp: "Voorstel", datum: "2026-12-14", document: "2026D1" }]);
    await expect(call("tk_dossier", { dossier: "motie" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_questions: answered / open / uitstel, uniform rows", async () => {
    mock((url) =>
      entity(url) === "Zaak"
        ? json({
            "@odata.count": 2,
            value: [
              {
                Nummer: "2026Z1",
                Onderwerp: "Vraag",
                Datum: "2026-12-01T00:00:00+01:00",
                ZaakActor: [
                  { Naam: "A", FractieNaam: "SGP", Rol: "Indiener" },
                  { Naam: "M", Functie: "minister van Financiën", Rol: "Gericht aan" },
                ],
                Document: [{ Soort: "Antwoord schriftelijke vragen", Datum: "2026-12-10T00:00:00+01:00" }],
              },
              {
                Nummer: "2026Z2",
                Onderwerp: "Open",
                Datum: "2026-12-01T00:00:00+01:00",
                ZaakActor: [],
                Document: [{ Soort: "Mededeling (uitstel antwoord)" }],
              },
            ],
          })
        : undefined,
    );
    const r = (await call("tk_questions", { open: false })) as { items: Record<string, unknown>[] };
    expect(r.items[0]).toMatchObject({
      indiener: "A (SGP)",
      gerichtAan: "minister van Financiën",
      beantwoord: "2026-12-10",
      uitstelMededeling: false,
      dagenOpen: null,
    });
    expect(r.items[1]?.beantwoord).toBe(false);
    expect(r.items[1]?.uitstelMededeling).toBe(true);
    expect(typeof r.items[1]?.dagenOpen).toBe("number");
    expect(Object.keys(r.items[1] ?? {})).toEqual(Object.keys(r.items[0] ?? {}));
  });
});

describe("tk_questions groupBy", () => {
  const rows = [
    {
      Nummer: "2025Z1",
      Datum: "2025-03-01T00:00:00+01:00",
      ZaakActor: [
        { Naam: "A", FractieNaam: "SGP", Rol: "Indiener" },
        { Naam: "M", Functie: "minister van Financiën", Rol: "Gericht aan" },
        { Naam: "S", Functie: "staatssecretaris van Financiën", Rol: "Gericht aan" },
      ],
      Document: [{ Soort: "Antwoord schriftelijke vragen", Datum: "2025-03-15T00:00:00+01:00" }],
    },
    {
      Nummer: "2025Z2",
      Datum: "2025-03-01T00:00:00+01:00",
      ZaakActor: [
        { Naam: "B", FractieNaam: "PVV", Rol: "Indiener" },
        { Naam: "J", Functie: "minister van Justitie en Veiligheid", Rol: "Gericht aan" },
      ],
      Document: [{ Soort: "Mededeling (uitstel antwoord)" }],
    },
  ];
  function route(total: number): (url: URL) => Response | undefined {
    return (url) => {
      if (entity(url) !== "Zaak") return undefined;
      if (param(url, "$top") === "0") return json({ "@odata.count": total, value: [] });
      // like the server: only the zaken inside the Datum bounds of the chunk
      const f = param(url, "$filter");
      const ge = Date.parse(/Datum ge (\S+)/.exec(f)?.[1] ?? "");
      const lt = Date.parse(/Datum lt (\S+)/.exec(f)?.[1] ?? "");
      return json({ value: rows.filter((z) => Date.parse(z.Datum) >= ge && Date.parse(z.Datum) < lt) });
    };
  }

  test("one row per ministry over the period, counted first, chunked by date", async () => {
    const calls = mock(route(2));
    const r = (await call("tk_questions", { groupBy: "gerichtAan", since: "2025-01-01", until: "2025-12-31" })) as Record<string, unknown> & {
      items: Record<string, unknown>[];
    };
    expect(r).toMatchObject({ van: "2025-01-01", tot: "2025-12-31", groupBy: "gerichtAan", vragen: 2, ingetrokken: 0, groepen: 2 });
    expect(r.items[0]).toMatchObject({ gerichtAan: "Financiën", n: 1, beantwoord: 1, open: 0, mediaanDagen: 14, pctBinnen21: 100 });
    expect(r.items[1]).toMatchObject({ gerichtAan: "Justitie en Veiligheid", open: 1, pctMetUitstel: 100, langstOpenZaak: "2025Z2" });
    expect(String(r.let_op)).toContain("mediaan");
    const filters = calls.map((c) => param(new URL(c.url), "$filter"));
    expect(filters[0]).toContain("Datum ge 2025-01-01");
    expect(filters.every((f) => f.includes("Soort eq 'Schriftelijke vragen'"))).toBe(true);
  });

  test("without since: the year up to until (or today)", async () => {
    mock(route(2));
    const r = (await call("tk_questions", { groupBy: "fractie", until: "2025-12-31" })) as Record<string, unknown>;
    expect(r.van).toBe("2025-01-01");
    expect(r.tot).toBe("2025-12-31");
  });

  test("~600 questions: calendar-month chunks that tile the period without overlap; month-edge rows counted once", async () => {
    // one question on each chunk's first and last day; the fake server applies the chunk's Datum range
    const days = ["2025-01-01", "2025-05-02", "2025-05-03", "2025-09-01", "2025-09-02", "2025-12-31"]; // incl. month first/last days
    const all = days.map((d, i) => ({ ...(rows[0] as object), Nummer: `2025Z${i}`, Datum: `${d}T00:00:00+01:00` }));
    const calls = mock((url) => {
      if (entity(url) !== "Zaak") return undefined;
      if (param(url, "$top") === "0") return json({ "@odata.count": 600, value: [] });
      const f = param(url, "$filter");
      const ge = Date.parse(/Datum ge (\S+)/.exec(f)?.[1] ?? "");
      const lt = Date.parse(/Datum lt (\S+)/.exec(f)?.[1] ?? "");
      return json({ value: all.filter((z) => Date.parse(z.Datum) >= ge && Date.parse(z.Datum) < lt) });
    });
    const r = (await call("tk_questions", { groupBy: "fractie", since: "2025-01-01", until: "2025-12-31" })) as Record<string, unknown> & {
      items: Record<string, unknown>[];
    };
    expect(r.vragen).toBe(6);
    expect(r.items[0]).toMatchObject({ fractie: "SGP", n: 6 });
    const ranges = calls
      .map((c) => param(new URL(c.url), "$filter"))
      .slice(1)
      .map((f) => [/Datum ge (\S+)/.exec(f)?.[1]?.slice(0, 10) ?? "", /Datum lt (\S+)/.exec(f)?.[1]?.slice(0, 10) ?? ""])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(ranges).toHaveLength(12);
    expect(ranges[0]).toEqual(["2025-01-01", "2025-02-01"]);
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]?.[0]).toBe(ranges[i - 1]?.[1]);
    expect(ranges.at(-1)).toEqual(["2025-12-01", "2026-01-01"]);
  });

  test("open with groupBy is refused (every row would be beantwoord 0)", async () => {
    const calls = mock(route(2));
    const err = await call("tk_questions", { groupBy: "gerichtAan", open: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
  });

  test("addressedTo with gerichtAan: only the matching ministry's row; lid keyed on Persoon_Id", async () => {
    const calls = mock(route(2));
    const r = (await call("tk_questions", { groupBy: "gerichtAan", addressedTo: "financi", since: "2025-01-01", until: "2025-12-31" })) as {
      items: Record<string, unknown>[];
    };
    expect(r.items.map((i) => i.gerichtAan)).toEqual(["Financiën"]);
    expect(param(new URL(calls[1]?.url ?? ""), "$expand")).toContain("Persoon_Id");
  });

  test("too many questions for one call → ToolInputError with a hint, nothing listed", async () => {
    const calls = mock(route(9000));
    const err = await call("tk_questions", { groupBy: "lid", since: "2019-01-01", until: "2021-12-31" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("shorter period");
    expect(calls).toHaveLength(1);
  });
});

describe("tk_dossier cap", () => {
  type Dossier = { wetsvoorstellen: { nummer: string }[]; moties: Record<string, number>; opmerking?: string };
  const motie = (i: number) => ({ Nummer: `Z${i}`, Soort: "Motie", Besluit: [] });
  const wet = { Nummer: "W1", Soort: "Wetgeving", Onderwerp: "Wet", Besluit: [] };
  /** `n` moties and one wetsvoorstel; the motie query pages by `$top`; `next` adds a nextLink after the last full page. */
  function serve(n: number, next = false) {
    return mock((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 36600, Toevoeging: null }] });
      if (e === "Document") return json({ "@odata.count": 0, value: [] });
      if (e !== "Zaak") return undefined;
      if (param(url, "$filter").includes("'Wetgeving'")) return json({ value: [wet] });
      const top = Number(param(url, "$top")) || 250;
      const skip = Number(param(url, "$skip")) || 0;
      const more = skip + top < n || (next && skip + top === n);
      const page = Array.from({ length: Math.max(0, Math.min(top, n - skip)) }, (_, i) => motie(skip + i));
      return json({ value: page, ...(more ? { "@odata.nextLink": `${url.origin}${url.pathname}?$filter=${encodeURIComponent(param(url, "$filter"))}&$top=${top}&$skip=${skip + top}` } : {}) });
    });
  }
  const zaakCalls = (calls: { url: string }[]) => calls.map((c) => new URL(c.url)).filter((u) => entity(u) === "Zaak");

  test("a dossier with more than 2 000 zaken is cut with a note; a small one has none", async () => {
    serve(2001);
    const big = (await call("tk_dossier", { dossier: "36600" })) as Dossier;
    expect(big.moties.totaal).toBe(2000);
    expect(big.opmerking).toMatch(/nieuwste 2000/);
    expect(big.opmerking).toMatch(/toevoeging/);
    serve(3);
    const small = (await call("tk_dossier", { dossier: "36600" })) as Dossier;
    expect(small.moties.totaal).toBe(3);
    expect(small).not.toHaveProperty("opmerking");
  });

  test("the wetsvoorstel is kept however big the dossier; the motie cut is the newest first", async () => {
    const calls = serve(2001);
    const r = (await call("tk_dossier", { dossier: "36600" })) as Dossier;
    expect(r.wetsvoorstellen.map((w) => w.nummer)).toEqual(["W1"]);
    const [wetReq, motieReq] = [zaakCalls(calls).find((u) => param(u, "$filter").includes("'Wetgeving'")), zaakCalls(calls).find((u) => param(u, "$filter").includes("'Motie'"))];
    expect(wetReq).toBeDefined();
    expect(param(wetReq as URL, "$orderby")).toBe("Nummer");
    expect(param(motieReq as URL, "$orderby")).toBe("Datum desc,Nummer desc");
    for (const u of zaakCalls(calls)) expect(Number(param(u, "$top"))).toBeLessThanOrEqual(250);
  });

  test("exactly 2 000 rows with a nextLink still gets the note", async () => {
    serve(2000, true);
    const r = (await call("tk_dossier", { dossier: "36600" })) as Dossier;
    expect(r.moties.totaal).toBe(2000);
    expect(r.opmerking).toMatch(/2000/);
  });
});

describe("tk_dossier outcome", () => {
  test("latest final besluit by date, not an arbitrary one; date shown", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 36600, Toevoeging: "XXIII" }] });
      if (e === "Document") return json({ "@odata.count": 0, value: [] });
      if (e === "Zaak")
        return zakenFor(url, [
            {
              Nummer: "2024Z12735",
              Soort: "Begroting",
              Onderwerp: "Begroting",
              Besluit: [
                // newest first, as the expand orders them
                { Soort: "Stemmen - uitstellen", Agendapunt: { Activiteit: { Datum: "2024-12-19T10:00:00+01:00" } } },
                { Soort: "Stemmen - aangenomen", Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } },
              ],
            },
            {
              Nummer: "2024Z17504",
              Soort: "Motie",
              Besluit: [
                { Soort: "Stemmen - verworpen", Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } },
                { Soort: "Stemmen - uitstellen", Agendapunt: { Activiteit: { Datum: "2024-12-05T12:56:00+01:00" } } },
              ],
            },
        ]);
      return undefined;
    });
    const r = (await call("tk_dossier", { dossier: "36600-XXIII" })) as { wetsvoorstellen: Record<string, unknown>[]; moties: Record<string, number> };
    expect(r.wetsvoorstellen[0]).toMatchObject({ nummer: "2024Z12735", uitslag: "aangenomen", uitslagDatum: "2024-12-12" });
    expect(r.moties).toEqual({ totaal: 1, verworpen: 1 });
    const zaakUrl = new URL(calls.find((c) => entity(new URL(c.url)) === "Zaak")?.url ?? "");
    expect(param(zaakUrl, "$expand")).toContain("$orderby=Agendapunt/Activiteit/Datum desc");
  });
});

describe("tk_attachments includeText cap", () => {
  test("reads the first 10 bijlagen and lists the rest by number", async () => {
    const docx = makeZip({ "word/document.xml": DOCUMENT_XML });
    const bijlagen: Record<string, unknown>[] = [];
    for (let i = 1; i <= 12; i++)
      bijlagen.push({
        Id: `b${i}`,
        Nummer: `2026D${i}`,
        Onderwerp: `Bijlage ${i}`,
        ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ContentLength: 1024,
      });
    const calls = mock((url) => {
      if (entity(url) === "Document") return json({ value: [{ Id: "d1", Nummer: "2026D61434", Soort: "Brief regering", BijlageDocument: bijlagen }] });
      if (url.pathname.endsWith("/resource")) return new Response(docx);
      return undefined;
    });
    const r = (await call("tk_attachments", { reference: "2026D61434", includeText: true })) as Record<string, unknown> & {
      bijlagen: Record<string, unknown>[];
    };
    expect(r.aantal).toBe(12);
    expect(r.bijlagen).toHaveLength(10);
    expect(r.nietGelezen).toEqual(["2026D11 Bijlage 11", "2026D12 Bijlage 12"]);
    expect(String(r.let_op)).toContain("tk_text");
    expect(calls.filter((c) => c.url.endsWith("/resource"))).toHaveLength(10);
  });
});

describe("tk_attachments when downloads are cut off", () => {
  test("bijlagen past the open breaker get fout in clientMessage wording, the call still succeeds", async () => {
    const bijlagen: Record<string, unknown>[] = [];
    for (let i = 1; i <= 10; i++) bijlagen.push({ Id: `b${i}`, Nummer: `2026D${i}`, Onderwerp: `Bijlage ${i}`, ContentType: "application/pdf", ContentLength: 1024 });
    mock((url) => {
      if (url.pathname.endsWith("/resource")) return new Response("down", { status: 503 });
      return entity(url) === "Document" ? json({ value: [{ Id: "d1", Nummer: "2026D61434", Soort: "Brief regering", BijlageDocument: bijlagen }] }) : undefined;
    });
    const r = (await call("tk_attachments", { reference: "2026D61434", includeText: true }, { pdftotext: true, pdfJsTimeoutMs: 600_000 })) as { bijlagen: Record<string, unknown>[] };
    const fouten = r.bijlagen.map((b) => String(b.fout));
    expect(fouten.some((f) => /^tk upstream unavailable: cut off after repeated failures, retry in \d+ s$/.test(f))).toBe(true);
    expect(fouten.every((f) => f.length > 0 && f !== "null")).toBe(true);
  });
});

describe("file extraction failures are tool errors with the file URL", () => {
  const brief = { Id: "d1", Nummer: "2026D61434", Soort: "Brief regering", ContentType: "application/pdf", ContentLength: 10, BijlageDocument: [] };
  const URL_D1 = "https://gegevensmagazijn.tweedekamer.nl/OData/v5/Document/d1/resource";
  function route(doc: Record<string, unknown>, body: Uint8Array) {
    return (url: URL): Response | undefined => {
      if (url.pathname.endsWith("/resource")) return new Response(body);
      return entity(url) === "Document" ? json({ value: [doc] }) : undefined;
    };
  }
  test("pdftotext fails → the built-in reader is tried once", async () => {
    // forced "available": either the binary is missing (ENOENT) or it rejects the garbage; both must fall back
    let used = 0;
    const pdfJs = {
      pdfTextJs: async () => {
        used++;
        return "tekst via pdf.js";
      },
    };
    const calls = mock(route(brief, new TextEncoder().encode("%PDF-1.7 garbage")));
    const r = (await call("tk_text", { reference: "2026D61434" }, { pdftotext: true, pdfJs })) as Record<string, unknown>;
    expect(r.tekst).toBe("tekst via pdf.js");
    expect(used).toBe(1);
    expect(calls.filter((c) => c.url.endsWith("/resource"))).toHaveLength(1); // downloaded once
  });
  test("both readers fail → ToolInputError with the URL", async () => {
    const pdfJs = {
      pdfTextJs: async (): Promise<string> => {
        throw new Error("Invalid PDF structure");
      },
    };
    mock(route(brief, new TextEncoder().encode("%PDF-1.7 garbage")));
    const res = await outcome("tk_text", { reference: "2026D61434" }, { pdftotext: true, pdfJs });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(URL_D1);
    expect(res.text).not.toContain("Internal error");
  });
  test("pdf.js time limit → ToolInputError with the URL", async () => {
    let aborted = false;
    const pdfJs = {
      pdfTextJs: (_: Uint8Array, signal?: AbortSignal) => new Promise<string>(() => signal?.addEventListener("abort", () => void (aborted = true))),
    };
    mock(route(brief, new Uint8Array([37, 80, 68, 70])));
    const err = await call("tk_text", { reference: "2026D61434" }, { pdftotext: false, pdfJs, pdfJsTimeoutMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain("too long");
    expect((err as ToolInputError).hint).toContain(URL_D1);
    expect(aborted).toBe(true); // the reader's signal stops pdf.js
  });
  test("corrupt DOCX → ToolInputError with the URL (not Internal error)", async () => {
    const docx = { ...brief, ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
    mock(route(docx, new TextEncoder().encode("PK but not really a zip archive at all")));
    const res = await outcome("tk_text", { reference: "2026D61434" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(URL_D1);
  });
});

describe("SRU manifestation URLs", () => {
  test("only known publication hosts are fetched", async () => {
    const evil = fixture("sru-sample.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, "<gzd:url>http://169.254.169.254/latest/meta-data</gzd:url>");
    const calls = mock((url) => (url.hostname === "repository.overheid.nl" ? text(evil, 200, "application/xml") : text("secret")));
    await expect(call("tk_text", { reference: "kst-36713-8" })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls.every((c) => new URL(c.url).hostname === "repository.overheid.nl")).toBe(true);
  });
});

describe("tk_video", () => {
  const SM = {
    id: "e396e9d2-36f5-40c6-9a6c-0ca3fda43743",
    name: "Sociale media en kinderrechten",
    slug: "sociale-media-en-kinderrechten-10-00",
    debateType: "Commissiedebat",
    debateDate: "2026-12-16",
    startedAt: "2026-12-16T10:02:08+0100",
    endedAt: "2026-12-16T14:21:48+0100",
    locationId: "troelstrazaal",
    locationName: "Troelstrazaal",
    categoryIds: ["digitale-zaken"],
  };
  const PLEN = {
    id: "aef811ae-1e37-4f1b-9406-d16d4541eb86",
    name: "Wijziging van de Omgevingswet",
    slug: "wijziging-van-de-omgevingswet-14-04",
    debateType: "Plenair debat",
    debateDate: "2026-12-16",
    startedAt: "2026-12-16T14:04:49+0100",
    endedAt: "2026-12-17T01:59:17+0100",
    locationId: "plenaire-zaal",
    locationName: "Plenaire zaal",
    categoryIds: ["landbouw-natuur-voedselkwaliteit"],
  };
  const DETAIL = {
    ...SM,
    dossierIds: ["22112"],
    video: { catchup: { url: "https://live.example/troelstrazaal/index.m3u8?hd=1", vodUrl: "https://vod.example/troelstrazaal/index.m3u8?hd=1" } },
    events: [
      { eventStart: "2026-12-16T14:21:48+0100", eventType: "debate_end", objectId: SM.id },
      { eventStart: "2026-12-16T10:03:08+0100", eventType: "speaker", objectId: "p-k" },
      { eventStart: "2026-12-16T10:07:59+0100", eventType: "interrupter", objectId: "p-o" },
      { eventStart: "2026-12-16T10:08:40+0100", eventType: "speaker", objectId: "p-k" },
    ],
  };
  const ACT = {
    Nummer: "2026A00692",
    Soort: "Commissiedebat",
    Onderwerp: "Sociale media en kinderrechten",
    Datum: "2026-12-16T00:00:00+01:00",
    Aanvangstijd: "2026-12-16T10:00:00+01:00",
    Eindtijd: "2026-12-16T14:00:00+01:00",
    Reservering: [{ Id: "r1", Zaal: [{ Naam: "Troelstrazaal" }] }],
    Zaak: [],
  };

  function route(activiteit: Record<string, unknown> | null) {
    return mock((url) => {
      if (entity(url) === "Activiteit") return json({ value: activiteit ? [activiteit] : [] });
      if (url.host !== "cdn.debatdirect.tweedekamer.nl") return undefined;
      if (url.pathname === "/api/agenda/2026-12-16") return json({ debates: [SM, PLEN] });
      if (url.pathname === `/api/debates/${SM.id}`) return json(DETAIL);
      if (url.pathname === `/api/debates/${PLEN.id}`) return json({ ...PLEN, video: { catchup: { vodUrl: "https://vod.example/plenairezaal/index.m3u8" } } });
      if (url.pathname === "/api/actors/2026-12-16")
        return json({
          politicians: [
            { id: "p-k", name: "Mona Keijzer", partyId: "bbb", title: "Tweede Kamerlid" },
            { id: "p-o", name: "Iemand Anders", partyId: "sp", title: "Tweede Kamerlid" },
          ],
          parties: [
            { id: "bbb", shorthand: "BBB" },
            { id: "sp", shorthand: "SP" },
          ],
        });
      return undefined;
    });
  }

  type Video = Record<string, unknown> & { segmenten: Record<string, unknown>[]; fragmenten?: Record<string, unknown>[] };

  test("activity → its segment: page link, HLS clip, duration, licence", async () => {
    route(ACT);
    const r = (await call("tk_video", { activity: "2026a00692" })) as Video;
    expect(r.activiteit).toBe("2026A00692");
    expect(r.zeker).toBe(true);
    expect(r.segmenten).toHaveLength(1);
    const s = r.segmenten[0] ?? {};
    expect(String(s.pagina)).toStartWith("https://debatdirect.tweedekamer.nl/2026-12-16/digitale-zaken/troelstrazaal/");
    expect(String(s.hls)).toStartWith("https://vod.example/troelstrazaal/index.m3u8?hd=1&start=");
    expect(s.zaal).toBe("Troelstrazaal");
    expect(s.duur).toBe("04:19:40");
    expect(r.licentie).toBe(LICENTIE);
  });

  test("speaker: that person's turns as clips", async () => {
    route(ACT);
    const r = (await call("tk_video", { activity: "2026A00692", speaker: "KEIJZER" })) as Video;
    expect(r.totaalFragmenten).toBe(2);
    const f = r.fragmenten?.[0] ?? {};
    expect(f.spreker).toBe("Mona Keijzer");
    expect(f.fractie).toBe("BBB");
    expect(f.van).toBe("2026-12-16T10:03:08+0100");
    expect(f.tot).toBe("2026-12-16T10:07:59+0100");
    expect(String(f.hls)).toContain("&end=2026-12-16T10%3A07%3A59%2B0100");
    expect(String(f.pagina)).toContain("?pdt=");
  });

  test("an activiteit without dossiers fetches no debate details of the other candidates", async () => {
    const other = { ...SM, id: "other-id", name: "Iets heel anders", slug: "iets-heel-anders-10-00" };
    const calls = mock((url) => {
      if (entity(url) === "Activiteit") return json({ value: [ACT] });
      if (url.host !== "cdn.debatdirect.tweedekamer.nl") return undefined;
      if (url.pathname === "/api/agenda/2026-12-16") return json({ debates: [SM, other] });
      if (url.pathname === `/api/debates/${SM.id}`) return json(DETAIL);
      if (url.pathname === "/api/debates/other-id") return json(other);
      return undefined;
    });
    const r = (await call("tk_video", { activity: "2026A00692" })) as Video;
    expect(r.segmenten.map((x) => x.id)).toEqual([SM.id]);
    const details = calls.map((c) => new URL(c.url).pathname).filter((x) => x.startsWith("/api/debates/"));
    expect(details).toEqual([`/api/debates/${SM.id}`]);
  });

  test("a Debat Direct debate id skips the Kamer lookup", async () => {
    const calls = route(null);
    const r = (await call("tk_video", { activity: SM.id })) as Video;
    expect(r.activiteit).toBeNull();
    expect(r.segmenten[0]?.id).toBe(SM.id);
    expect(calls.some((c) => c.url.includes("gegevensmagazijn"))).toBe(false);
  });

  test("no activity: the day's debates, filtered by name", async () => {
    route(null);
    const r = (await call("tk_video", { date: "2026-12-16", query: "sociale" })) as { totaal: number; items: Record<string, unknown>[] };
    expect(r.items).toHaveLength(1);
    expect(r.items[0]?.zaal).toBe("Troelstrazaal");
    expect(String(r.items[0]?.pagina)).toStartWith("https://debatdirect.tweedekamer.nl/2026-12-16/");
  });

  test("no Debat Direct debate in the activiteit's room → ToolInputError", async () => {
    route({ ...ACT, Reservering: [{ Id: "r2", Zaal: [{ Naam: "Thorbeckezaal" }] }] });
    await expect(call("tk_video", { activity: "2026A00692" })).rejects.toThrow(/no Debat Direct video/);
  });

  test("unknown activiteit → ToolInputError", async () => {
    route(null);
    await expect(call("tk_video", { activity: "2026A00001" })).rejects.toThrow(/not found/);
  });

  test.each([
    ["Geannuleerd", /geannuleerd/],
    ["Verplaatst", /verplaatst/],
  ])("status %s → ToolInputError before any Debat Direct call", async (status, re) => {
    const calls = route({ ...ACT, Status: status, Reservering: [] });
    await expect(call("tk_video", { activity: "2026A00692" })).rejects.toThrow(re);
    expect(calls.some((c) => c.url.includes("debatdirect"))).toBe(false);
  });

  test("a besloten meeting with no title match is not guessed by time", async () => {
    route({ ...ACT, Onderwerp: "Procedurevergadering commissie voor de Verzoekschriften", Besloten: true });
    await expect(call("tk_video", { activity: "2026A00692" })).rejects.toThrow(/besloten/);
  });

  test("speaker needs an activity; query only filters the listing", async () => {
    route(ACT);
    await expect(call("tk_video", { date: "2026-12-16", speaker: "keijzer" })).rejects.toThrow(/speaker/);
    await expect(call("tk_video", { activity: "2026A00692", query: "stikstof" })).rejects.toThrow(/query/);
  });

  test("details are fetched only for debates that can match (procedural items match on the list)", async () => {
    const STEM = {
      ...PLEN,
      id: "5f0e0000-0000-4000-8000-00000000000a",
      name: "Stemmingen",
      slug: "stemmingen-15-42",
      debateType: "Stemmingen",
      startedAt: "2026-12-16T15:42:00+0100",
      endedAt: "2026-12-16T16:20:00+0100",
    };
    const detail = (d: Record<string, unknown>) => json({ ...d, video: { catchup: { vodUrl: "https://vod.example/plenairezaal/index.m3u8" } } });
    const plenary = (act: Record<string, unknown>) =>
      mock((url) => {
        if (entity(url) === "Activiteit") return json({ value: [act] });
        if (url.pathname === "/api/agenda/2026-12-16") return json({ debates: [PLEN, STEM] });
        if (url.pathname === `/api/debates/${PLEN.id}`) return detail(PLEN);
        if (url.pathname === `/api/debates/${STEM.id}`) return detail(STEM);
        return undefined;
      });
    const details = (calls: { url: string }[]) => calls.filter((c) => c.url.includes("/api/debates/")).map((c) => c.url.split("/").pop());
    const stem = {
      ...ACT,
      Nummer: "2026A09198",
      Soort: "Stemmingen",
      Onderwerp: "STEMMINGEN over de Omgevingswet",
      Aanvangstijd: "2026-12-16T15:30:00+01:00",
      Reservering: [],
    };
    let calls = plenary(stem);
    expect(((await call("tk_video", { activity: "2026A09198" })) as Video).segmenten.map((x) => x.naam)).toEqual(["Stemmingen"]);
    expect(details(calls)).toEqual([STEM.id]);
    const wet = {
      ...stem,
      Nummer: "2026A09593",
      Soort: "Plenair debat (wetgeving)",
      Onderwerp: "Wijziging van de Omgevingswet",
      Aanvangstijd: "2026-12-16T14:00:00+01:00",
    };
    calls = plenary(wet);
    expect(((await call("tk_video", { activity: "2026A09593" })) as Video).segmenten.map((x) => x.naam)).toEqual([PLEN.name]);
    expect(details(calls)).toEqual([PLEN.id]);
  });

  test("an activiteit without a date → ToolInputError", async () => {
    route({ ...ACT, Datum: null });
    await expect(call("tk_video", { activity: "2026A00692" })).rejects.toThrow(/no date/);
  });
});

/** Every tool below turns an upstream 500 into an isError result with the source's message, never a stack. */
const ERROR_CASES: [string, Record<string, unknown>][] = [
  ["tk_search", { query: "stikstof" }],
  ["tk_case", { zaak: "2026Z26558" }],
  ["tk_document", { document: "2026D61434" }],
];

describe("upstream error → isError", () => {
  test.each(ERROR_CASES)("%s", async (name, input) => {
    mock(() => new Response("boom", { status: 503 }));
    const res = await outcome(name, input);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("tk upstream error (HTTP 503)");
  });
});

describe("output shapes", () => {
  test("tk_search: zaken and documents with totaal/getoond", async () => {
    const calls = mock((url) =>
      entity(url) === "Document"
        ? json({
            "@odata.count": 9,
            value: [
              {
                Nummer: "2026D1",
                Soort: "Motie",
                Onderwerp: "Stikstof",
                Datum: "2026-12-01T00:00:00+01:00",
                Ondernummer: 5,
                Kamerstukdossier: [{ Nummer: 35334, Toevoeging: null }],
              },
            ],
          })
        : json({
            "@odata.count": 4,
            value: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "Stikstof", Datum: "2026-12-01T00:00:00+01:00", Afgedaan: false }],
          }),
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
    mock((url) =>
      param(url, "$filter").includes("2026Z26558")
        ? json({ value: [{ Id: "z1", Nummer: "2026Z26558", Soort: "Motie", "@odata.etag": "x", Besluit: [] }] })
        : json({ value: [] }),
    );
    expect(await call("tk_case", { zaak: "2026Z26558" })).toEqual({ Id: "z1", Nummer: "2026Z26558", Soort: "Motie", Besluit: [] });
    await expect(call("tk_case", { zaak: "2026D1" })).rejects.toThrow(/not a zaak number/);
    await expect(call("tk_case", { zaak: "2026Z99999" })).rejects.toThrow(/not found/);
  });

  test("tk_document: metadata plus resource URL; bad number → ToolInputError", async () => {
    mock(() => json({ value: [{ Id: "d1", Nummer: "2026D61434", Soort: "Motie", ContentType: "application/pdf", Zaak: [] }] }));
    expect(await call("tk_document", { document: "2026D61434" })).toEqual({
      Id: "d1",
      DocumentNummer: "2026D61434",
      Soort: "Motie",
      ContentType: "application/pdf",
      Zaak: [],
      resource: "https://gegevensmagazijn.tweedekamer.nl/OData/v5/Document/d1/resource",
    });
    await expect(call("tk_document", { document: "37020-XIV nr 87" })).rejects.toThrow(/not a document number/);
  });
});

describe("member filters on tk_questions", () => {
  const PLAS = "11111111-2222-3333-4444-555555555555";
  function persons(rows: unknown[] = [], ids = [PLAS]): (url: URL) => Response {
    return (url) => (entity(url) === "Persoon" ? json({ value: ids.map((Id) => ({ Id })) }) : json({ "@odata.count": rows.length, value: rows }));
  }
  function filterOf(c: { url: string } | undefined): string {
    return param(new URL(c?.url ?? ""), "$filter");
  }
  test("tk_questions: indiener by Persoon id, not the actor name", async () => {
    const calls = mock(persons());
    await call("tk_questions", { member: "caroline van der plas" });
    const f = filterOf(calls[1]);
    expect(f).toContain(`ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Indiener' and a/Persoon_Id in (${PLAS}))`);
    expect(f).not.toContain("a/Naam");
  });
  test("more people match than an id list should hold → ToolInputError asking for more of the name", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(8, "0")}-2222-3333-4444-555555555555`);
    mock((url) => (entity(url) === "Persoon" ? json({ value: many.slice(0, Number(param(url, "$top")) || 250).map((Id) => ({ Id })) }) : json({ value: [] })));
    const err = await call("tk_questions", { member: "de" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("more of the name");
  });
  test("the lookup is cached: a second call with the same name asks the server once", async () => {
    const calls = mock(persons());
    await call("tk_questions", { member: "van der plas" });
    await call("tk_questions", { member: "van der plas" });
    expect(calls.filter((c) => entity(new URL(c.url)) === "Persoon")).toHaveLength(1);
  });
  test("a whitespace-only name is refused", () => {
    expect(decodes("tk_questions", { member: "   " })).toBe(false);
  });
});

describe("soft-deleted rows and nested truncation (document tools)", () => {
  test("single-key lookups filter Verwijderd on the root and on expanded collections", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Zaak") return json({ value: [{ Nummer: "2026Z26558" }] });
      if (e === "Document") return json({ value: [{ Id: "d1", Nummer: "2026D61434" }] });
      return undefined;
    });
    await call("tk_case", { zaak: "2026Z26558" });
    await call("tk_document", { document: "2026D61434" });
    for (const c of calls) expect(param(new URL(c.url), "$filter")).toStartWith("Verwijderd eq false and ");
    const caseExpand = param(new URL(calls[0]?.url ?? ""), "$expand");
    for (const nav of ["Kamerstukdossier", "GerelateerdNaar", "VervangenDoor"]) expect(caseExpand).toContain(`${nav}($filter=Verwijderd eq false;`);
    expect(param(new URL(calls[1]?.url ?? ""), "$expand")).toContain("Kamerstukdossier($filter=Verwijderd eq false;");
  });
  test("tk_document: no resource URL without a file", async () => {
    mock(() => json({ value: [{ Id: "d1", Nummer: "2026D61434", ContentType: null }] }));
    const r = (await call("tk_document", { document: "2026D61434" })) as Record<string, unknown>;
    expect(r.resource).toBeNull();
  });
  test("tk_case flags a nested list cut at 250", async () => {
    mock(() => json({ value: [{ Nummer: "2026Z1", Document: [], "Document@odata.nextLink": "https://x" }] }));
    const r = (await call("tk_case", { zaak: "2026Z1" })) as Record<string, unknown>;
    expect(String(r.let_op)).toContain("Document");
  });
});

describe("tk_dossier documents", () => {
  type Docs = { documentenTotaal: number; documentenMeer: number; documenten: { nr: number }[]; let_op?: string };
  /** `n` documents, highest volgnummer first, paged by $top/$skip. */
  function serve(n: number) {
    return mock((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 21501, Toevoeging: "02" }] });
      if (e === "Zaak") return json({ value: [] });
      if (e !== "Document") return undefined;
      const skip = Number(param(url, "$skip")) || 0;
      const top = Number(param(url, "$top")) || 250;
      const value = Array.from({ length: Math.max(0, Math.min(top, n - skip)) }, (_, i) => ({ Nummer: `D${n - skip - i}`, Ondernummer: n - skip - i }));
      const next = skip + value.length < n && value.length === 250 ? `${url.origin}${url.pathname}?$count=true&$skip=${skip + 250}` : undefined;
      return json({ "@odata.count": n, value, ...(next ? { "@odata.nextLink": next } : {}) });
    });
  }

  test("the newest 100 by default, with the total and how many are older", async () => {
    const calls = serve(3530);
    const r = (await call("tk_dossier", { dossier: "21501-02" })) as Docs;
    expect(r.documenten.map((d) => d.nr).slice(0, 2)).toEqual([3530, 3529]);
    expect(r.documenten).toHaveLength(100);
    expect(r).toMatchObject({ documentenTotaal: 3530, documentenMeer: 3430 });
    const docCalls = calls.map((c) => new URL(c.url)).filter((u) => entity(u) === "Document");
    expect(docCalls).toHaveLength(1);
    expect(param(docCalls[0] as URL, "$orderby")).toBe("Ondernummer desc,Datum desc,Id");
  });

  test("offset reaches older ones; the last page has nothing left", async () => {
    serve(120);
    const r = (await call("tk_dossier", { dossier: "21501-02", offset: 100 })) as Docs;
    expect(r.documenten.map((d) => d.nr)).toEqual(Array.from({ length: 20 }, (_, i) => 20 - i));
    expect(r).toMatchObject({ documentenTotaal: 120, documentenMeer: 0 });
  });

  test("all keeps its cap and says when it cut", async () => {
    serve(2100);
    const r = (await call("tk_dossier", { dossier: "21501-02", all: true })) as Docs;
    expect(r.documenten).toHaveLength(2000);
    expect(r.documentenMeer).toBe(100);
    expect(r.let_op).toContain("offset 2000");
    serve(30);
    const small = (await call("tk_dossier", { dossier: "21501-02", all: true })) as Docs;
    expect(small.let_op).toBeUndefined();
  });
});
