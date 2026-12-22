// Offline: server aggregates, document lookups, past compositions and the hoofdelijk reader are cached / shared.
import { describe, expect, test } from "bun:test";
import { TestClock } from "effect/testing";
import { json, text } from "../../support/effect.ts";
import { call, h, mock, useSession } from "./harness.ts";
import { entity, fixture, param } from "./tk-helpers.ts";

useSession();

const PAST = { since: "2025-01-01", until: "2025-03-31" };

describe("aggregates", () => {
  test("tk_voting_behaviour twice makes its aggregate requests once", async () => {
    const calls = mock((url) => {
      if (entity(url) === "Stemming") return json({ value: [{ Soort: "Voor", n: 3 }] });
      if (entity(url) === "Besluit" || entity(url) === "Fractie") return json({ value: [] });
      return undefined;
    });
    const first = await call("tk_voting_behaviour", { party: "PVV", ...PAST });
    const n = calls.length;
    expect(n).toBeGreaterThan(0);
    expect(await call("tk_voting_behaviour", { party: "PVV", ...PAST })).toEqual(first);
    expect(calls).toHaveLength(n);
  });

  test("tk_voting_behaviour with compareWith twice makes its counts and aggregates once", async () => {
    const calls = mock((url) => {
      if (entity(url) === "Stemming") return json(param(url, "$top") === "0" ? { "@odata.count": 4, value: [] } : { value: [{ Soort: "Voor", n: 3 }] });
      if (entity(url) === "Besluit" || entity(url) === "Fractie") return json({ value: [] });
      return undefined;
    });
    const first = await call("tk_voting_behaviour", { party: "PVV", compareWith: "VVD", ...PAST });
    const n = calls.length;
    expect(calls.filter((c) => param(new URL(c.url), "$top") === "0")).toHaveLength(2);
    expect(await call("tk_voting_behaviour", { party: "PVV", compareWith: "VVD", ...PAST })).toEqual(first);
    expect(calls).toHaveLength(n);
  });

  test("the two hoofdelijk readers share one request", async () => {
    const besluit = {
      Id: "b1",
      Soort: "Stemmen - aangenomen",
      Zaak: [{ Nummer: "2025Z1", Onderwerp: "Motie" }],
      Stemming: [
        { Naam: "A", FractieNaam: "PVV", Soort: "Voor" },
        { Naam: "B", FractieNaam: "PVV", Soort: "Tegen" },
        { Naam: "C", FractieNaam: "PVV", Soort: "Voor" },
      ],
    };
    const calls = mock((url) => (entity(url) === "Besluit" ? json({ value: [besluit] }) : url.search.includes("$apply") ? json({ value: [] }) : undefined));
    const behaviour = (await call("tk_voting_behaviour", { party: "PVV", ...PAST })) as { hoofdelijk?: { stemmingen: number } };
    const dissenters = (await call("tk_dissenters", PAST)) as { hoofdelijkeStemmingen: number; metAfwijkers: number };
    const reads = calls.filter((c) => new URL(c.url).pathname.endsWith("/Besluit") && param(new URL(c.url), "$filter").includes("Hoofdelijk"));
    expect(reads).toHaveLength(1);
    const expand = param(new URL(reads[0]?.url ?? ""), "$expand");
    expect(expand).toContain("Zaak(");
    expect(expand).toContain("$select=Naam,FractieNaam,Soort,Vergissing)");
    expect(behaviour.hoofdelijk?.stemmingen).toBe(1);
    expect(dissenters.hoofdelijkeStemmingen).toBe(1);
    expect(dissenters.metAfwijkers).toBe(1);
  });
});

describe("document lookups", () => {
  test("tk_text page 2 does not resolve the document again", async () => {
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
    const calls = mock((url) => {
      if (entity(url) === "Document") return json({ value: [doc] });
      if (entity(url) === "DocumentPublicatie/pub1/resource") return text(fixture("motie-kst-37020-XIV-87.xml"), 200, "application/xml");
      return undefined;
    });
    await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 100 });
    await call("tk_text", { reference: "37020-XIV nr 87", maxChars: 100, offset: 100 });
    expect(calls.filter((c) => new URL(c.url).pathname.endsWith("/Document"))).toHaveLength(1);
  });
});

describe("document lookups that find nothing", () => {
  test("an empty answer is not remembered: the next call finds the document that appeared", async () => {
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
    let rows: unknown[] = [];
    const calls = mock((url) => {
      if (entity(url) === "Document") return json({ value: rows });
      if (entity(url) === "DocumentPublicatie/pub1/resource") return text(fixture("motie-kst-37020-XIV-87.xml"), 200, "application/xml");
      return undefined;
    });
    await expect(call("tk_text", { reference: "2026D61434" })).rejects.toThrow(/no document found/);
    rows = [doc];
    const found = (await call("tk_text", { reference: "2026D61434" })) as { tekst?: string };
    expect(found.tekst).toBeTruthy();
    expect(calls.filter((c) => new URL(c.url).pathname.endsWith("/Document"))).toHaveLength(2);
  });
});

describe("tk_composition", () => {
  const server = (url: URL): Response | undefined => (entity(url) === "FractieZetelPersoon" ? json({ value: [] }) : undefined);

  test("a past date is cached for weeks", async () => {
    const calls = mock(server);
    await call("tk_composition", { date: "2024-05-01" });
    await h.session.run(TestClock.adjust("29 days"));
    await call("tk_composition", { date: "2024-05-01" });
    expect(calls).toHaveLength(1);
  });

  test("a commissie's members on a past date are cached for weeks too", async () => {
    const calls = mock((url) => (entity(url) === "FractieZetelPersoon" ? json({ value: [] }) : entity(url) === "CommissieZetelVastPersoon" ? json({ value: [{ Persoon_Id: "p1", Functie: "Lid", CommissieZetel: { Commissie: { NaamNL: "Digitale Zaken" } } }] }) : undefined));
    await call("tk_composition", { date: "2024-05-01", committee: "DiZa" });
    await h.session.run(TestClock.adjust("29 days"));
    await call("tk_composition", { date: "2024-05-01", committee: "DiZa" });
    expect(calls).toHaveLength(2);
  });

  test("today is not kept long", async () => {
    const calls = mock(server);
    await call("tk_composition", {});
    await h.session.run(TestClock.adjust("7 hours"));
    await call("tk_composition", {});
    expect(calls).toHaveLength(2);
  });
});
