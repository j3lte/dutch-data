// Offline: tool handlers against a mocked gegevensmagazijn / SRU, temp CACHE_DIR per test.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ToolInputError, UpstreamError } from "../../../src/errors.ts";
import { runTool } from "../../../src/mcp/tools.ts";
import { LICENTIE } from "../../../src/sources/tk/debatdirect.ts";
import { setPdfJsModule, setPdfJsTimeoutMs, setPdftotextAvailable } from "../../../src/sources/tk/files.ts";
import { source } from "../../../src/sources/tk/index.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, text, useTempConfig } from "../../helpers.ts";
import { call, DOCUMENT_XML, entity, fixture, makeZip, param, tool } from "./tk-helpers.ts";

beforeEach(() => {
  useTempConfig();
  setPdftotextAvailable(undefined);
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

describe("registry", () => {
  test("31 tools, all tk_-prefixed, unique, read-only, described", () => {
    expect(source.tools).toHaveLength(31);
    const names = new Set(source.tools.map((t) => t.name));
    expect(names.size).toBe(source.tools.length);
    for (const t of source.tools) {
      expect(t.name).toMatch(/^tk_[a-z_]+$/);
      expect(t.readOnly).toBe(true);
      expect(t.description.length).toBeGreaterThan(80);
      for (const p of t.positional ?? []) expect(Object.keys(t.inputSchema.shape)).toContain(p);
    }
  });
  test("every input field has a description", () => {
    for (const t of source.tools)
      for (const [k, f] of Object.entries(t.inputSchema.shape)) expect(`${t.name}.${k}: ${(f as { description?: string }).description ?? ""}`).not.toMatch(/: $/);
  });
  test("schemas accept the documented examples", () => {
    const examples: [string, Record<string, unknown>][] = [
      ["tk_members", { party: "SGP" }],
      ["tk_person", { name: "wilders", details: true }],
      ["tk_composition", { date: "2024-03-01", committee: "DiZa" }],
      ["tk_register", { register: "reizen", member: "plas", since: "2026-01-01" }],
      ["tk_motions", { since: "2026-11-01", party: "SGP", query: "stikstof", outcome: "aangenomen", kind: "Amendement" }],
      ["tk_vote", { reference: "37020-XIV nr 87" }],
      ["tk_votes", { date: "2026-12-10", party: "SGP", vote: "Tegen", kind: "Motie", outcome: "aangenomen" }],
      ["tk_voting_behaviour", { party: "PVV", since: "2026-09-01", compareWith: "VVD" }],
      ["tk_agreement_matrix", { since: "2026-09-01", parties: ["PVV", "VVD"], table: true }],
      ["tk_success_rate", { kind: "Amendement", per: "lid" }],
      ["tk_ranking", { kind: "Schriftelijke vragen", per: "fractie", top: 10 }],
      ["tk_fulltext_search", { query: '"vaste lasten" mantelzorg', chamber: "EK", kind: "kamerstuk", subrubriek: "Motie", dossier: "37020-XIV" }],
      ["tk_text", { reference: "kst-37020-XIV-87", maxChars: 5000, offset: 100 }],
      ["tk_transcript", { activity: "2026A05563", speaker: "SGP", query: "mantelzorg" }],
      ["tk_agenda", { since: "2026-12-16", days: 7, committee: "DiZa", kind: "stemming", details: true }],
      ["tk_video", { activity: "2026A00692", speaker: "Keijzer", top: 10 }],
      ["tk_video", { date: "2026-12-16", query: "stikstof" }],
      ["tk_commitments", { status: "Openstaand", overdue: true, ministry: "financi" }],
      ["tk_raw", { path: "Persoon/$count" }],
      ["tk_changes", { since: "2026-12-14T10:00:00Z", entitySets: ["Zaak"] }],
    ];
    for (const [name, input] of examples) expect(tool(name).inputSchema.safeParse(input).success).toBe(true);
    expect(tool("tk_votes").inputSchema.safeParse({ date: "10-12-2026" }).success).toBe(false);
    expect(tool("tk_raw").inputSchema.safeParse({ path: "../../etc" }).success).toBe(false);
    expect(tool("tk_raw").inputSchema.safeParse({ path: "Zaak?$top=1" }).success).toBe(false);
  });
});

describe("people", () => {
  test("tk_members: uniform rows, server-side fractie filter, cached", async () => {
    const calls = mockFetch((url) =>
      entity(url) === "Persoon"
        ? json({
            value: [
              {
                Id: "p1",
                Roepnaam: "Chris",
                Tussenvoegsel: null,
                Achternaam: "Stoffer",
                Geslacht: "man",
                Geboortedatum: "1974-09-19",
                Woonplaats: "Elspeet",
                FractieZetelPersoon: [{ Functie: "Fractievoorzitter", FractieZetel: { Id: "z", Fractie: { Afkorting: "SGP" } } }],
              },
              { Id: "p2", Roepnaam: "André", Achternaam: "Flach", FractieZetelPersoon: [] },
            ],
          })
        : undefined,
    );
    const rows = (await call("tk_members", { party: "SGP" })) as Record<string, unknown>[];
    expect(rows[0]).toEqual({ id: "p1", naam: "Chris Stoffer", fractie: "SGP", functie: "Fractievoorzitter", geslacht: "man", geboortedatum: "1974-09-19", woonplaats: "Elspeet" });
    expect(Object.keys(rows[1] ?? {})).toEqual(Object.keys(rows[0] ?? {}));
    expect(rows[1]?.fractie).toBeNull();
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("z/FractieZetel/Fractie/Afkorting eq 'SGP'");
    expect(calls[0]?.headers.accept).toBe("application/json;odata.metadata=none");
    await call("tk_members", { party: "SGP" });
    expect(calls).toHaveLength(1); // second call served from the cache
  });

  test("tk_members: unknown fractie → ToolInputError", async () => {
    mockFetch(() => json({ value: [] }));
    await expect(call("tk_members", { party: "sgp" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_person details: profile shape, not found → ToolInputError", async () => {
    mockFetch((url) =>
      entity(url) === "Persoon" && param(url, "$filter").includes("plas")
        ? json({
            value: [
              {
                Id: "b41",
                Roepnaam: "Caroline",
                Tussenvoegsel: "van der",
                Achternaam: "Plas",
                Functie: "Tweede Kamerlid",
                Geboortedatum: "1967-06-06",
                Geboorteplaats: "Cuijk",
                FractieZetelPersoon: [{ Functie: "Lid", Van: "2026-02-24T00:00:00+01:00", TotEnMet: null, FractieZetel: { Fractie: { Afkorting: "BBB" } } }],
                CommissieZetelVastPersoon: [{ Functie: "Lid", CommissieZetel: { Commissie: { NaamNL: "Vaste commissie voor Justitie en Veiligheid" } } }],
                PersoonContactinformatie: [{ Soort: "E-mail", Waarde: "x@tweedekamer.nl" }],
                "PersoonReis@odata.nextLink": "https://example.invalid",
              },
            ],
          })
        : json({ value: [] }),
    );
    const p = (await call("tk_person", { name: "van der plas", details: true })) as Record<string, unknown>;
    expect(p.naam).toBe("Caroline van der Plas");
    expect(p.geboren).toBe("1967-06-06, Cuijk");
    expect(p.fracties).toEqual([{ fractie: "BBB", functie: "Lid", van: "2026-02-24", tot: null }]);
    expect(p.contact).toEqual([{ Soort: "E-mail", Waarde: "x@tweedekamer.nl" }]);
    expect(p.foto).toContain("/Persoon/b41/resource");
    expect(p.let_op).toBeUndefined();
    await expect(call("tk_person", { name: "nobody" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_composition: seats per fractie on a date, sorted", async () => {
    mockFetch((url) => {
      if (entity(url) !== "FractieZetelPersoon") return undefined;
      expect(param(url, "$filter")).toContain("Van lt 2024-03-02T00:00:00+01:00");
      expect(param(url, "$filter")).toContain("TotEnMet ge 2024-03-01T00:00:00+01:00");
      const zetel = (af: string, naam: string, functie = "Lid") => ({ Functie: functie, Persoon: { Roepnaam: naam, Achternaam: af }, FractieZetel: { Fractie: { Afkorting: af, NaamNL: af } } });
      return json({ value: [zetel("SGP", "Chris", "Fractievoorzitter"), zetel("PVV", "Geert", "Fractievoorzitter"), zetel("PVV", "Fleur")] });
    });
    const r = (await call("tk_composition", { date: "2024-03-01" })) as { zetels: number; fracties: Record<string, unknown>[] };
    expect(r.zetels).toBe(3);
    expect(r.fracties).toEqual([
      { fractie: "PVV", naam: "PVV", zetels: 2, voorzitter: "Geert PVV" },
      { fractie: "SGP", naam: "SGP", zetels: 1, voorzitter: "Chris SGP" },
    ]);
  });

  test("tk_committees: members labelled with fractie from the parallel member map", async () => {
    const calls = mockFetch((url) => {
      if (entity(url) === "Persoon") return json({ value: [{ Id: "p1", FractieZetelPersoon: [{ FractieZetel: { Fractie: { Afkorting: "SGP" } } }] }] });
      if (entity(url) === "Commissie")
        return json({
          value: [
            {
              Id: "c1",
              Afkorting: "DiZa",
              NaamNL: "Vaste commissie voor Digitale Zaken",
              Soort: "x",
              CommissieZetel: [
                {
                  Gewicht: 1,
                  CommissieZetelVastPersoon: [{ Functie: "Voorzitter", Persoon: { Id: "p1", Roepnaam: "Chris", Achternaam: "Stoffer" } }],
                  CommissieZetelVervangerPersoon: [{ Functie: "Lid", Persoon: { Id: "p9", Roepnaam: "Oud", Achternaam: "Lid" } }],
                },
              ],
            },
          ],
        });
      return undefined;
    });
    const r = (await call("tk_committees", { committee: "DiZa" })) as Record<string, unknown>[];
    expect(r[0]?.leden).toEqual([{ naam: "Chris Stoffer", fractie: "SGP", functie: "Voorzitter" }]);
    expect(r[0]?.plaatsvervangers).toEqual([{ naam: "Oud Lid", fractie: null, functie: "Lid" }]);
    expect(calls).toHaveLength(2);
  });
});

const ZAAK = {
  Id: "z1",
  Nummer: "2026Z26558",
  Soort: "Motie",
  Onderwerp: "Motie over stikstof",
  GestartOp: "2026-11-26T00:00:00+01:00",
  ZaakActor: [{ ActorNaam: "T. ten Hove", ActorFractie: "Groep Markuszower", Relatie: "Indiener" }],
  Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
  Document: [{ DocumentNummer: "2026D61434", Soort: "Motie", Volgnummer: 87 }],
  Besluit: [
    {
      Id: "b1",
      BesluitSoort: "Stemmen - verworpen",
      StemmingsSoort: "Met handopsteken",
      Stemming: [
        { Soort: "Voor", ActorFractie: "PVV", FractieGrootte: 19 },
        { Soort: "Tegen", ActorFractie: "D66", FractieGrootte: 26 },
      ],
    },
  ],
};

describe("votes", () => {
  test("tk_motions: totaal/getoond and summaries; filters go to the server", async () => {
    const calls = mockFetch((url) => (entity(url) === "Zaak" ? json({ "@odata.count": 321, value: [ZAAK] }) : undefined));
    const r = (await call("tk_motions", { query: "Stikstof", outcome: "verworpen", party: "PVV", top: 1 })) as { totaal: number; getoond: number; items: { kamerstuk: string }[] };
    expect(r.totaal).toBe(321);
    expect(r.getoond).toBe(1);
    expect(r.items[0]?.kamerstuk).toBe("37020-XIV nr. 87");
    const f = decodeURIComponent(calls[0]?.url ?? "");
    expect(f).toContain("contains(tolower(Onderwerp),'stikstof')");
    expect(f).toContain("b/BesluitSoort eq 'Stemmen - verworpen'");
    expect(f).toContain("$top=2"); // top + 1: the extra row tells a cut list
  });

  test("tk_vote: per-member detail; unknown reference → ToolInputError; not found → ToolInputError", async () => {
    mockFetch((url) => (entity(url) === "Zaak" && param(url, "$filter").includes("2026Z26558") ? json({ value: [ZAAK] }) : json({ value: [] })));
    const r = (await call("tk_vote", { reference: "2026z26558" })) as { stemmingen: { voor: number; leden: unknown }[] }[];
    expect(r[0]?.stemmingen[0]?.voor).toBe(19);
    expect(r[0]?.stemmingen[0]?.leden).toBeNull();
    await expect(call("tk_vote", { reference: "stikstofmotie" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_vote", { reference: "2026Z99999" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_votes: last vote day by default, party column, counts", async () => {
    const calls = mockFetch((url) => {
      if (entity(url) === "Activiteit") return json({ value: [{ Datum: "2026-12-15T00:00:00+01:00" }] });
      if (entity(url) === "Besluit")
        return json({
          value: [
            { ...ZAAK.Besluit[0], Zaak: [{ Nummer: "2026Z2", Soort: "Motie", Onderwerp: "B" }] },
            { BesluitSoort: "Stemmen - aangenomen", StemmingsSoort: "Hoofdelijk", Stemming: [], Zaak: [{ Nummer: "2026Z1", Soort: "Amendement", Onderwerp: "A" }] },
          ],
        });
      return undefined;
    });
    const r = (await call("tk_votes", { party: "PVV" })) as Record<string, unknown> & { items: Record<string, unknown>[] };
    expect(r.van).toBe("2026-12-15");
    expect(r.tot).toBe("2026-12-15");
    expect(r.besluiten).toBe(2);
    expect(r.perUitslag).toEqual({ verworpen: 1, aangenomen: 1 });
    expect(r.perSoort).toEqual({ Motie: 1, Amendement: 1 });
    expect(r.items.map((i) => i.zaak)).toEqual(["2026Z1", "2026Z2"]);
    expect(r.items[1]?.PVV).toBe("Voor");
    expect(r.items[0]?.PVV).toBeNull();
    expect(r.items[0]?.stemmingsSoort).toBe("Hoofdelijk");
    expect(Object.keys(r.items[0] ?? {})).toEqual(Object.keys(r.items[1] ?? {}));
    expect(r.let_op).toBeUndefined();
    expect(decodeURIComponent(calls[1]?.url ?? "")).toContain("Agendapunt/Activiteit/Datum lt 2026-12-16T00:00:00+01:00");
  });

  test("tk_votes: vote without party → ToolInputError", async () => {
    mockFetch(() => undefined);
    await expect(call("tk_votes", { vote: "Tegen" })).rejects.toThrow(/vote needs party/);
  });

  test("tk_voting_behaviour: counts + $it agreement + hoofdelijk majorities", async () => {
    const calls = mockFetch((url) => {
      if (entity(url) === "Stemming" && param(url, "$apply")) return json({ value: [{ Soort: "Voor", n: 10 }, { Soort: "Tegen", n: 5 }] });
      if (entity(url) === "Stemming") return json({ "@odata.count": param(url, "$filter").includes("$it/Soort") ? 8 : 12, value: [] });
      if (entity(url) === "Besluit")
        return json({
          value: [
            {
              Id: "h",
              BesluitSoort: "Stemmen - aangenomen",
              Stemming: [
                { ActorFractie: "PVV", Soort: "Voor" },
                { ActorFractie: "VVD", Soort: "Voor" },
              ],
            },
          ],
        });
      return undefined;
    });
    const r = (await call("tk_voting_behaviour", { party: "PVV", since: "2026-09-01", compareWith: "VVD" })) as Record<string, unknown>;
    expect(r.stemmen).toEqual({ Voor: 11, Tegen: 5 });
    expect(r.vergelijk).toEqual({ met: "VVD", gezamenlijkeStemmingen: 13, gelijk: 9, percentageGelijk: 69.2 });
    expect(calls).toHaveLength(4);
  });

  test("tk_agreement_matrix: chunked handopsteken + hoofdelijk, nested and table output", async () => {
    mockFetch((url) => {
      if (entity(url) !== "Besluit") return undefined;
      if (param(url, "$filter").includes("Hoofdelijk"))
        return json({ value: [{ BesluitSoort: "Stemmen - aangenomen", Stemming: [{ ActorFractie: "PVV", Soort: "Voor" }, { ActorFractie: "SGP", Soort: "Voor" }] }] });
      // one handopsteken besluit per chunk
      return json({ value: [{ BesluitSoort: "Stemmen - verworpen", Stemming: [{ ActorFractie: "PVV", Soort: "Voor" }, { ActorFractie: "SGP", Soort: "Tegen" }] }] });
    });
    const r = (await call("tk_agreement_matrix", { since: "2026-12-01", until: "2026-12-06" })) as Record<string, unknown>;
    expect(r.stemmingen).toBe(7); // 6 one-day chunks + 1 hoofdelijk
    expect(r.overeenstemming).toEqual({ PVV: { SGP: 14.3 }, SGP: { PVV: 14.3 } });
    expect(r.metUitslagMee).toEqual({ PVV: 14.3, SGP: 100 });
    const t = (await call("tk_agreement_matrix", { since: "2026-12-01", until: "2026-12-06", table: true, handRaiseOnly: true })) as { tabel: unknown[]; hoofdelijk: string };
    expect(t.hoofdelijk).toBe("uitgesloten");
    expect(t.tabel).toEqual([
      { fractie: "PVV", metUitslagMee: 0, n: 6, PVV: 100, SGP: 0 },
      { fractie: "SGP", metUitslagMee: 100, n: 6, PVV: 0, SGP: 100 },
    ]);
  });

  test("tk_success_rate: three aggregates joined", async () => {
    mockFetch((url) => {
      const apply = param(url, "$apply");
      if (!apply) return undefined;
      if (apply.includes("aangenomen")) return json({ value: [{ ActorFractie: "SGP", n: 3 }] });
      if (apply.includes("verworpen")) return json({ value: [{ ActorFractie: "SGP", n: 1 }] });
      return json({ value: [{ ActorFractie: "SGP", n: 5 }] });
    });
    const r = (await call("tk_success_rate", { since: "2026-01-01" })) as { items: unknown[] };
    expect(r.items).toEqual([{ fractie: "SGP", ingediend: 5, aangenomen: 3, verworpen: 1, pctAangenomen: 75 }]);
  });
});

describe("documents", () => {
  const motieDoc = {
    Id: "d1",
    DocumentNummer: "2026D61434",
    Soort: "Motie",
    Onderwerp: "Motie van het lid Ten Hove c.s.",
    Datum: "2026-11-26T00:00:00+01:00",
    Volgnummer: 87,
    ContentType: "application/pdf",
    Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
    HuidigeDocumentVersie: { Id: "v1", DocumentPublicatie: [{ Id: "pub1", DocumentType: "Xml", Identifier: "kst-37020-XIV-87" }] },
    BijlageDocument: [],
  };

  test("tk_text: publication XML with motie clauses, cut at maxChars, cached", async () => {
    const calls = mockFetch((url) => {
      if (entity(url) === "Document") return json({ value: [motieDoc] });
      if (entity(url) === "DocumentPublicatie/pub1/resource") return text(fixture("motie-kst-37020-XIV-87.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 200 })) as Record<string, unknown> & { motie: { dictum: string[]; indieners: string[] } };
    expect(r.document).toBe("2026D61434");
    expect(r.kamerstuk).toBe("37020-XIV nr. 87");
    expect(r.bron).toBe("publicatie-xml (kst-37020-XIV-87)");
    expect(r.motie.dictum[0]).toStartWith("verzoekt de regering");
    expect(r.motie.indieners).toEqual(["Ten Hove", "Keijzer", "Van der Plas"]);
    expect(r.afgekapt).toBe(true);
    expect(r.volgende).toBe(200);
    expect((r.tekst as string).length).toBe(200);
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("Volgnummer eq 87 and Kamerstukdossier/any(k: k/Nummer eq 37020 and k/Toevoeging eq 'XIV')");
    const again = (await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 200, offset: 200 })) as Record<string, unknown>;
    expect(again.vanaf).toBe(200);
    expect(calls.filter((c) => c.url.includes("/resource"))).toHaveLength(1);
  });

  test("tk_text: PDF without pdftotext is read by the built-in pdf.js reader", async () => {
    setPdftotextAvailable(false);
    const pdf = readFileSync(join(import.meta.dirname, "../../fixtures/tk/motie.pdf"));
    mockFetch((url) => {
      if (url.pathname.endsWith("/resource")) return new Response(pdf, { headers: { "content-type": "application/pdf" } });
      return entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined;
    });
    const r = (await call("tk_text", { reference: "2026D61434" })) as Record<string, unknown>;
    expect(r.bron).toBe("pdf");
    expect(r.tekst).toBe("Motie van het lid Ten Hove\nverzoekt de regering de PDF-lezer te testen");
  });

  test("tk_text: a PDF without a text layer (scan) returns a message and the URL", async () => {
    setPdftotextAvailable(false);
    setPdfJsModule({ pdfTextJs: async () => "  \n" });
    mockFetch((url) => {
      if (url.pathname.endsWith("/resource")) return new Response(new Uint8Array([37, 80, 68, 70]));
      return entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined;
    });
    const r = (await call("tk_text", { reference: "2026D61434" })) as Record<string, unknown>;
    setPdfJsModule(undefined);
    expect(r.tekst).toBeNull();
    expect(String(r.melding)).toContain("no text layer");
    expect(r.url).toBe("https://gegevensmagazijn.tweedekamer.nl/OData/v4/2.0/Document/d1/resource");
  });

  test("tk_text: no pdftotext and no built-in reader returns metadata, a message and the URL", async () => {
    setPdftotextAvailable(false);
    setPdfJsModule(null);
    const calls = mockFetch((url) => (entity(url) === "Document" ? json({ value: [{ ...motieDoc, Soort: "Brief regering", HuidigeDocumentVersie: null }] }) : undefined));
    const r = (await call("tk_text", { reference: "2026D61434" })) as Record<string, unknown>;
    setPdfJsModule(undefined);
    expect(r.tekst).toBeNull();
    expect(r.bron).toBe("pdf");
    expect(r.url).toBe("https://gegevensmagazijn.tweedekamer.nl/OData/v4/2.0/Document/d1/resource");
    expect(String(r.melding)).toContain("pdftotext");
    expect(calls).toHaveLength(1); // no download without a reader
  });

  test("tk_text: unparseable reference and missing document → ToolInputError", async () => {
    mockFetch(() => json({ value: [] }));
    await expect(call("tk_text", { reference: "de motie over stikstof" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_text", { reference: "2026D00001" })).rejects.toThrow(/no document found/);
  });

  test("tk_attachments: DOCX text through the zip reader, failures per bijlage", async () => {
    setPdftotextAvailable(false);
    const docx = makeZip({ "word/document.xml": DOCUMENT_XML });
    mockFetch((url) => {
      if (entity(url) === "Document")
        return json({
          value: [
            {
              ...motieDoc,
              Soort: "Brief regering",
              BijlageDocument: [
                { Id: "b1", DocumentNummer: "2026D2", Onderwerp: "Beslisnota", ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ContentLength: 2048 },
                { Id: "b2", DocumentNummer: "2026D3", Onderwerp: "Rapport", ContentType: "application/pdf", ContentLength: 4096 },
              ],
            },
          ],
        });
      if (entity(url) === "Document/b1/resource") return new Response(docx, { headers: { "content-type": "application/octet-stream" } });
      return undefined;
    });
    const r = (await call("tk_attachments", { reference: "2026D61434", includeText: true })) as { aantal: number; bijlagen: Record<string, unknown>[] };
    expect(r.aantal).toBe(2);
    expect(r.bijlagen[0]).toEqual({ document: "2026D2", onderwerp: "Beslisnota", type: expect.stringContaining("wordprocessingml"), kb: 2, bron: "docx", tekens: 41, tekst: "Beslisnota\nBedrag: € 10 & meer\nRegel\ntwee", fout: null });
    expect(r.bijlagen[1]?.tekst).toBeNull();
    expect(String(r.bijlagen[1]?.fout)).toContain("Document/b2/resource");
    expect(Object.keys(r.bijlagen[1] ?? {})).toEqual(Object.keys(r.bijlagen[0] ?? {}));
  });

  test("tk_fulltext_search: SRU query and parsed items; diagnostics → ToolInputError", async () => {
    const calls = mockFetch((url) => (url.hostname === "repository.overheid.nl" ? text(fixture("sru-sample.xml"), 200, "application/xml") : undefined));
    const r = (await call("tk_fulltext_search", { query: "abonnementstarief", kind: "kamerstuk", top: 2 })) as { totaal: number; items: Record<string, unknown>[] };
    expect(r.totaal).toBe(1);
    expect(r.items[0]?.lezen).toBe("36713 nr 8");
    expect(r.items[0]?.xml).toBeUndefined();
    const q = new URL(calls[0]?.url ?? "").searchParams.get("query") ?? "";
    expect(q).toContain('cql.textAndIndexes="abonnementstarief"');
    expect(q).toContain('w.publicatienaam=="Kamerstuk"');
    expect(new URL(calls[0]?.url ?? "").searchParams.get("maximumRecords")).toBe("2");
    restoreFetch();
    mockFetch(() => text(fixture("sru-diagnostic.xml"), 200, "application/xml"));
    await expect(call("tk_fulltext_search", { query: "((" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_fulltext_search", {})).rejects.toThrow(/query or a dossier/);
  });

  test("tk_text: publication id via SRU lookup", async () => {
    mockFetch((url) => {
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
    mockFetch((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 37097, Toevoeging: null, Titel: "Rookverbod" }] });
      if (e === "Document") return json({ value: [{ DocumentNummer: "2026D1", Volgnummer: 2, Soort: "Voorstel van wet", Onderwerp: "Voorstel", Datum: "2026-12-14T00:00:00+01:00" }] });
      if (e === "Zaak")
        return json({
          value: [
            { Nummer: "2026Z1", Soort: "Wetgeving", Onderwerp: "Wet", GestartOp: "2026-12-14T00:00:00+01:00", Afgedaan: false, Besluit: [] },
            { Nummer: "2026Z2", Soort: "Motie", Besluit: [{ BesluitSoort: "Stemmen - aangenomen" }] },
            { Nummer: "2026Z3", Soort: "Motie", Besluit: [] },
          ],
        });
      return undefined;
    });
    const r = (await call("tk_dossier", { dossier: "37097" })) as Record<string, unknown>;
    expect(r.wetsvoorstellen).toEqual([{ nummer: "2026Z1", soort: "Wetgeving", onderwerp: "Wet", gestart: "2026-12-14", uitslag: null, uitslagDatum: null, afgedaan: false }]);
    expect(r.moties).toEqual({ totaal: 2, aangenomen: 1, "geen stemming": 1 });
    expect(r.amendementen).toBeUndefined();
    expect(r.documenten).toEqual([{ nr: 2, soort: "Voorstel van wet", onderwerp: "Voorstel", datum: "2026-12-14", document: "2026D1" }]);
    await expect(call("tk_dossier", { dossier: "motie" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_questions: answered / open / uitstel, uniform rows", async () => {
    mockFetch((url) =>
      entity(url) === "Zaak"
        ? json({
            "@odata.count": 2,
            value: [
              {
                Nummer: "2026Z1",
                Onderwerp: "Vraag",
                GestartOp: "2026-12-01T00:00:00+01:00",
                ZaakActor: [
                  { ActorNaam: "A", ActorFractie: "SGP", Relatie: "Indiener" },
                  { ActorNaam: "M", Functie: "minister van Financiën", Relatie: "Gericht aan" },
                ],
                Document: [{ Soort: "Antwoord schriftelijke vragen", Datum: "2026-12-10T00:00:00+01:00" }],
              },
              { Nummer: "2026Z2", Onderwerp: "Open", GestartOp: "2026-12-01T00:00:00+01:00", ZaakActor: [], Document: [{ Soort: "Mededeling (uitstel antwoord)" }] },
            ],
          })
        : undefined,
    );
    const r = (await call("tk_questions", { open: false })) as { items: Record<string, unknown>[] };
    expect(r.items[0]).toMatchObject({ indiener: "A (SGP)", gerichtAan: "minister van Financiën", beantwoord: "2026-12-10", uitstelMededeling: false, dagenOpen: null });
    expect(r.items[1]?.beantwoord).toBe(false);
    expect(r.items[1]?.uitstelMededeling).toBe(true);
    expect(typeof r.items[1]?.dagenOpen).toBe("number");
    expect(Object.keys(r.items[1] ?? {})).toEqual(Object.keys(r.items[0] ?? {}));
  });
});

describe("agenda and transcripts", () => {
  test("tk_transcript: one activiteit out of the day's verslag, speaker filter, budget", async () => {
    const calls = mockFetch((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            { Id: "vg", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }] },
          ],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_transcript", { activity: "2026a09195", speaker: "JA21", maxChars: 150 })) as Record<string, unknown> & { speeches: Record<string, unknown>[] };
    expect(r.activiteit).toBe("2026A09195");
    expect(r.verslag).toBe("Tussenpublicatie/Ongecorrigeerd");
    expect(r.bijdragen as number).toBeGreaterThan(0);
    expect(r.getoond).toBe(r.speeches.length);
    expect(r.speeches.length).toBeLessThan(r.bijdragen as number);
    expect(r.afgekapt).toBe(true);
    let chars = 0;
    for (const s of r.speeches) {
      expect(s.fractie).toBe("JA21");
      // without video the output keeps its fields: no begin/eind
      expect(Object.keys(s).sort()).toEqual(["fractie", "functie", "spreker", "tekst", "tijd", "voorzitter"]);
      chars += String(s.tekst).length;
    }
    expect(chars).toBeLessThanOrEqual(150 + 4); // budget plus the " […]" marker
    expect(String(r.speeches.at(-1)?.tekst)).toEndWith("[…]");
    expect(Object.keys(r.woordenPerSpreker as object).length).toBeGreaterThan(0);
    // second time: parsed verslag from the cache, no resource download
    await call("tk_transcript", { activity: "2026A09195" });
    expect(calls.filter((c) => c.url.includes("/resource"))).toHaveLength(1);
  });

  test("tk_transcript: unknown activiteit and bad reference → ToolInputError", async () => {
    mockFetch(() => json({ value: [] }));
    await expect(call("tk_transcript", { activity: "2026A00001" })).rejects.toThrow(/not found/);
    await expect(call("tk_transcript", { activity: "debat over x" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_agenda: uniform rows, limit max(top, 100)", async () => {
    const calls = mockFetch((url) =>
      entity(url) === "Activiteit"
        ? json({
            "@odata.count": 2,
            value: [
              { Nummer: "2026A1", Soort: "Commissiedebat", Onderwerp: "X", Datum: "2026-12-17T00:00:00+01:00", Aanvangstijd: "2026-12-17T10:00:00+01:00", Eindtijd: "2026-12-17T12:00:00+01:00", Status: "Gepland", Besloten: false, Voortouwafkorting: "DiZa" },
              { Nummer: "2026A2", Soort: "Procedurevergadering", Onderwerp: "Y", Datum: "2026-12-17T00:00:00+01:00", Aanvangstijd: null, Status: "Verplaatst", Voortouwafkorting: "DiZa" },
            ],
          })
        : undefined,
    );
    const r = (await call("tk_agenda", { since: "2026-12-17", committee: "DiZa" })) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.tijd).toBe("10:00–12:00");
    expect(r.items[1]?.tijd).toBeNull();
    expect(Object.keys(r.items[1] ?? {})).toEqual(Object.keys(r.items[0] ?? {}));
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("101"); // limit 100, plus one row to detect a cut
  });

  test("tk_commitments: no-date sentinel becomes null", async () => {
    mockFetch(() =>
      json({ "@odata.count": 1, value: [{ Nummer: "TZ1", Aanmaakdatum: "2026-01-01T00:00:00+01:00", DatumNakoming: "0001-01-01T00:00:00Z", Activiteit: [], KamerbriefNakoming: [] }] }),
    );
    const r = (await call("tk_commitments", {})) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.DatumNakoming).toBeNull();
    expect(r.items[0]?.nakoming).toBeNull();
  });
});

describe("generic and errors", () => {
  test("tk_raw: collection with count, $count path, resource refused", async () => {
    mockFetch((url) => {
      if (url.pathname.endsWith("/$count")) return text("4484");
      return json({ "@odata.count": 2, value: [{ Nummer: "a", "@odata.id": "x" }, { Nummer: "b" }] });
    });
    expect(await call("tk_raw", { path: "Zaak", select: "Nummer", count: true })).toEqual({ count: 2, rows: [{ Nummer: "a" }, { Nummer: "b" }], afgekapt: false });
    expect(await call("tk_raw", { path: "Persoon/$count" })).toBe(4484);
    await expect(call("tk_raw", { path: "Document/5273fd25-9818-4ab2-a0de-b5780250b094/resource" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("OData 400 → ToolInputError with the server message", async () => {
    mockFetch(() => json({ error: { code: "", message: "Could not find a property named 'Foo'." } }, 400));
    await expect(call("tk_count", { entitySet: "Zaak", filter: "Foo eq 1" })).rejects.toThrow(/Could not find a property named 'Foo'/);
  });

  test("upstream 500 → UpstreamError → isError result", async () => {
    const calls = mockFetch(() => new Response("boom", { status: 500 }));
    await expect(call("tk_count", { entitySet: "Zaak" })).rejects.toBeInstanceOf(UpstreamError);
    expect(calls.length).toBe(4); // first attempt + 3 retries
    const res = await runTool(tool("tk_parties"), {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("tk upstream error (HTTP 500)");
  });

  test("tk_changes: one count per entity set, in parallel", async () => {
    const calls = mockFetch((url) => json({ "@odata.count": entity(url) === "Zaak" ? 7 : 3, value: [] }));
    expect(await call("tk_changes", { since: "2026-12-14", entitySets: ["Zaak", "Document"] })).toEqual({ Zaak: 7, Document: 3 });
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("ApiGewijzigdOp gt 2026-12-14T00:00:00+01:00");
  });

  test("tk_group_by: $apply with orderby/top outside", async () => {
    const calls = mockFetch(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    expect(await call("tk_group_by", { entitySet: "Zaak", properties: "Soort", top: 3 })).toEqual({ groepen: 1, afgekapt: false, rows: [{ Soort: "Motie", n: 5 }] });
    const u = new URL(calls[0]?.url ?? "");
    expect(param(u, "$apply")).toBe("groupby((Soort),aggregate($count as n))");
    expect(param(u, "$orderby")).toBe("n desc");
    expect(param(u, "$top")).toBe("3");
  });
});

// ---------- regressions from the tk review ----------

/** Seat rows as the server would filter them on Van lt A and (TotEnMet eq null or TotEnMet ge B). */
function seatedRoute(rows: { Van: string; TotEnMet: string | null; fractie: string; naam: string }[]) {
  return (url: URL): Response | undefined => {
    if (entity(url) !== "FractieZetelPersoon") return undefined;
    const f = param(url, "$filter");
    const van = /Van lt (\S+)/.exec(f)?.[1];
    const tot = /TotEnMet ge (\S+)\)/.exec(f)?.[1];
    if (!van || !tot) throw new Error(`unexpected seat filter ${f}`);
    const value = rows
      .filter((r) => Date.parse(r.Van) < Date.parse(van) && (r.TotEnMet === null || Date.parse(r.TotEnMet) >= Date.parse(tot)))
      .map((r) => ({ Functie: "Lid", Persoon: { Achternaam: r.naam }, FractieZetel: { Fractie: { Afkorting: r.fractie, NaamNL: r.fractie } } }));
    return json({ value });
  };
}

describe("tk_composition at a term boundary", () => {
  // the 2021 Kamer sat up to and including 2023-12-05; the 2023 Kamer from 2023-12-06
  const rows = [
    { Van: "2021-03-31T00:00:00+02:00", TotEnMet: "2023-12-05T00:00:00+01:00", fractie: "VVD", naam: "Oud" },
    { Van: "2023-12-06T00:00:00+01:00", TotEnMet: null, fractie: "PVV", naam: "Nieuw" },
  ];
  test.each([
    ["2023-12-05", "VVD"],
    ["2023-12-06", "PVV"],
  ])("%s → %s", async (date, fractie) => {
    mockFetch(seatedRoute(rows));
    const r = (await call("tk_composition", { date })) as { zetels: number; fracties: { fractie: string }[] };
    expect(r.zetels).toBe(1);
    expect(r.fracties.map((x) => x.fractie)).toEqual([fractie]);
  });
  test("committee path uses the same boundary", async () => {
    const calls = mockFetch((url) => {
      if (entity(url) === "FractieZetelPersoon") return json({ value: [] });
      if (entity(url) === "CommissieZetelVastPersoon") return json({ value: [{ Functie: "Lid", Persoon: { Achternaam: "X" }, CommissieZetel: { Commissie: { NaamNL: "DiZa" } } }] });
      return undefined;
    });
    await call("tk_composition", { date: "2023-12-05", committee: "DiZa" });
    const f = decodeURIComponent(calls.find((c) => c.url.includes("CommissieZetelVastPersoon"))?.url ?? "");
    expect(f).toContain("Van lt 2023-12-06T00:00:00+01:00 and (TotEnMet eq null or TotEnMet ge 2023-12-05T00:00:00+01:00)");
  });
  test("an impossible date is refused by the schema", () => {
    expect(tool("tk_composition").inputSchema.safeParse({ date: "2026-02-30" }).success).toBe(false);
    expect(tool("tk_votes").inputSchema.safeParse({ date: "2026-02-30" }).success).toBe(false);
  });
});

/** Hoofdelijk: JA21's first row is Tegen but its majority is Voor; PVV splits 1–1; SGP has one member absent. */
const HOOFDELIJK_JA21_VOOR = {
  BesluitSoort: "Stemmen - aangenomen",
  StemmingsSoort: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z10", Soort: "Wetgeving", Onderwerp: "Wet" }],
  Stemming: [
    { Soort: "Tegen", ActorFractie: "JA21" },
    { Soort: "Voor", ActorFractie: "JA21" },
    { Soort: "Voor", ActorFractie: "JA21" },
    { Soort: "Voor", ActorFractie: "PVV" },
    { Soort: "Tegen", ActorFractie: "PVV" },
  ],
};
/** Hoofdelijk where one JA21 member voted Voor but the fractie's majority was Tegen: the server lambda matches it. */
const HOOFDELIJK_JA21_TEGEN = {
  BesluitSoort: "Stemmen - verworpen",
  StemmingsSoort: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z11", Soort: "Amendement", Onderwerp: "Am" }],
  Stemming: [
    { Soort: "Voor", ActorFractie: "JA21" },
    { Soort: "Tegen", ActorFractie: "JA21" },
    { Soort: "Tegen", ActorFractie: "JA21" },
  ],
};

describe("tk_votes: hoofdelijk, caps, until, top", () => {
  function route(besluiten: unknown[], countN = 0) {
    return (url: URL): Response | undefined => {
      if (entity(url) === "Activiteit") return json({ value: [{ Datum: "2026-06-02T00:00:00+02:00" }] });
      if (entity(url) !== "Besluit") return undefined;
      if (param(url, "$top") === "0") return json({ "@odata.count": countN, value: [] });
      return json({ value: besluiten });
    };
  }
  test("party column = fractie majority, not the first member row; vote filter applied to hoofdelijk rows", async () => {
    mockFetch(route([HOOFDELIJK_JA21_VOOR, HOOFDELIJK_JA21_TEGEN]));
    const all = (await call("tk_votes", { date: "2026-06-02", party: "JA21" })) as { items: Record<string, unknown>[] };
    expect(all.items.map((i) => [i.zaak, i.JA21])).toEqual([
      ["2026Z10", "Voor"],
      ["2026Z11", "Tegen"],
    ]);
    const pvv = (await call("tk_votes", { date: "2026-06-02", party: "PVV" })) as { items: Record<string, unknown>[] };
    expect(pvv.items[0]?.PVV).toBe("verdeeld");
    const voor = (await call("tk_votes", { date: "2026-06-02", party: "JA21", vote: "Voor" })) as { besluiten: number; items: Record<string, unknown>[] };
    expect(voor.items.map((i) => i.zaak)).toEqual(["2026Z10"]);
    expect(voor.besluiten).toBe(1);
    const tegen = (await call("tk_votes", { date: "2026-06-02", party: "JA21", vote: "Tegen" })) as { items: Record<string, unknown>[] };
    expect(tegen.items.map((i) => i.zaak)).toEqual(["2026Z11"]);
  });
  test("too many besluiten → ToolInputError before downloading them", async () => {
    const calls = mockFetch(route([], 6000));
    await expect(call("tk_votes", { since: "2025-01-01", until: "2026-06-30" })).rejects.toThrow(/6000 besluiten/);
    expect(calls).toHaveLength(1); // only the count
    expect(param(new URL(calls[0]?.url ?? ""), "$count")).toBe("true");
  });
  test("only until: the last vote day on or before it", async () => {
    const calls = mockFetch(route([HOOFDELIJK_JA21_VOOR]));
    const r = (await call("tk_votes", { until: "2026-06-05" })) as Record<string, unknown>;
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("Datum lt 2026-06-06T00:00:00+02:00");
    expect(r.van).toBe("2026-06-02");
    expect(r.tot).toBe("2026-06-02");
  });
  test("top below 100 is honoured", async () => {
    mockFetch(route([HOOFDELIJK_JA21_VOOR, HOOFDELIJK_JA21_TEGEN]));
    const r = (await call("tk_votes", { date: "2026-06-02", top: 1 })) as Record<string, unknown> & { items: unknown[] };
    expect(r.getoond).toBe(1);
    expect(r.besluiten).toBe(2);
    expect(String(r.let_op)).toContain("afgekapt");
  });
  test("outcome accepts the postponement values", () => {
    for (const outcome of ["uitstellen", "aangehouden (al tijdens debat)", "aangenomen"])
      expect(tool("tk_votes").inputSchema.safeParse({ outcome }).success).toBe(true);
  });
});

describe("tk_vote: hoofdelijk tally per fractie", () => {
  test("verdeeld, afwezigeLeden and per-member vergissing", async () => {
    mockFetch((url) =>
      entity(url) === "Zaak"
        ? json({
            value: [
              {
                ...ZAAK,
                Besluit: [
                  {
                    BesluitSoort: "Stemmen - verworpen",
                    StemmingsSoort: "Hoofdelijk",
                    Agendapunt: { Activiteit: { Datum: "2026-06-02T14:00:00+02:00" } },
                    Stemming: [
                      { Soort: "Voor", ActorFractie: "JA21", ActorNaam: "A" },
                      { Soort: "Tegen", ActorFractie: "JA21", ActorNaam: "B", Vergissing: true },
                      { Soort: "Tegen", ActorFractie: "JA21", ActorNaam: "C" },
                      { Soort: "Niet deelgenomen", ActorFractie: "SGP", ActorNaam: "D" },
                      { Soort: "Voor", ActorFractie: "SGP", ActorNaam: "E" },
                    ],
                  },
                ],
              },
            ],
          })
        : undefined,
    );
    const [z] = (await call("tk_vote", { reference: "2026Z26558" })) as { stemmingen: Record<string, unknown>[] }[];
    const s = z?.stemmingen[0];
    expect(s?.datum).toBe("2026-06-02");
    expect(s?.voorFracties).toEqual(["SGP"]);
    expect(s?.tegenFracties).toEqual(["JA21"]);
    expect(s?.verdeeld).toEqual([{ fractie: "JA21", voor: 1, tegen: 2 }]);
    expect(s?.nietDeelgenomen).toBeNull();
    expect(s?.afwezigeLeden).toEqual(["D (SGP)"]);
    expect(s?.vergissing).toEqual(["B (JA21)"]);
  });
  test("stemmingen are ordered by vote date (expand $orderby)", async () => {
    const calls = mockFetch((url) => (entity(url) === "Zaak" ? json({ value: [ZAAK] }) : undefined));
    await call("tk_vote", { reference: "2026Z26558" });
    expect(param(new URL(calls[0]?.url ?? ""), "$expand")).toContain("$orderby=Agendapunt/Activiteit/Datum");
  });
});

describe("tk_agreement_matrix cap", () => {
  test("too many besluiten → ToolInputError", async () => {
    const calls = mockFetch((url) => (entity(url) === "Besluit" && param(url, "$top") === "0" ? json({ "@odata.count": 20_000, value: [] }) : undefined));
    await expect(call("tk_agreement_matrix", { since: "2020-01-01", until: "2026-06-30" })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls.filter((c) => param(new URL(c.url), "$top") !== "0")).toHaveLength(0);
  });
});

// Member filters resolve the name to Persoon ids first (every word in roepnaam, tussenvoegsel or achternaam), then
// filter on `… in (ids)`: per-word name clauses inside a lambda exceed the server's 100-node $filter limit, and
// ActorNaam holds initials ("C.A.M. van der Plas"), so a full name never matched it.
describe("member filters match every word of the name", () => {
  const PLAS = "11111111-2222-3333-4444-555555555555";
  const OTHER = "66666666-7777-8888-9999-000000000000";
  /** The Persoon lookup answers `ids`; every other entity set answers `rows`. */
  function persons(rows: unknown[] = [], ids = [PLAS]): (url: URL) => Response {
    return (url) => (entity(url) === "Persoon" ? json({ value: ids.map((Id) => ({ Id })) }) : json({ "@odata.count": rows.length, value: rows }));
  }
  function filterOf(c: { url: string } | undefined): string {
    return param(new URL(c?.url ?? ""), "$filter");
  }

  test("the lookup: every word in roepnaam, tussenvoegsel or achternaam, ids only", async () => {
    const calls = mockFetch(persons());
    await call("tk_motions", { member: "Caroline van der Plas" });
    expect(entity(new URL(calls[0]?.url ?? ""))).toBe("Persoon");
    const f = filterOf(calls[0]);
    expect(f).toContain("(contains(tolower(Roepnaam),'caroline') or contains(tolower(Tussenvoegsel),'caroline') or ");
    expect(f).toContain("contains(tolower(Achternaam),'plas'))");
    expect(f).not.toContain("'caroline van der plas'");
    expect(param(new URL(calls[0]?.url ?? ""), "$select")).toBe("Id");
  });
  test("tk_motions: indiener or medeindiener by Persoon id, not ActorNaam", async () => {
    const calls = mockFetch(persons([], [PLAS, OTHER]));
    await call("tk_motions", { member: "van der plas", party: "BBB", query: "stikstof", outcome: "aangenomen", since: "2024-01-01" });
    const f = filterOf(calls[1]);
    expect(f).toContain(`ZaakActor/any(a: (a/Relatie eq 'Indiener' or a/Relatie eq 'Medeindiener') and a/Persoon_Id in (${PLAS},${OTHER}))`);
    expect(f).not.toContain("ActorNaam");
  });
  test("tk_questions: indiener by Persoon id, not ActorNaam", async () => {
    const calls = mockFetch(persons());
    await call("tk_questions", { member: "caroline van der plas" });
    const f = filterOf(calls[1]);
    expect(f).toContain(`ZaakActor/any(a: a/Relatie eq 'Indiener' and a/Persoon_Id in (${PLAS}))`);
    expect(f).not.toContain("ActorNaam");
  });
  test("tk_commitments: inside the ToegezegdAan lambda", async () => {
    const calls = mockFetch(persons());
    await call("tk_commitments", { member: "van der plas", overdue: true, ministry: "landbouw", since: "2020-01-01" });
    expect(filterOf(calls[1])).toContain(`ToegezegdAan/any(t: t/Persoon_Id in (${PLAS}))`);
  });
  test("tk_register: reizen by Persoon_Id, nevenfuncties by PersoonId (that entity spells it without _)", async () => {
    const reis = { Doel: "Werkbezoek", Van: "2026-03-01", Persoon: { Roepnaam: "Caroline", Tussenvoegsel: "van der", Achternaam: "Plas" } };
    const calls = mockFetch(persons([reis]));
    const r = (await call("tk_register", { register: "reizen", member: "van der plas" })) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.lid).toBe("Caroline van der Plas");
    expect(filterOf(calls[1])).toContain(`Persoon_Id in (${PLAS})`);
    const calls2 = mockFetch(persons([]));
    await call("tk_register", { register: "nevenfuncties", member: "van der plas" });
    expect(filterOf(calls2.find((c) => entity(new URL(c.url)) === "PersoonNevenfunctie"))).toContain(`PersoonId in (${PLAS})`);
  });
  test("no person matches → ToolInputError, nothing else fetched", async () => {
    const calls = mockFetch(persons([], []));
    const err = await call("tk_motions", { member: "xyzzy" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain("xyzzy");
    expect(calls).toHaveLength(1);
  });
  test("more people match than an id list should hold → ToolInputError asking for more of the name", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(8, "0")}-2222-3333-4444-555555555555`);
    mockFetch((url) => (entity(url) === "Persoon" ? json({ value: many.slice(0, Number(param(url, "$top")) || 250).map((Id) => ({ Id })) }) : json({ value: [] })));
    const err = await call("tk_questions", { member: "de" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).hint).toContain("more of the name");
  });
  test("the lookup is cached: a second call with the same name asks the server once", async () => {
    const calls = mockFetch(persons());
    await call("tk_questions", { member: "van der plas" });
    await call("tk_motions", { member: "van der plas" });
    expect(calls.filter((c) => entity(new URL(c.url)) === "Persoon")).toHaveLength(1);
  });
  test("a whitespace-only name is refused instead of matching everyone or sending an empty lambda", async () => {
    for (const name of ["tk_motions", "tk_questions", "tk_commitments", "tk_register"]) {
      const input = name === "tk_register" ? { register: "reizen", member: "   " } : { member: "   " };
      expect([name, tool(name).inputSchema.safeParse(input).success]).toEqual([name, false]);
    }
    expect(tool("tk_commitments").inputSchema.parse({ member: "  plas " }).member).toBe("plas");
    const calls = mockFetch(() => json({ value: [] }));
    await expect(call("tk_person", { name: "   " })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
  });
});

describe("list cut detection", () => {
  const ROWS = Array.from({ length: 300 }, (_, i) => ({ Nummer: `z${i}` }));
  /** Answers like the gegevensmagazijn: $top rows without a nextLink, else pages of 250 with one. */
  function server(url: URL): Response | undefined {
    if (entity(url) !== "Zaak") return undefined;
    const top = param(url, "$top");
    if (top) return json({ value: ROWS.slice(0, Number(top)) });
    return json({ value: ROWS.slice(0, 250), "@odata.nextLink": `${url.origin}${url.pathname}?$skiptoken=250` });
  }
  test("top below 250: one extra row is asked for; a cut is reported and the rows trimmed", async () => {
    const calls = mockFetch(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer", top: 3 })) as { rows: unknown[]; afgekapt: boolean; let_op: string };
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("4");
    expect(r.rows).toEqual([{ Nummer: "z0" }, { Nummer: "z1" }, { Nummer: "z2" }]);
    expect(r.afgekapt).toBe(true);
    expect(r.let_op).toContain("meer rijen");
  });
  test("default top 25 is cut detection too", async () => {
    mockFetch(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer" })) as { rows: unknown[]; afgekapt: boolean };
    expect(r.rows).toHaveLength(25);
    expect(r.afgekapt).toBe(true);
  });
  test("no more rows upstream than top: not cut", async () => {
    mockFetch((url) => (entity(url) === "Zaak" ? json({ value: ROWS.slice(0, Math.min(2, Number(param(url, "$top")))) }) : undefined));
    expect(await call("tk_raw", { path: "Zaak", select: "Nummer", top: 3 })).toEqual([{ Nummer: "z0" }, { Nummer: "z1" }]);
  });
  test("top 250: server paging (no $top), the unfollowed nextLink is the cut", async () => {
    const calls = mockFetch(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer", top: 250 })) as { rows: unknown[]; afgekapt: boolean };
    expect(calls).toHaveLength(1);
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("");
    expect(r.rows).toHaveLength(250);
    expect(r.afgekapt).toBe(true);
  });
});

describe("tk_dossier outcome", () => {
  test("latest final besluit by date, not an arbitrary one; date shown", async () => {
    const calls = mockFetch((url) => {
      const e = entity(url);
      if (e === "Kamerstukdossier") return json({ value: [{ Nummer: 36600, Toevoeging: "XXIII" }] });
      if (e === "Document") return json({ value: [] });
      if (e === "Zaak")
        return json({
          value: [
            {
              Nummer: "2024Z12735",
              Soort: "Begroting",
              Onderwerp: "Begroting",
              Besluit: [
                // newest first, as the expand orders them
                { BesluitSoort: "Stemmen - uitstellen", Agendapunt: { Activiteit: { Datum: "2024-12-19T10:00:00+01:00" } } },
                { BesluitSoort: "Stemmen - aangenomen", Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } },
              ],
            },
            {
              Nummer: "2024Z17504",
              Soort: "Motie",
              Besluit: [
                { BesluitSoort: "Stemmen - verworpen", Agendapunt: { Activiteit: { Datum: "2024-12-12T20:35:00+01:00" } } },
                { BesluitSoort: "Stemmen - uitstellen", Agendapunt: { Activiteit: { Datum: "2024-12-05T12:56:00+01:00" } } },
              ],
            },
          ],
        });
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
    setPdftotextAvailable(false);
    const docx = makeZip({ "word/document.xml": DOCUMENT_XML });
    const bijlagen: Record<string, unknown>[] = [];
    for (let i = 1; i <= 12; i++)
      bijlagen.push({ Id: `b${i}`, DocumentNummer: `2026D${i}`, Onderwerp: `Bijlage ${i}`, ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ContentLength: 1024 });
    const calls = mockFetch((url) => {
      if (entity(url) === "Document") return json({ value: [{ Id: "d1", DocumentNummer: "2026D61434", Soort: "Brief regering", BijlageDocument: bijlagen }] });
      if (url.pathname.endsWith("/resource")) return new Response(docx);
      return undefined;
    });
    const r = (await call("tk_attachments", { reference: "2026D61434", includeText: true })) as Record<string, unknown> & { bijlagen: Record<string, unknown>[] };
    expect(r.aantal).toBe(12);
    expect(r.bijlagen).toHaveLength(10);
    expect(r.nietGelezen).toEqual(["2026D11 Bijlage 11", "2026D12 Bijlage 12"]);
    expect(String(r.let_op)).toContain("tk_text");
    expect(calls.filter((c) => c.url.endsWith("/resource"))).toHaveLength(10);
  });
});

describe("file extraction failures are tool errors with the file URL", () => {
  const brief = { Id: "d1", DocumentNummer: "2026D61434", Soort: "Brief regering", ContentType: "application/pdf", ContentLength: 10, BijlageDocument: [] };
  const URL_D1 = "https://gegevensmagazijn.tweedekamer.nl/OData/v4/2.0/Document/d1/resource";
  function route(doc: Record<string, unknown>, body: Uint8Array) {
    return (url: URL): Response | undefined => {
      if (url.pathname.endsWith("/resource")) return new Response(body);
      return entity(url) === "Document" ? json({ value: [doc] }) : undefined;
    };
  }
  afterEach(() => {
    setPdfJsModule(undefined);
    setPdfJsTimeoutMs(undefined);
  });
  test("pdftotext fails → the built-in reader is tried once", async () => {
    // forced "available": either the binary is missing (ENOENT) or it rejects the garbage; both must fall back
    setPdftotextAvailable(true);
    let used = 0;
    setPdfJsModule({
      pdfTextJs: async () => {
        used++;
        return "tekst via pdf.js";
      },
    });
    const calls = mockFetch(route(brief, new TextEncoder().encode("%PDF-1.7 garbage")));
    const r = (await call("tk_text", { reference: "2026D61434" })) as Record<string, unknown>;
    expect(r.tekst).toBe("tekst via pdf.js");
    expect(used).toBe(1);
    expect(calls.filter((c) => c.url.endsWith("/resource"))).toHaveLength(1); // downloaded once
  });
  test("both readers fail → ToolInputError with the URL", async () => {
    setPdftotextAvailable(true);
    setPdfJsModule({
      pdfTextJs: async () => {
        throw new Error("Invalid PDF structure");
      },
    });
    mockFetch(route(brief, new TextEncoder().encode("%PDF-1.7 garbage")));
    const res = await runTool(tool("tk_text"), { reference: "2026D61434", maxChars: 20_000 });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain(URL_D1);
    expect(res.content[0]?.text).not.toContain("Internal error");
  });
  test("pdf.js time limit → ToolInputError with the URL", async () => {
    setPdftotextAvailable(false);
    setPdfJsTimeoutMs(20);
    setPdfJsModule({ pdfTextJs: () => new Promise<string>(() => undefined) });
    mockFetch(route(brief, new Uint8Array([37, 80, 68, 70])));
    const err = await call("tk_text", { reference: "2026D61434" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain("too long");
    expect((err as ToolInputError).hint).toContain(URL_D1);
  });
  test("corrupt DOCX → ToolInputError with the URL (not Internal error)", async () => {
    const docx = { ...brief, ContentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
    mockFetch(route(docx, new TextEncoder().encode("PK but not really a zip archive at all")));
    const res = await runTool(tool("tk_text"), { reference: "2026D61434", maxChars: 20_000 });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain(URL_D1);
  });
});

describe("$apply paging", () => {
  test("groupBy follows @odata.nextLink (tk_success_rate per lid sees page 2)", async () => {
    const calls = mockFetch((url) => {
      const apply = param(url, "$apply");
      if (!apply) return undefined;
      if (apply.includes("aangenomen") || apply.includes("verworpen")) return json({ value: [] });
      if (param(url, "$skip") === "250") return json({ value: [{ ActorNaam: "B", ActorFractie: "SGP", n: 1 }] });
      return json({ value: [{ ActorNaam: "A", ActorFractie: "SGP", n: 2 }], "@odata.nextLink": `${url.origin}${url.pathname}?$apply=${encodeURIComponent(apply)}&$skip=250` });
    });
    const r = (await call("tk_success_rate", { per: "lid", since: "2026-01-01" })) as { items: { lid: string }[]; let_op?: string };
    expect(r.items.map((i) => i.lid)).toEqual(["A", "B"]);
    expect(r.let_op).toBeUndefined();
    expect(calls).toHaveLength(4);
  });
  test("groupBy stops at the page cap and says so", async () => {
    const calls = mockFetch((url) => json({ value: [{ Soort: "x", n: 1 }], "@odata.nextLink": `${url.origin}${url.pathname}?$apply=x&$skip=${Number(param(url, "$skip") || 0) + 250}` }));
    const r = (await call("tk_group_by", { entitySet: "Zaak", properties: "Soort" })) as { groepen: number; afgekapt: boolean; rows: unknown[] };
    expect(calls).toHaveLength(10);
    expect(r.afgekapt).toBe(true);
    expect(r.rows).toHaveLength(10);
  });
  test("tk_raw apply: no default cap of 25, $top never above 250, truncation flagged", async () => {
    const calls = mockFetch((url) => {
      const skip = Number(param(url, "$skip") || 0);
      const value = Array.from({ length: 250 }, (_, i) => ({ k: skip + i, n: 1 }));
      return json({ value, "@odata.nextLink": `${url.origin}${url.pathname}?$apply=x&$skip=${skip + 250}` });
    });
    const big = (await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))", top: 300 })) as { rows: unknown[]; afgekapt: boolean };
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("");
    expect(big.rows).toHaveLength(300);
    expect(big.afgekapt).toBe(true);
    restoreFetch();
    const calls2 = mockFetch(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    expect(await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))" })).toEqual([{ Soort: "Motie", n: 5 }]);
    expect(param(new URL(calls2[0]?.url ?? ""), "$top")).toBe("");
    restoreFetch();
    const calls3 = mockFetch(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))", top: 10 });
    expect(param(new URL(calls3[0]?.url ?? ""), "$top")).toBe("10");
  });
});

describe("soft-deleted rows and nested truncation", () => {
  test("single-key lookups filter Verwijderd on the root and on expanded collections", async () => {
    const calls = mockFetch((url) => {
      const e = entity(url);
      if (e === "Zaak") return json({ value: [{ Nummer: "2026Z26558" }] });
      if (e === "Document") return json({ value: [{ Id: "d1", DocumentNummer: "2026D61434" }] });
      if (e === "Activiteit") return json({ value: [{ Nummer: "2026A00692", ActiviteitActor: [], Agendapunt: [], Zaak: [] }] });
      return undefined;
    });
    await call("tk_case", { zaak: "2026Z26558" });
    await call("tk_document", { document: "2026D61434" });
    await call("tk_debate", { query: "2026A00692" });
    for (const c of calls) expect(param(new URL(c.url), "$filter")).toStartWith("Verwijderd eq false and ");
    const caseExpand = param(new URL(calls[0]?.url ?? ""), "$expand");
    for (const nav of ["Kamerstukdossier", "GerelateerdNaar", "VervangenDoor"]) expect(caseExpand).toContain(`${nav}($filter=Verwijderd eq false;`);
    expect(param(new URL(calls[1]?.url ?? ""), "$expand")).toContain("Kamerstukdossier($filter=Verwijderd eq false;");
  });
  test("tk_document: no resource URL without a file", async () => {
    mockFetch(() => json({ value: [{ Id: "d1", DocumentNummer: "2026D61434", ContentType: null }] }));
    const r = (await call("tk_document", { document: "2026D61434" })) as Record<string, unknown>;
    expect(r.resource).toBeNull();
  });
  test("tk_case flags a nested list cut at 250", async () => {
    mockFetch(() => json({ value: [{ Nummer: "2026Z1", Document: [], "Document@odata.nextLink": "https://x" }] }));
    const r = (await call("tk_case", { zaak: "2026Z1" })) as Record<string, unknown>;
    expect(String(r.let_op)).toContain("Document");
  });
  test("tk_commitments expands Activiteit without soft-deleted rows", async () => {
    const calls = mockFetch(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_commitments", {});
    expect(param(new URL(calls[0]?.url ?? ""), "$expand")).toContain("Activiteit($filter=Verwijderd eq false;");
  });
});

describe("tk_transcript skips other versions of a vergadering without the activiteit", () => {
  test("one download per vergadering", async () => {
    const calls = mockFetch((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            {
              Id: "vg1",
              Titel: "Energieraad",
              Soort: "Commissie",
              Verslag: [
                { Id: "vs1", Soort: "Eindpublicatie", Status: "Gecorrigeerd", GewijzigdOp: "2026-12-20T00:00:00" },
                { Id: "vs2", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:00:00" },
              ],
            },
            { Id: "vg2", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vs3", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }] },
          ],
        });
      if (e === "Verslag/vs1/resource") return text("<vlos><activiteit><parlisid>2026A00001</parlisid></activiteit></vlos>", 200, "application/xml");
      if (e === "Verslag/vs3/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_transcript", { activity: "2026A09195", maxChars: 100 })) as Record<string, unknown>;
    expect(r.verslag).toBe("Tussenpublicatie/Ongecorrigeerd");
    expect(calls.filter((c) => c.url.includes("/resource")).map((c) => entity(new URL(c.url)))).toEqual(["Verslag/vs1/resource", "Verslag/vs3/resource"]);
    expect(param(new URL(calls[0]?.url ?? ""), "$filter")).toStartWith("Verwijderd eq false and ");
  });
});

describe("SRU manifestation URLs", () => {
  test("only known publication hosts are fetched", async () => {
    const evil = fixture("sru-sample.xml").replace(/<gzd:url>[^<]*<\/gzd:url>/, "<gzd:url>http://169.254.169.254/latest/meta-data</gzd:url>");
    const calls = mockFetch((url) => (url.hostname === "repository.overheid.nl" ? text(evil, 200, "application/xml") : text("secret")));
    await expect(call("tk_text", { reference: "kst-36713-8" })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls.every((c) => new URL(c.url).hostname === "repository.overheid.nl")).toBe(true);
  });
});

describe("agenda top", () => {
  test("tk_agenda honours a top below 100; default stays 100", async () => {
    const calls = mockFetch(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_agenda", { since: "2026-12-17", top: 10 });
    await call("tk_agenda", { since: "2026-12-17" });
    // limit + 1: the extra row tells a cut list
    expect(calls.map((c) => param(new URL(c.url), "$top"))).toEqual(["11", "101"]);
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
    return mockFetch((url) => {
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
    const STEM = { ...PLEN, id: "5f0e0000-0000-4000-8000-00000000000a", name: "Stemmingen", slug: "stemmingen-15-42", debateType: "Stemmingen", startedAt: "2026-12-16T15:42:00+0100", endedAt: "2026-12-16T16:20:00+0100" };
    const detail = (d: Record<string, unknown>) => json({ ...d, video: { catchup: { vodUrl: "https://vod.example/plenairezaal/index.m3u8" } } });
    const plenary = (act: Record<string, unknown>) =>
      mockFetch((url) => {
        if (entity(url) === "Activiteit") return json({ value: [act] });
        if (url.pathname === "/api/agenda/2026-12-16") return json({ debates: [PLEN, STEM] });
        if (url.pathname === `/api/debates/${PLEN.id}`) return detail(PLEN);
        if (url.pathname === `/api/debates/${STEM.id}`) return detail(STEM);
        return undefined;
      });
    const details = (calls: { url: string }[]) => calls.filter((c) => c.url.includes("/api/debates/")).map((c) => c.url.split("/").pop());
    const stem = { ...ACT, Nummer: "2026A09198", Soort: "Stemmingen", Onderwerp: "STEMMINGEN over de Omgevingswet", Aanvangstijd: "2026-12-16T15:30:00+01:00", Reservering: [] };
    let calls = plenary(stem);
    expect(((await call("tk_video", { activity: "2026A09198" })) as Video).segmenten.map((x) => x.naam)).toEqual(["Stemmingen"]);
    expect(details(calls)).toEqual([STEM.id]);
    const wet = { ...stem, Nummer: "2026A09593", Soort: "Plenair debat (wetgeving)", Onderwerp: "Wijziging van de Omgevingswet", Aanvangstijd: "2026-12-16T14:00:00+01:00" };
    calls = plenary(wet);
    expect(((await call("tk_video", { activity: "2026A09593" })) as Video).segmenten.map((x) => x.naam)).toEqual([PLEN.name]);
    expect(details(calls)).toEqual([PLEN.id]);
  });

  test("an activiteit without a date → ToolInputError", async () => {
    route({ ...ACT, Datum: null });
    await expect(call("tk_video", { activity: "2026A00692" })).rejects.toThrow(/no date/);
  });
});

describe("tk_transcript video", () => {
  const PLEN = {
    id: "75f27696-0000-4000-8000-000000000001",
    name: "Energieraad",
    slug: "energieraad-10-00",
    debateDate: "2026-12-09",
    startedAt: "2026-12-09T10:00:00+0100",
    endedAt: "2026-12-09T18:00:00+0100",
    locationId: "plenaire-zaal",
    locationName: "Plenaire zaal",
    categoryIds: ["economische-zaken"],
  };

  function route(agenda: unknown[]) {
    return mockFetch((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            { Id: "vg", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }] },
          ],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      if (url.pathname === "/api/agenda/2026-12-09") return json({ debates: agenda });
      if (url.pathname === `/api/debates/${PLEN.id}`) return json({ ...PLEN, video: { catchup: { vodUrl: "https://vod.example/plenairezaal/index.m3u8?hd=1" } } });
      return undefined;
    });
  }

  type T = Record<string, unknown> & { speeches: Record<string, unknown>[]; video?: Record<string, unknown> };

  test("every shown speech gets a seek link and an HLS clip of exactly that speech", async () => {
    route([PLEN]);
    const r = (await call("tk_transcript", { activity: "2026A09195", video: true, maxChars: 2000 })) as T;
    expect(r.speeches.length).toBeGreaterThan(0);
    for (const s of r.speeches) {
      expect(String(s.van)).toMatch(/^\d\d:\d\d:\d\d$/);
      expect(String(s.hls)).toStartWith("https://vod.example/plenairezaal/index.m3u8?hd=1&start=2026-12-09T10%3A");
      expect(String(s.hls)).toContain("%2B0100&end=2026-12-09T");
      expect(String(s.pagina)).toStartWith("https://debatdirect.tweedekamer.nl/2026-12-09/economische-zaken/plenaire-zaal/energieraad-10-00?pdt=");
    }
    expect(r.video?.licentie).toBe(LICENTIE);
    expect(r.video?.debatten).toEqual([
      {
        id: PLEN.id,
        naam: "Energieraad",
        pagina: "https://debatdirect.tweedekamer.nl/2026-12-09/economische-zaken/plenaire-zaal/energieraad-10-00",
        hls: "https://vod.example/plenairezaal/index.m3u8?hd=1&start=2026-12-09T10%3A00%3A00%2B0100&end=2026-12-09T18%3A00%3A00%2B0100",
      },
    ]);
  });

  test("no Debat Direct debate covers the speech → null video fields, the call still succeeds", async () => {
    route([{ ...PLEN, locationName: "Troelstrazaal", locationId: "troelstrazaal" }]);
    const r = (await call("tk_transcript", { activity: "2026A09195", video: true, maxChars: 500 })) as T;
    expect(r.speeches.length).toBeGreaterThan(0);
    for (const s of r.speeches) {
      expect(s.hls).toBeNull();
      expect(s.pagina).toBeNull();
    }
    expect(r.video?.debatten).toEqual([]);
  });

  test("Debat Direct down: the transcript still comes back, video says what failed", async () => {
    mockFetch((url) => {
      if (url.host === "cdn.debatdirect.tweedekamer.nl") return json({ message: "boom" }, 503);
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            { Id: "vg", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }] },
          ],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_transcript", { activity: "2026A09195", video: true, maxChars: 500 })) as T;
    expect(r.speeches.length).toBeGreaterThan(0);
    expect(String(r.video?.fout)).toContain("Debat Direct");
    expect(r.video?.licentie).toBe(LICENTIE);
  });

  test("without video no Debat Direct request is made", async () => {
    const calls = route([PLEN]);
    const r = (await call("tk_transcript", { activity: "2026A09195", maxChars: 500 })) as T;
    expect(r.video).toBeUndefined();
    expect(calls.some((c) => c.url.includes("debatdirect"))).toBe(false);
  });
});
