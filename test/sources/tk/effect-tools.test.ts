// Offline: the tk tools (people, votes, agenda, generic; registry checks for all 31) against a mocked gegevensmagazijn /
// Debat Direct, one test session (cache, fake fetch) per test. The document and video tools: document-tools.test.ts.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore, type Row as CacheRow } from "../../../src/core/cache/store.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { ddAgenda, DD_LIVE_STALE_S, LICENTIE } from "../../../src/sources/tk/debatdirect.ts";
import { today as todayAms } from "../../../src/lib/dates.ts";
import { AGENDA_STALE_S } from "../../../src/sources/tk/tools/agenda.ts";
import { json, text } from "../../support/effect.ts";
import { source } from "../../../src/sources/tk/index.ts";
import { expectParity } from "../../support/parity.ts";
import { allowNonV5Names, call, decoded, decodes, h, mock, outcome, run, tool, useSession } from "./harness.ts";
import { entity, fixture, param } from "./tk-helpers.ts";


const ONE = "one or a few OData requests";
/** Tools added after 0.2.0: no snapshot to keep parity with. */
const NEW_SINCE_020 = new Set(["tk_speaking_stats"]);
const AGG = "aggregation, measured live well under 60 s on long ranges";
const DEADLINE_TABLE: [string, 60 | 180, string][] = [
  ["tk_members", 60, ONE],
  ["tk_person", 60, ONE],
  ["tk_parties", 60, ONE],
  ["tk_committees", 60, ONE],
  ["tk_composition", 60, ONE],
  ["tk_register", 60, ONE],
  ["tk_motions", 60, ONE],
  ["tk_vote", 60, ONE],
  ["tk_votes", 60, `${AGG}: 6.6 s for 4 301 besluiten (cap 5 000)`],
  ["tk_voting_behaviour", 60, AGG],
  ["tk_agreement_matrix", 60, `${AGG}: 9.3 s for 7 188 stemmingen`],
  ["tk_dissenters", 60, AGG],
  ["tk_success_rate", 60, `${AGG}: 3.2 s per lid since 2018`],
  ["tk_ranking", 60, AGG],
  ["tk_case", 60, ONE],
  ["tk_search", 60, `${ONE}: 250 documents matching "e" 3.3 s live`],
  ["tk_document", 60, ONE],
  ["tk_dossier", 60, "three parallel lists, documents capped at 2 000: 21501-20 all 1.3 s live"],
  ["tk_questions", 180, `${ONE}: 250 since 2018 1.9 s live; groupBy (only it gets 180 s) pages up to 4 000 zaken in ≤ 6 parallel date chunks, ~10 s a page`],
  ["tk_fulltext_search", 60, "one SRU request: 250 hits 1.7 s live"],
  ["tk_text", 60, "one document: download plus extraction, each capped (60 s file, 30 s pdf.js)"],
  ["tk_attachments", 60, "at most 10 bijlagen read, 3 at a time: 10 PDFs of 76 MB 6.2 s (pdftotext), 5.4 s (pdf.js) live"],
  ["tk_debate", 60, ONE],
  ["tk_transcript", 60, "one verslag XML plus Debat Direct for video"],
  ["tk_agenda", 60, ONE],
  ["tk_commitments", 60, ONE],
  ["tk_speaking_stats", 180, "one stenogram per debate, at most 60, 6 at a time: 51 debates 6.4 s live, a cold verslag up to 12 s"],
  ["tk_video", 60, "a handful of Debat Direct requests: a plenary with speaker clips 0.9 s live"],
  ["tk_raw", 60, "one passthrough request (apply: at most 10 pages)"],
  ["tk_count", 60, ONE],
  ["tk_changes", 60, "one count per entity set, in parallel"],
  ["tk_group_by", 60, "$apply, at most 10 pages"],
];

useSession();

describe("registry", () => {
  test("32 tools (0.2.0's 31 plus tk_speaking_stats), all tk_-prefixed, unique, read-only, described", () => {
    expect(source.tools).toHaveLength(32);
    const names = new Set(source.tools.map((t) => t.name));
    expect(names.size).toBe(source.tools.length);
    for (const t of source.tools) {
      expect(t.name).toMatch(/^tk_[a-z_]+$/);
      expect(t.readOnly).toBe(true);
      expect(t.description.length).toBeGreaterThan(80);
      for (const p of t.positional ?? []) expect(Object.keys(t.parameters.fields)).toContain(p);
    }
  });
  test("cache limit 100 MB (document texts and parsed stenograms)", () => {
    expect(source.cacheMaxMb).toBe(100);
  });
  test.each(source.tools.filter((t) => !NEW_SINCE_020.has(t.name)).map((t) => [t.name, t] as const))("%s: input schema parity with 0.2.0", (_, t) => {
    expectParity(t);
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
      ["tk_transcript", { activity: "2026A05563", speaker: "SGP", query: "mantelzorg" }],
      ["tk_speaking_stats", { onderwerp: "stikstof", since: "2025-01-01", until: "2025-12-31", per: "lid" }],
      ["tk_agenda", { since: "2026-12-16", days: 7, committee: "DiZa", kind: "stemming", details: true }],
      ["tk_commitments", { status: "Openstaand", overdue: true, ministry: "financi" }],
      ["tk_raw", { path: "Persoon/$count" }],
      ["tk_changes", { since: "2026-12-14T10:00:00Z", entitySets: ["Zaak"] }],
      ["tk_fulltext_search", { query: '"vaste lasten" mantelzorg', chamber: "EK", kind: "kamerstuk", subrubriek: "Motie", dossier: "37020-XIV" }],
      ["tk_text", { reference: "kst-37020-XIV-87", maxChars: 5000, offset: 100 }],
      ["tk_video", { activity: "2026A00692", speaker: "Keijzer", top: 10 }],
      ["tk_video", { date: "2026-12-16", query: "stikstof" }],
      ["tk_questions", { open: true, member: "van der plas", party: "BBB", addressedTo: "financiën", since: "2026-01-01" }],
      ["tk_questions", { groupBy: "gerichtAan", since: "2025-01-01", until: "2025-12-31" }],
      ["tk_attachments", { reference: "2026D61434", includeText: true, maxChars: 8000 }],
      ["tk_dossier", { dossier: "36600-VII", all: true }],
      ["tk_search", { query: "stikstof", target: "document", kind: "Brief regering" }],
    ];
    for (const [name, input] of examples) expect([name, decodes(name, input)]).toEqual([name, true]);
    expect(decodes("tk_votes", { date: "10-12-2026" })).toBe(false);
    expect(decodes("tk_raw", { path: "../../etc" })).toBe(false);
    expect(decodes("tk_raw", { path: "Zaak?$top=1" })).toBe(false);
  });
  test.each([
    ["tk_votes", { date: "10-12-2026" }, "  date: expected YYYY-MM-DD\n  date: not a real calendar date"],
    ["tk_composition", { date: "2026-02-30" }, "  date: not a real calendar date"],
    ["tk_agenda", { since: "2026-1-1" }, "  since: expected YYYY-MM-DD\n  since: not a real calendar date"],
    ["tk_count", { entitySet: "zaak" }, "  entitySet: expected an entity set name such as Zaak"],
    ["tk_raw", { path: "Zaak?$top=1" }, "  path: expected EntitySet, EntitySet(<guid>), EntitySet/<guid>/Nav or EntitySet/$count"],
    ["tk_changes", { since: "yesterday" }, "  since: expected YYYY-MM-DD or an ISO timestamp\n  since: not a real calendar date"],
    ["tk_changes", { since: "2026-02-30T10:00:00Z" }, "  since: not a real calendar date"],
    ["tk_motions", { member: "   " }, "  member: Too small: expected string to have >=1 characters"],
    ["tk_questions", { member: "   " }, "  member: Too small: expected string to have >=1 characters"],
    ["tk_video", { date: "16-12-2026" }, "  date: expected YYYY-MM-DD\n  date: not a real calendar date"],
    ["tk_video", { date: "2026-02-30" }, "  date: not a real calendar date"],
    ["tk_fulltext_search", { since: "2026-13-01" }, "  since: not a real calendar date"],
    ["tk_case", { zaak: "" }, "  zaak: Too small: expected string to have >=1 characters"],
  ] as const)("%s %j: 0.2.0's validation message", async (name, input, lines) => {
    const r = await outcome(name, input);
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`invalid input:\n${lines}`);
    expect(h.calls).toHaveLength(0);
  });
  // Measured live without cache (2026-12-17): the aggregations stay far below 60 s (agreement matrix 2025-09-01..2026-12-16:
  // 9.3 s for 7 188 stemmingen; votes over half a year: 6.6 s near the 5 000-besluit cap; success rate per lid since
  // 2018: 3.2 s), and so do the heaviest document calls (table). Two tools need 180 s: tk_questions (groupBy paging) and
  // tk_speaking_stats (one stenogram per debate); each tool is listed with its reason.
  const DEADLINES: [string, 60 | 180, string][] = DEADLINE_TABLE;
  test("every tk tool's deadline is listed with a reason", () => {
    expect(DEADLINES.map(([n]) => n).sort()).toEqual(source.tools.map((t) => t.name).sort());
    for (const [name, secs, why] of DEADLINES) {
      expect(why.length).toBeGreaterThan(10);
      expect([name, tool(name).deadlineSeconds ?? 60]).toEqual([name, secs]);
    }
    // 180 s only for groupBy: a plain list keeps 60 s
    expect(tool("tk_questions").deadlineFor?.({})).toBe(60);
    expect(tool("tk_questions").deadlineFor?.({ groupBy: "lid" })).toBe(180);
  });
});

describe("people", () => {
  test("tk_members: uniform rows, server-side fractie filter, cached", async () => {
    const calls = mock((url) =>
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
    expect(rows[0]).toEqual({
      id: "p1",
      naam: "Chris Stoffer",
      fractie: "SGP",
      functie: "Fractievoorzitter",
      geslacht: "man",
      geboortedatum: "1974-09-19",
      woonplaats: "Elspeet",
    });
    expect(Object.keys(rows[1] ?? {})).toEqual(Object.keys(rows[0] ?? {}));
    expect(rows[1]?.fractie).toBeNull();
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("z/FractieZetel/Fractie/Afkorting eq 'SGP'");
    expect(calls[0]?.headers.accept).toBe("application/json;odata.metadata=none");
    await call("tk_members", { party: "SGP" });
    expect(calls).toHaveLength(1); // second call served from the cache
  });

  test("tk_members: unknown fractie → ToolInputError", async () => {
    mock(() => json({ value: [] }));
    await expect(call("tk_members", { party: "sgp" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_person details: profile shape, not found → ToolInputError", async () => {
    mock((url) =>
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
    mock((url) => {
      if (entity(url) !== "FractieZetelPersoon") return undefined;
      expect(param(url, "$filter")).toContain("Van lt 2024-03-02T00:00:00+01:00");
      expect(param(url, "$filter")).toContain("TotEnMet ge 2024-03-01T00:00:00+01:00");
      const zetel = (af: string, naam: string, functie = "Lid") => ({
        Functie: functie,
        Persoon: { Roepnaam: naam, Achternaam: af },
        FractieZetel: { Fractie: { Afkorting: af, NaamNL: af } },
      });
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
    const calls = mock((url) => {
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
  Datum: "2026-11-26T00:00:00+01:00",
  ZaakActor: [{ Naam: "T. ten Hove", FractieNaam: "Groep Markuszower", Rol: "Indiener" }],
  Kamerstukdossier: [{ Nummer: 37020, Toevoeging: "XIV" }],
  Document: [{ Nummer: "2026D61434", Soort: "Motie", Ondernummer: 87 }],
  Besluit: [
    {
      Id: "b1",
      Soort: "Stemmen - verworpen",
      Tekst: "Met handopsteken",
      Stemming: [
        { Soort: "Voor", FractieNaam: "PVV", FractieGrootte: 19 },
        { Soort: "Tegen", FractieNaam: "D66", FractieGrootte: 26 },
      ],
    },
  ],
};

describe("votes", () => {
  test("tk_motions: totaal/getoond and summaries; filters go to the server", async () => {
    const calls = mock((url) => (entity(url) === "Zaak" ? json({ "@odata.count": 321, value: [ZAAK] }) : undefined));
    const r = (await call("tk_motions", { query: "Stikstof", outcome: "verworpen", party: "PVV", top: 1 })) as {
      totaal: number;
      getoond: number;
      items: { kamerstuk: string }[];
    };
    expect(r.totaal).toBe(321);
    expect(r.getoond).toBe(1);
    expect(r.items[0]?.kamerstuk).toBe("37020-XIV nr. 87");
    const f = decodeURIComponent(calls[0]?.url ?? "");
    expect(f).toContain("contains(tolower(Onderwerp),'stikstof')");
    expect(f).toContain("b/Soort eq 'Stemmen - verworpen'");
    expect(f).toContain("$top=2"); // top + 1: the extra row tells a cut list
  });

  test.each([
    ["tk_search", { query: "stikstof" }],
    ["tk_search", { query: "stikstof", target: "document" }],
    ["tk_motions", { query: "stikstof" }],
  ])("%s %o: a title search is kept for 5 minutes", async (name, input) => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call(name, input);
    await call(name, input);
    expect(calls).toHaveLength(1);
    await h.session.run(TestClock.adjust("301 seconds"));
    await call(name, input);
    expect(calls).toHaveLength(2);
  });

  test("tk_search: a kept title search stands in for a failing Kamer for at most an hour", async () => {
    mock(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_search", { query: "stikstof" });
    mock(() => new Response("boom", { status: 503 }));
    await h.session.run(TestClock.adjust("59 minutes"));
    expect((await outcome("tk_search", { query: "stikstof" })).isError).toBeFalsy();
    await h.session.run(TestClock.adjust("2 minutes"));
    expect((await outcome("tk_search", { query: "stikstof" })).isError).toBe(true);
  });

  test("tk_motions without a title word is read live every time", async () => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_motions", {});
    await call("tk_motions", {});
    expect(calls).toHaveLength(2);
  });

  test("tk_vote: per-member detail; unknown reference → ToolInputError; not found → ToolInputError", async () => {
    mock((url) => (entity(url) === "Zaak" && param(url, "$filter").includes("2026Z26558") ? json({ value: [ZAAK] }) : json({ value: [] })));
    const r = (await call("tk_vote", { reference: "2026z26558" })) as { stemmingen: { voor: number; leden: unknown }[] }[];
    expect(r[0]?.stemmingen[0]?.voor).toBe(19);
    expect(r[0]?.stemmingen[0]?.leden).toBeNull();
    await expect(call("tk_vote", { reference: "stikstofmotie" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_vote", { reference: "2026Z99999" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_votes: last vote day by default, party column, counts", async () => {
    const calls = mock((url) => {
      if (entity(url) === "Activiteit") return json({ value: [{ Datum: "2026-12-15T00:00:00+01:00" }] });
      if (entity(url) === "Besluit")
        return json({
          "@odata.count": 2,
          value: [
            { ...ZAAK.Besluit[0], Zaak: [{ Nummer: "2026Z2", Soort: "Motie", Onderwerp: "B" }] },
            {
              Soort: "Stemmen - aangenomen",
              Tekst: "Hoofdelijk",
              Stemming: [],
              Zaak: [{ Nummer: "2026Z1", Soort: "Amendement", Onderwerp: "A" }],
            },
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
    mock(() => undefined);
    await expect(call("tk_votes", { vote: "Tegen" })).rejects.toThrow(/vote needs party/);
  });

  test("tk_voting_behaviour: counts + $it agreement + hoofdelijk majorities", async () => {
    const calls = mock((url) => {
      if (entity(url) === "Stemming" && param(url, "$apply"))
        return json({
          value: [
            { Soort: "Voor", n: 10 },
            { Soort: "Tegen", n: 5 },
          ],
        });
      if (entity(url) === "Stemming") return json({ "@odata.count": param(url, "$filter").includes("$it/Soort") ? 8 : 12, value: [] });
      if (entity(url) === "Besluit")
        return json({
          value: [
            {
              Id: "h",
              Soort: "Stemmen - aangenomen",
              Stemming: [
                { FractieNaam: "PVV", Soort: "Voor" },
                { FractieNaam: "VVD", Soort: "Voor" },
              ],
            },
          ],
        });
      return undefined;
    });
    const r = (await call("tk_voting_behaviour", { party: "PVV", since: "2026-09-01", compareWith: "VVD" })) as Record<string, unknown>;
    expect(r.stemmen).toEqual({ Voor: 11, Tegen: 5 });
    expect(r.vergelijk).toEqual({ met: "VVD", gezamenlijkeStemmingen: 13, gelijk: 9, percentageGelijk: 69.2 });
    // 4 counts/aggregates + 1 hoofdelijk + the Fractie rows of the period note
    expect(calls).toHaveLength(6);
  });

  test("tk_agreement_matrix: chunked handopsteken + hoofdelijk, nested and table output", async () => {
    mock((url) => {
      if (entity(url) !== "Besluit") return undefined;
      if (param(url, "$filter").includes("Hoofdelijk"))
        return json({
          "@odata.count": 1,
          value: [
            {
              Soort: "Stemmen - aangenomen",
              Stemming: [
                { FractieNaam: "PVV", Soort: "Voor" },
                { FractieNaam: "SGP", Soort: "Voor" },
                { FractieNaam: "SGP", Soort: "Niet deelgenomen" },
                { FractieNaam: "Volt", Soort: "Niet deelgenomen" },
              ],
            },
          ],
        });
      // one handopsteken besluit on each of the six days; the fake server applies the chunk's date bounds
      const f = param(url, "$filter");
      const ge = Date.parse(/Datum ge (\S+)/.exec(f)?.[1] ?? "");
      const lt = Date.parse(/Datum lt (\S+)/.exec(f)?.[1] ?? "");
      const hit = [1, 2, 3, 4, 5, 6].filter((d) => Date.parse(`2026-12-0${d}T12:00:00+01:00`) >= ge && Date.parse(`2026-12-0${d}T12:00:00+01:00`) < lt);
      return json({
        "@odata.count": hit.length,
        value: hit.map(() => ({
          Soort: "Stemmen - verworpen",
          Stemming: [
            { FractieNaam: "PVV", Soort: "Voor" },
            { FractieNaam: "SGP", Soort: "Tegen" },
          ],
        })),
      });
    });
    const r = (await call("tk_agreement_matrix", { since: "2026-12-01", until: "2026-12-06" })) as Record<string, unknown>;
    expect(r.stemmingen).toBe(7); // 6 besluiten + 1 hoofdelijk
    expect(r.overeenstemming).toEqual({ PVV: { SGP: 14.3, Volt: null }, SGP: { PVV: 14.3, Volt: null }, Volt: { PVV: null, SGP: null } });
    expect(r.metUitslagMee).toEqual({ PVV: 14.3, SGP: 100, Volt: null });
    expect(r.deelname).toEqual({
      PVV: { mogelijk: 7, nietDeelgenomen: 0, nietDeelgenomenPct: 0 },
      SGP: { mogelijk: 7, nietDeelgenomen: 0, nietDeelgenomenPct: 0 },
      Volt: { mogelijk: 1, nietDeelgenomen: 1, nietDeelgenomenPct: 100 },
    });
    const t = (await call("tk_agreement_matrix", { since: "2026-12-01", until: "2026-12-06", table: true, handRaiseOnly: true })) as {
      tabel: unknown[];
      hoofdelijk: string;
    };
    expect(t.hoofdelijk).toBe("uitgesloten");
    expect(t.tabel).toEqual([
      { fractie: "PVV", metUitslagMee: 0, n: 6, mogelijk: 6, nietDeelgenomen: 0, nietDeelgenomenPct: 0, PVV: 100, SGP: 0 },
      { fractie: "SGP", metUitslagMee: 100, n: 6, mogelijk: 6, nietDeelgenomen: 0, nietDeelgenomenPct: 0, PVV: 0, SGP: 100 },
    ]);
  });

  test("tk_success_rate: three aggregates joined", async () => {
    mock((url) => {
      const apply = param(url, "$apply");
      if (!apply) return undefined;
      if (apply.includes("aangenomen")) return json({ value: [{ FractieNaam: "SGP", n: 3 }] });
      if (apply.includes("verworpen")) return json({ value: [{ FractieNaam: "SGP", n: 1 }] });
      return json({ value: [{ FractieNaam: "SGP", n: 5 }] });
    });
    const r = (await call("tk_success_rate", { since: "2026-01-01" })) as { items: unknown[] };
    expect(r.items).toEqual([{ fractie: "SGP", ingediend: 5, aangenomen: 3, verworpen: 1, pctAangenomen: 75 }]);
  });
});

describe("agenda and transcripts", () => {
  test("tk_transcript: one activiteit out of the day's verslag, speaker filter, budget", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            {
              Id: "vg",
              Titel: "35e vergadering",
              Soort: "Plenair",
              Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }],
            },
          ],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_transcript", { activity: "2026a09195", speaker: "JA21", maxChars: 150 })) as Record<string, unknown> & {
      speeches: Record<string, unknown>[];
    };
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
    mock(() => json({ value: [] }));
    await expect(call("tk_transcript", { activity: "2026A00001" })).rejects.toThrow(/not found/);
    await expect(call("tk_transcript", { activity: "debat over x" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("tk_agenda: uniform rows, limit max(top, 100)", async () => {
    const calls = mock((url) =>
      entity(url) === "Activiteit"
        ? json({
            "@odata.count": 2,
            value: [
              {
                Nummer: "2026A1",
                Soort: "Commissiedebat",
                Onderwerp: "X",
                Datum: "2026-12-17T00:00:00+01:00",
                Aanvangstijd: "2026-12-17T10:00:00+01:00",
                Eindtijd: "2026-12-17T12:00:00+01:00",
                Status: "Gepland",
                Besloten: false,
                VoortouwCommissieAfkorting: "DiZa",
              },
              {
                Nummer: "2026A2",
                Soort: "Procedurevergadering",
                Onderwerp: "Y",
                Datum: "2026-12-17T00:00:00+01:00",
                Aanvangstijd: null,
                Status: "Verplaatst",
                VoortouwCommissieAfkorting: "DiZa",
              },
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
    mock(() =>
      json({
        "@odata.count": 1,
        value: [{ Nummer: "TZ1", Aanmaakdatum: "2026-01-01T00:00:00+01:00", DatumNakoming: "0001-01-01T00:00:00Z", Activiteit: [], KamerbriefNakoming: [] }],
      }),
    );
    const r = (await call("tk_commitments", {})) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.DatumNakoming).toBeNull();
    expect(r.items[0]?.nakoming).toBeNull();
  });
});

describe("generic and errors", () => {
  test("tk_raw: collection with count, $count path, resource refused", async () => {
    mock((url) => {
      if (url.pathname.endsWith("/$count")) return text("4484");
      return json({ "@odata.count": 2, value: [{ Nummer: "a", "@odata.id": "x" }, { Nummer: "b" }] });
    });
    expect(await call("tk_raw", { path: "Zaak", select: "Nummer", count: true })).toEqual({
      count: 2,
      rows: [{ Nummer: "a" }, { Nummer: "b" }],
      afgekapt: false,
    });
    expect(await call("tk_raw", { path: "Persoon/$count" })).toBe(4484);
    await expect(call("tk_raw", { path: "Document/5273fd25-9818-4ab2-a0de-b5780250b094/resource" })).rejects.toBeInstanceOf(ToolInputError);
  });

  const PERSON = "FractieZetelPersoon/5273fd25-9818-4ab2-a0de-b5780250b094/Persoon";
  const NO_COLLECTION = "The query specified in the URI is not valid. The requested resource is not a collection. Query options $filter, $orderby, $count, $skip, and $top can be applied only on collections.";
  /** As the server answers for one entity or value (live 2027-01-02): the options of a list are a 400. */
  const entityServer = (answer: () => Response) =>
    mock((u) => (["$filter", "$orderby", "$count", "$skip", "$top"].some((o) => u.searchParams.has(o)) ? json({ error: { code: "", message: NO_COLLECTION } }, 400) : answer()));

  describe.each([{}, { top: 249 }, { top: 250 }, { top: 300 }])("tk_raw under an entity, %j", (more) => {
    test.each<[string, string, () => Response, unknown]>([
      ["one entity", PERSON, () => json({ "@odata.context": "x", Achternaam: "Jansen" }), { Achternaam: "Jansen" }],
      ["one value", `${PERSON}/Achternaam`, () => json({ "@odata.context": "x", value: "Jansen" }), { value: "Jansen" }],
      ["nothing", PERSON, () => new Response(null, { status: 204 }), null],
    ])("%s", async (_name, path, answer, want) => {
      allowNonV5Names(); // the check takes a property in a path for an entity
      entityServer(answer);
      expect(await call("tk_raw", { path, ...more })).toEqual(want);
    });

    test.each([PERSON, PERSON.replace(/\/([0-9a-f-]{36})\//, "($1)/")])("nothing, from a server that looks at the options later: %s", async (path) => {
      const calls = mock(() => new Response(null, { status: 204 }));
      expect(await call("tk_raw", { path, ...more })).toBeNull();
      expect(calls).toHaveLength(1);
    });

    test.each([{ rows: [] }, { rows: [{ Achternaam: "Jansen" }] }])("a list, $rows", async ({ rows }) => {
      const calls = mock((u) => json({ value: rows, ...(u.searchParams.has("$count") ? { "@odata.count": rows.length } : {}) }));
      expect(await call("tk_raw", { path: PERSON, ...more })).toEqual(rows);
      expect(calls).toHaveLength(1);
    });
  });

  test("tk_raw: a list under an entity without the count that was asked is refused, and not stored for a call that needs it", async () => {
    const rows = [{ Achternaam: "Jansen" }];
    mock(() => json({ value: rows }));
    expect(await outcome("tk_raw", { path: PERSON, top: 300 })).toMatchObject({ isError: true, text: expect.stringContaining("no count in the answer") });
    mock(() => json({ value: rows, "@odata.count": 1 }));
    expect(await call("tk_raw", { path: PERSON, top: 300, count: true })).toEqual({ count: 1, rows, afgekapt: false });
  });

  test.each(["Zaak", "Zaak/$count", "Persoon/5273fd25-9818-4ab2-a0de-b5780250b094/PersoonReis/$count"])("tk_raw: a 204 for a whole collection or a count is an error: %s", async (path) => {
    mock(() => new Response(null, { status: 204 }));
    expect((await outcome("tk_raw", { path })).isError).toBe(true);
  });

  test.each([{}, { count: true }])("tk_raw: a 204 in place of the second page is an error, and the rows before it are not \"nothing\", %j", async (more) => {
    const path = "Persoon/5273fd25-9818-4ab2-a0de-b5780250b094/PersoonReis";
    const rows = Array.from({ length: 250 }, (_, i) => ({ Bestemming: `b${i}` }));
    const next = `https://gegevensmagazijn.tweedekamer.nl/OData/v5/${path}?$count=true&$skiptoken=Id-x`;
    const calls = mock((u) => (u.search.includes("skiptoken") ? new Response(null, { status: 204 }) : json({ value: rows, "@odata.count": 300, "@odata.nextLink": next })));
    expect((await outcome("tk_raw", { path, top: 300, ...more })).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("tk_raw: another refusal under an entity is not asked again", async () => {
    const calls = mock(() => json({ error: { code: "", message: "The query is not valid" } }, 400));
    expect(await outcome("tk_raw", { path: PERSON, select: "Achternaam" })).toMatchObject({ isError: true, text: expect.stringContaining("The query is not valid") });
    expect(calls).toHaveLength(1);
  });

  test.each([{ count: true }, { filter: "Verwijderd eq false" }])("tk_raw: one entity has no %j, and the server says so", async (option) => {
    entityServer(() => json({ Achternaam: "Jansen" }));
    expect(await outcome("tk_raw", { path: PERSON, ...option })).toMatchObject({ isError: true, text: expect.stringContaining("can be applied only on collections") });
  });

  test.each<[string, string, unknown, string]>([
    ["nothing, for a list", "Zaak", {}, "no rows in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["an entity, for a list", "Zaak", { Nummer: "a" }, "no rows in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["nothing, for one entity", "Zaak(5273fd25-9818-4ab2-a0de-b5780250b094)", {}, "no data in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["null, for one entity", "Zaak(5273fd25-9818-4ab2-a0de-b5780250b094)", null, "no data in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["nothing, under an entity", PERSON, {}, "no rows in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["a count without its rows, under an entity", PERSON, { "@odata.count": 3 }, "no rows in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["a next page without its rows, under an entity", PERSON, { "@odata.nextLink": "https://gegevensmagazijn.tweedekamer.nl/x" }, "no rows in the answer from gegevensmagazijn.tweedekamer.nl"],
    ["an error, under an entity", PERSON, { error: { message: "time limit" } }, "error in the answer from gegevensmagazijn.tweedekamer.nl: time limit"],
  ])("tk_raw: an answer that holds %s, is a failure and is not stored", async (_name, path, body, said) => {
    mock(() => json(body));
    expect(await outcome("tk_raw", { path })).toMatchObject({ isError: true, text: expect.stringContaining(said) });
    mock(() => json({ value: [{ Nummer: "b" }] }));
    expect((await outcome("tk_raw", { path })).isError).toBe(false);
  });

  // the total of a list tool comes from the server; the rows read are no total
  test.each<[string, Record<string, unknown>]>([
    ["tk_agenda", {}],
    ["tk_debate", { query: "zorg" }],
    ["tk_commitments", {}],
    ["tk_dossier", { dossier: "37097" }],
    ["tk_search", { query: "zorg" }],
    ["tk_questions", {}],
    ["tk_motions", {}],
    ["tk_register", { register: "geschenken" }],
    ["tk_speaking_stats", {}],
    ["tk_raw", { path: "Zaak", count: true }],
    ["tk_raw", { path: PERSON, count: true }],
  ])("%s: a list without its count is a failure", async (name, input) => {
    mock(() => json({ value: [] }));
    expect(await outcome(name, input)).toMatchObject({ isError: true, text: expect.stringContaining("no count in the answer from gegevensmagazijn.tweedekamer.nl") });
  });

  test("tk_raw: cached for 15 minutes by path, params and top; an error is not stored", async () => {
    const calls = mock(() => json({ value: [{ Nummer: "a" }] }));
    const input = { path: "Zaak", select: "Nummer" };
    await call("tk_raw", input);
    await call("tk_raw", input);
    expect(calls).toHaveLength(1);
    await call("tk_raw", { ...input, top: 3 });
    await call("tk_raw", { ...input, select: "Id" });
    expect(calls).toHaveLength(3);
    await call("tk_raw", { path: "Persoon/$count" });
    await call("tk_raw", { path: "Persoon/$count" });
    expect(calls).toHaveLength(4);
    await h.session.run(TestClock.adjust("16 minutes"));
    await call("tk_raw", input);
    expect(calls).toHaveLength(5);
    const down = mock(() => new Response("boom", { status: 500 }));
    await expect(call("tk_raw", { path: "Document" })).rejects.toThrow();
    const failed = down.length;
    await expect(call("tk_raw", { path: "Document" })).rejects.toThrow();
    expect(down.length).toBeGreaterThan(failed);
  });

  test.each([404, 500])("tk_raw: a %d reply is never stored; the same error comes out each time", async (status) => {
    const calls = mock(() => json({ error: { code: "", message: "nope" } }, status));
    const first = await outcome("tk_raw", { path: "Zaak" });
    expect(first.isError).toBe(true);
    const n = calls.length;
    const second = await outcome("tk_raw", { path: "Zaak" });
    expect(second.isError).toBe(true);
    expect(second.text).toBe(first.text);
    expect(first.text).toContain(String(status));
    expect(calls.length).toBeGreaterThan(n);
  });

  test("OData 400 → ToolInputError with the server message", async () => {
    allowNonV5Names(); // sends the unknown property `Foo` on purpose
    mock(() => json({ error: { code: "", message: "Could not find a property named 'Foo'." } }, 400));
    await expect(call("tk_count", { entitySet: "Zaak", filter: "Foo eq 1" })).rejects.toThrow(/Could not find a property named 'Foo'/);
  });

  test("upstream 500 → UpstreamError → isError result", async () => {
    const calls = mock(() => new Response("boom", { status: 500 }));
    await expect(call("tk_count", { entitySet: "Zaak" })).rejects.toBeInstanceOf(UpstreamError);
    expect(calls.length).toBe(5); // core reads the first 500 itself (1), then Upstream retries (1 + 3)
    const res = await outcome("tk_parties", {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain("tk upstream error (HTTP 500)");
  });

  test("tk_changes: one count per entity set, in parallel", async () => {
    const calls = mock((url) => json({ "@odata.count": entity(url) === "Zaak" ? 7 : 3, value: [] }));
    expect(await call("tk_changes", { since: "2026-12-14", entitySets: ["Zaak", "Document"] })).toEqual({ Zaak: 7, Document: 3 });
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("ApiGewijzigdOp gt 2026-12-14T00:00:00+01:00");
  });

  test("tk_group_by: $apply with orderby/top outside", async () => {
    const calls = mock(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    expect(await call("tk_group_by", { entitySet: "Zaak", properties: "Soort", top: 3 })).toEqual({
      groepen: 1,
      afgekapt: false,
      rows: [{ Soort: "Motie", n: 5 }],
    });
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
    mock(seatedRoute(rows));
    const r = (await call("tk_composition", { date })) as { zetels: number; fracties: { fractie: string }[] };
    expect(r.zetels).toBe(1);
    expect(r.fracties.map((x) => x.fractie)).toEqual([fractie]);
  });
  test("committee path uses the same boundary", async () => {
    const calls = mock((url) => {
      if (entity(url) === "FractieZetelPersoon") return json({ value: [] });
      if (entity(url) === "CommissieZetelVastPersoon")
        return json({ value: [{ Functie: "Lid", Persoon: { Achternaam: "X" }, CommissieZetel: { Commissie: { NaamNL: "DiZa" } } }] });
      return undefined;
    });
    await call("tk_composition", { date: "2023-12-05", committee: "DiZa" });
    const f = decodeURIComponent(calls.find((c) => c.url.includes("CommissieZetelVastPersoon"))?.url ?? "");
    expect(f).toContain("Van lt 2023-12-06T00:00:00+01:00 and (TotEnMet eq null or TotEnMet ge 2023-12-05T00:00:00+01:00)");
  });
  test("an impossible date is refused by the schema", () => {
    expect(decodes("tk_composition", { date: "2026-02-30" })).toBe(false);
    expect(decodes("tk_votes", { date: "2026-02-30" })).toBe(false);
  });
});

/** Hoofdelijk: JA21's first row is Tegen but its majority is Voor; PVV splits 1–1; SGP has one member absent. */
const HOOFDELIJK_JA21_VOOR = {
  Soort: "Stemmen - aangenomen",
  Tekst: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z10", Soort: "Wetgeving", Onderwerp: "Wet" }],
  Stemming: [
    { Soort: "Tegen", FractieNaam: "JA21" },
    { Soort: "Voor", FractieNaam: "JA21" },
    { Soort: "Voor", FractieNaam: "JA21" },
    { Soort: "Voor", FractieNaam: "PVV" },
    { Soort: "Tegen", FractieNaam: "PVV" },
  ],
};
/** Hoofdelijk where one JA21 member voted Voor but the fractie's majority was Tegen: the server lambda matches it. */
const HOOFDELIJK_JA21_TEGEN = {
  Soort: "Stemmen - verworpen",
  Tekst: "Hoofdelijk",
  Zaak: [{ Nummer: "2026Z11", Soort: "Amendement", Onderwerp: "Am" }],
  Stemming: [
    { Soort: "Voor", FractieNaam: "JA21" },
    { Soort: "Tegen", FractieNaam: "JA21" },
    { Soort: "Tegen", FractieNaam: "JA21" },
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
    mock(route([HOOFDELIJK_JA21_VOOR, HOOFDELIJK_JA21_TEGEN]));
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
    const calls = mock(route([], 6000));
    await expect(call("tk_votes", { since: "2025-01-01", until: "2026-06-30" })).rejects.toThrow(/6000 besluiten/);
    expect(calls).toHaveLength(1); // only the count
    expect(param(new URL(calls[0]?.url ?? ""), "$count")).toBe("true");
  });
  test("only until: the last vote day on or before it", async () => {
    const calls = mock(route([HOOFDELIJK_JA21_VOOR]));
    const r = (await call("tk_votes", { until: "2026-06-05" })) as Record<string, unknown>;
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain("Datum lt 2026-06-06T00:00:00+02:00");
    expect(r.van).toBe("2026-06-02");
    expect(r.tot).toBe("2026-06-02");
  });
  test("top below 100 is honoured", async () => {
    mock(route([HOOFDELIJK_JA21_VOOR, HOOFDELIJK_JA21_TEGEN]));
    const r = (await call("tk_votes", { date: "2026-06-02", top: 1 })) as Record<string, unknown> & { items: unknown[] };
    expect(r.getoond).toBe(1);
    expect(r.besluiten).toBe(2);
    expect(String(r.let_op)).toContain("afgekapt");
  });
  test("outcome accepts the postponement values", () => {
    for (const outcome of ["uitstellen", "aangehouden (al tijdens debat)", "aangenomen"]) expect(decodes("tk_votes", { outcome })).toBe(true);
  });
});

describe("tk_vote: hoofdelijk tally per fractie", () => {
  test("verdeeld, afwezigeLeden and per-member vergissing", async () => {
    mock((url) =>
      entity(url) === "Zaak"
        ? json({
            value: [
              {
                ...ZAAK,
                Besluit: [
                  {
                    Soort: "Stemmen - verworpen",
                    Tekst: "Hoofdelijk",
                    Agendapunt: { Activiteit: { Datum: "2026-06-02T14:00:00+02:00" } },
                    Stemming: [
                      { Soort: "Voor", FractieNaam: "JA21", Naam: "A" },
                      { Soort: "Tegen", FractieNaam: "JA21", Naam: "B", Vergissing: true },
                      { Soort: "Tegen", FractieNaam: "JA21", Naam: "C" },
                      { Soort: "Niet deelgenomen", FractieNaam: "SGP", Naam: "D" },
                      { Soort: "Voor", FractieNaam: "SGP", Naam: "E" },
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
    const calls = mock((url) => (entity(url) === "Zaak" ? json({ value: [ZAAK] }) : undefined));
    await call("tk_vote", { reference: "2026Z26558" });
    expect(param(new URL(calls[0]?.url ?? ""), "$expand")).toContain("$orderby=Agendapunt/Activiteit/Datum");
  });
});

describe("tk_agreement_matrix cap", () => {
  test("too many besluiten → ToolInputError", async () => {
    const calls = mock((url) => (entity(url) === "Besluit" && param(url, "$top") === "0" ? json({ "@odata.count": 20_000, value: [] }) : undefined));
    await expect(call("tk_agreement_matrix", { since: "2020-01-01", until: "2026-06-30" })).rejects.toBeInstanceOf(ToolInputError);
    expect(calls.filter((c) => param(new URL(c.url), "$top") !== "0")).toHaveLength(0);
  });
});

// Member filters resolve the name to Persoon ids first (every word in roepnaam, tussenvoegsel or achternaam), then
// filter on `… in (ids)`: per-word name clauses inside a lambda exceed the server's 100-node $filter limit, and
// Naam holds initials ("C.A.M. van der Plas"), so a full name never matched it.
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
    const calls = mock(persons());
    await call("tk_motions", { member: "Caroline van der Plas" });
    expect(entity(new URL(calls[0]?.url ?? ""))).toBe("Persoon");
    const f = filterOf(calls[0]);
    expect(f).toContain("(contains(tolower(Roepnaam),'caroline') or contains(tolower(Tussenvoegsel),'caroline') or ");
    expect(f).toContain("contains(tolower(Achternaam),'plas'))");
    expect(f).not.toContain("'caroline van der plas'");
    expect(param(new URL(calls[0]?.url ?? ""), "$select")).toBe("Id");
  });
  test("tk_motions: indiener or medeindiener by Persoon id, not the actor name", async () => {
    const calls = mock(persons([], [PLAS, OTHER]));
    await call("tk_motions", { member: "van der plas", party: "BBB", query: "stikstof", outcome: "aangenomen", since: "2024-01-01" });
    const f = filterOf(calls[1]);
    expect(f).toContain(`ZaakActor/any(a: a/Verwijderd eq false and (a/Rol eq 'Indiener' or a/Rol eq 'Medeindiener') and a/Persoon_Id in (${PLAS},${OTHER}))`);
    expect(f).not.toContain("a/Naam");
  });
  // tk_questions: document-tools.test.ts
  test("tk_commitments: inside the ToegezegdAan lambda", async () => {
    const calls = mock(persons());
    await call("tk_commitments", { member: "van der plas", overdue: true, ministry: "landbouw", since: "2020-01-01" });
    expect(filterOf(calls[1])).toContain(`ToegezegdAan/any(t: t/Persoon_Id in (${PLAS}))`);
  });
  test("tk_register: reizen by Persoon_Id, nevenfuncties too (v4 spelled it PersoonId)", async () => {
    const reis = { Doel: "Werkbezoek", Van: "2026-03-01", Persoon: { Roepnaam: "Caroline", Tussenvoegsel: "van der", Achternaam: "Plas" } };
    const calls = mock(persons([reis]));
    const r = (await call("tk_register", { register: "reizen", member: "van der plas" })) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.lid).toBe("Caroline van der Plas");
    expect(filterOf(calls[1])).toContain(`Persoon_Id in (${PLAS})`);
    const calls2 = mock(persons([]));
    await call("tk_register", { register: "nevenfuncties", member: "van der plas" });
    expect(filterOf(calls2.find((c) => entity(new URL(c.url)) === "PersoonNevenfunctie"))).toContain(`Persoon_Id in (${PLAS})`);
  });
  test("no person matches → ToolInputError, nothing else fetched", async () => {
    const calls = mock(persons([], []));
    const err = await call("tk_motions", { member: "xyzzy" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain("xyzzy");
    expect(calls).toHaveLength(1);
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
    await call("tk_motions", { member: "van der plas" });
    expect(calls.filter((c) => entity(new URL(c.url)) === "Persoon")).toHaveLength(1);
  });
  test("a whitespace-only name is refused instead of matching everyone or sending an empty lambda", async () => {
    for (const name of ["tk_questions", "tk_motions", "tk_commitments", "tk_register"]) {
      const input = name === "tk_register" ? { register: "reizen", member: "   " } : { member: "   " };
      expect([name, decodes(name, input)]).toEqual([name, false]);
    }
    expect(decoded("tk_commitments", { member: "  plas " }).member).toBe("plas");
    const calls = mock(() => json({ value: [] }));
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
    const calls = mock(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer", top: 3 })) as { rows: unknown[]; afgekapt: boolean; let_op: string };
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("4");
    expect(r.rows).toEqual([{ Nummer: "z0" }, { Nummer: "z1" }, { Nummer: "z2" }]);
    expect(r.afgekapt).toBe(true);
    expect(r.let_op).toContain("meer rijen");
  });
  test("default top 25 is cut detection too", async () => {
    mock(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer" })) as { rows: unknown[]; afgekapt: boolean };
    expect(r.rows).toHaveLength(25);
    expect(r.afgekapt).toBe(true);
  });
  test("no more rows upstream than top: not cut", async () => {
    mock((url) => (entity(url) === "Zaak" ? json({ value: ROWS.slice(0, Math.min(2, Number(param(url, "$top")))) }) : undefined));
    expect(await call("tk_raw", { path: "Zaak", select: "Nummer", top: 3 })).toEqual([{ Nummer: "z0" }, { Nummer: "z1" }]);
  });
  test("top 250: server paging (no $top), the unfollowed nextLink is the cut", async () => {
    const calls = mock(server);
    const r = (await call("tk_raw", { path: "Zaak", select: "Nummer", top: 250 })) as { rows: unknown[]; afgekapt: boolean };
    expect(calls).toHaveLength(1);
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("");
    expect(r.rows).toHaveLength(250);
    expect(r.afgekapt).toBe(true);
  });
});

describe("$apply paging", () => {
  test("groupBy follows @odata.nextLink (tk_success_rate per lid sees page 2)", async () => {
    const calls = mock((url) => {
      const apply = param(url, "$apply");
      if (!apply) return undefined;
      if (apply.includes("aangenomen") || apply.includes("verworpen")) return json({ value: [] });
      if (param(url, "$skip") === "250") return json({ value: [{ Naam: "B", FractieNaam: "SGP", n: 1 }] });
      return json({
        value: [{ Naam: "A", FractieNaam: "SGP", n: 2 }],
        "@odata.nextLink": `${url.origin}${url.pathname}?$apply=${encodeURIComponent(apply)}&$skip=250`,
      });
    });
    const r = (await call("tk_success_rate", { per: "lid", since: "2026-01-01" })) as { items: { lid: string }[]; let_op?: string };
    expect(r.items.map((i) => i.lid)).toEqual(["A", "B"]);
    expect(r.let_op).toBeUndefined();
    // 3 aggregates (one of 2 pages) + the Fractie rows of the period note
    expect(calls).toHaveLength(5);
  });
  test("groupBy stops at the page cap and says so", async () => {
    const calls = mock((url) =>
      json({ value: [{ Soort: "x", n: 1 }], "@odata.nextLink": `${url.origin}${url.pathname}?$apply=x&$skip=${Number(param(url, "$skip") || 0) + 250}` }),
    );
    const r = (await call("tk_group_by", { entitySet: "Zaak", properties: "Soort" })) as { groepen: number; afgekapt: boolean; rows: unknown[] };
    expect(calls).toHaveLength(10);
    expect(r.afgekapt).toBe(true);
    expect(r.rows).toHaveLength(10);
  });
  test("tk_raw apply: no default cap of 25, $top never above 250, truncation flagged", async () => {
    const calls = mock((url) => {
      const skip = Number(param(url, "$skip") || 0);
      const value = Array.from({ length: 250 }, (_, i) => ({ k: skip + i, n: 1 }));
      return json({ value, "@odata.nextLink": `${url.origin}${url.pathname}?$apply=x&$skip=${skip + 250}` });
    });
    const big = (await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))", top: 300 })) as { rows: unknown[]; afgekapt: boolean };
    expect(param(new URL(calls[0]?.url ?? ""), "$top")).toBe("");
    expect(big.rows).toHaveLength(300);
    expect(big.afgekapt).toBe(true);
    const calls2 = mock(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    expect(await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))" })).toEqual([{ Soort: "Motie", n: 5 }]);
    expect(param(new URL(calls2[0]?.url ?? ""), "$top")).toBe("");
    const calls3 = mock(() => json({ value: [{ Soort: "Motie", n: 5 }] }));
    await call("tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as n))", top: 10 });
    expect(param(new URL(calls3[0]?.url ?? ""), "$top")).toBe("10");
  });
});

describe("soft-deleted rows and nested truncation", () => {
  test("single-key lookups filter Verwijderd on the root and on expanded collections", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Zaak") return json({ value: [{ Nummer: "2026Z26558" }] });
      if (e === "Document") return json({ value: [{ Id: "d1", Nummer: "2026D61434" }] });
      if (e === "Activiteit") return json({ "@odata.count": 1, value: [{ Nummer: "2026A00692", ActiviteitActor: [], Agendapunt: [], Zaak: [] }] });
      return undefined;
    });
    // tk_case and tk_document: document-tools.test.ts
    await call("tk_debate", { query: "2026A00692" });
    for (const c of calls) expect(param(new URL(c.url), "$filter")).toStartWith("Verwijderd eq false and ");
  });
  test("tk_commitments expands Activiteit without soft-deleted rows", async () => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_commitments", {});
    expect(param(new URL(calls[0]?.url ?? ""), "$expand")).toContain("Activiteit($filter=Verwijderd eq false;");
  });
});

describe("tk_transcript skips other versions of a vergadering without the activiteit", () => {
  test("one download per vergadering", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Commissiedebat" }] });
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
            {
              Id: "vg2",
              Titel: "35e vergadering",
              Soort: "Plenair",
              Verslag: [{ Id: "vs3", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }],
            },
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

describe("agenda top", () => {
  test("tk_agenda honours a top below 100; default stays 100", async () => {
    const calls = mock(() => json({ "@odata.count": 0, value: [] }));
    await call("tk_agenda", { since: "2026-12-17", top: 10 });
    await call("tk_agenda", { since: "2026-12-17" });
    // limit + 1: the extra row tells a cut list
    expect(calls.map((c) => param(new URL(c.url), "$top"))).toEqual(["11", "101"]);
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
    return mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            {
              Id: "vg",
              Titel: "35e vergadering",
              Soort: "Plenair",
              Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }],
            },
          ],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      if (url.pathname === "/api/agenda/2026-12-09") return json({ debates: agenda });
      if (url.pathname === `/api/debates/${PLEN.id}`)
        return json({ ...PLEN, video: { catchup: { vodUrl: "https://vod.example/plenairezaal/index.m3u8?hd=1" } } });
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
    mock((url) => {
      if (url.host === "cdn.debatdirect.tweedekamer.nl") return json({ message: "boom" }, 503);
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            {
              Id: "vg",
              Titel: "35e vergadering",
              Soort: "Plenair",
              Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }],
            },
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

  test("Debat Direct cut off (breaker open): the transcript still comes back, video says until when", async () => {
    mock((url) => {
      if (url.host === "cdn.debatdirect.tweedekamer.nl") return json({ message: "boom" }, 503);
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Energieraad", Soort: "Plenair debat" }] });
      if (e === "Vergadering")
        return json({
          value: [{ Id: "vg", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:08:03" }] }],
        });
      if (e === "Verslag/vs1/resource") return text(fixture("vlos-sample.xml"), 200, "application/xml");
      return undefined;
    });
    // 5 counted failures within 60 s open the tk-debatdirect breaker; the 6th call meets it open
    for (let i = 0; i < 5; i++) await call("tk_transcript", { activity: "2026A09195", video: true, maxChars: 500 });
    const ddCalls = h.calls.filter((c) => c.url.includes("debatdirect")).length;
    const r = (await call("tk_transcript", { activity: "2026A09195", video: true, maxChars: 500 })) as T;
    expect(h.calls.filter((c) => c.url.includes("debatdirect")).length).toBe(ddCalls); // cut off: not asked again
    expect(r.speeches.length).toBeGreaterThan(0);
    expect(String(r.video?.fout)).toMatch(/^Debat Direct \(experimental API\) unavailable: cut off after repeated failures, retry in \d+ s$/);
    expect(r.video?.licentie).toBe(LICENTIE);
  });

  test("without video no Debat Direct request is made", async () => {
    const calls = route([PLEN]);
    const r = (await call("tk_transcript", { activity: "2026A09195", maxChars: 500 })) as T;
    expect(r.video).toBeUndefined();
    expect(calls.some((c) => c.url.includes("debatdirect"))).toBe(false);
  });
});

describe("the Kamer agenda is never more than 1 h stale", () => {
  function storedAgenda(): Promise<CacheRow[]> {
    return run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const keys = (yield* store.query("tk", "SELECT key FROM entries WHERE key LIKE 'list:%/Activiteit?%'")) as { key: string }[];
        const out: CacheRow[] = [];
        for (const k of keys) {
          const row = yield* store.get("tk", k.key);
          if (row) out.push(row);
        }
        return out;
      }),
    );
  }
  /** Move stored rows `ageMs` into the past, keeping their fresh and stale spans. */
  function age(rows: readonly CacheRow[], ageMs: number): Promise<void> {
    const now = Date.now();
    return run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        for (const r of rows) {
          const shift = now - ageMs - r.fetchedAt;
          yield* store.put("tk", { ...r, body: r.read()!, fetchedAt: r.fetchedAt + shift, freshUntil: r.freshUntil + shift, staleUntil: r.staleUntil + shift });
        }
      }),
    );
  }

  test("fetched on every call; a stored copy answers a failure for an hour, not longer", async () => {
    const AGENDA = { "@odata.count": 1, value: [{ Nummer: "2026A1", Soort: "Plenair debat", Datum: "2026-12-17T00:00:00+01:00", Status: "Gepland" }] };
    const calls = mock(() => json(AGENDA));
    const first = await outcome("tk_agenda", { since: "2026-12-17" });
    expect(first.isError).toBe(false);
    await outcome("tk_agenda", { since: "2026-12-17" });
    expect(calls).toHaveLength(2); // TTL 0: never served from the cache while upstream answers
    const stored = await storedAgenda();
    expect(stored).toHaveLength(1);
    for (const r of stored) {
      expect(r.freshUntil).toBe(r.fetchedAt);
      expect(r.staleUntil - r.fetchedAt).toBe(AGENDA_STALE_S * 1000);
    }
    await age(stored, 50 * 60_000);
    mock(() => new Response("down", { status: 503 }));
    const stale = await outcome("tk_agenda", { since: "2026-12-17" });
    expect(stale.isError).toBe(false);
    expect(stale.text).toBe(first.text);
    expect(stale.stale[0]).toMatch(/^stale: tk data from .*HTTP 503/);
    await age(await storedAgenda(), 2 * 3_600_000);
    const gone = await outcome("tk_agenda", { since: "2026-12-17" });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("HTTP 503");
  });
});

describe("Debat Direct staleness", () => {
  function stored(key: string): Promise<CacheRow | undefined> {
    return run(Effect.flatMap(Effect.service(CacheStore), (store) => store.get("tk", key)));
  }
  test("a running day stands in for 1 h at most; a settled day keeps the default class (30 days)", async () => {
    const today = todayAms();
    mock((url) => (url.pathname.startsWith("/api/agenda/") ? json({ debates: [] }) : undefined));
    await run(ddAgenda(today));
    await run(ddAgenda("2020-01-06"));
    const live = await stored(`dd:/agenda/${today}`);
    const settled = await stored("dd:/agenda/2020-01-06");
    expect(live && live.staleUntil - live.fetchedAt).toBe(DD_LIVE_STALE_S * 1000);
    expect(settled && settled.staleUntil - settled.fetchedAt).toBe(2_592_000 * 1000);
  });
});

describe("tk_composition party names", () => {
  const seat = (af: string, naam: string, persoon: string) => ({
    Persoon_Id: persoon,
    Persoon: { Achternaam: persoon },
    FractieZetel: { Fractie: { Afkorting: af, NaamNL: naam } },
  });
  const seats = [seat("GroenLinks-PvdA", "GroenLinks-PvdA", "p1"), seat("SGP", "Staatkundig Gereformeerde Partij", "p2")];
  const member = (id: string) => ({ Persoon_Id: id, Persoon: { Achternaam: id }, CommissieZetel: { Commissie: { NaamNL: "DiZa" } } });
  function route(url: URL) {
    const e = entity(url);
    if (e === "Fractie") return json({ value: seats.map((s) => ({ Id: s.Persoon_Id, ...s.FractieZetel.Fractie })) });
    if (e === "CommissieZetelVastPersoon") return json({ value: [member("p1"), member("p2")] });
    if (e !== "FractieZetelPersoon") return undefined;
    const f = /Afkorting eq '([^']+)'/.exec(param(url, "$filter"))?.[1];
    return json({ value: f ? seats.filter((s) => s.FractieZetel.Fractie.Afkorting === f) : seats });
  }

  test("a common variant resolves, as the other tools do", async () => {
    mock((u) => route(new URL(u)));
    const r = (await call("tk_composition", { date: "2024-03-01", party: "GL-PvdA" })) as { zetels: number; fracties: { fractie: string }[] };
    expect(r.zetels).toBe(1);
    expect(r.fracties.map((f) => f.fractie)).toEqual(["GroenLinks-PvdA"]);
  });

  test("an unknown name is an error, with and without committee", async () => {
    mock((u) => route(new URL(u)));
    await expect(call("tk_composition", { date: "2024-03-01", party: "Nietbestaand" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(call("tk_composition", { date: "2024-03-01", party: "Nietbestaand", committee: "DiZa" })).rejects.toBeInstanceOf(ToolInputError);
  });

  test("committee with party: that fractie's members only, with their fractie", async () => {
    mock((u) => route(new URL(u)));
    for (const party of ["SGP", "gereformeerde"]) {
      const r = (await call("tk_composition", { date: "2024-03-01", party, committee: "DiZa" })) as { commissies: Record<string, unknown[]> };
      expect(r.commissies.DiZa).toEqual([{ naam: "p2", fractie: "SGP", functie: null }]);
    }
  });
});
