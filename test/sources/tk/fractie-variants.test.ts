/**
 * Fractie variants through the tools (issue #72): an input that finds nothing is resolved against the Fractie rows or
 * the names used at the votes, and the call runs again under the resolved name. Calls that work send no lookup.
 */
import { describe, expect, test } from "bun:test";
import { json } from "../../support/effect.ts";
import { call, inputError, mock, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

const FRACTIES = [
  { Id: "f1", Afkorting: "GL", NaamNL: "GroenLinks" },
  { Id: "f2", Afkorting: "GroenLinks-PvdA", NaamNL: "GroenLinks-PvdA" },
  { Id: "f3", Afkorting: "PvdD", NaamNL: "Partij voor de Dieren" },
  { Id: "f4", Afkorting: "ChristenUnie", NaamNL: "ChristenUnie" },
  { Id: "f5", Afkorting: "PVV", NaamNL: "Partij voor de Vrijheid" },
  { Id: "f6", Afkorting: "SGP", NaamNL: "Staatkundig Gereformeerde Partij" },
];
const STEMNAMEN = ["GroenLinks", "GroenLinks-PvdA", "PvdD", "ChristenUnie", "PVV", "SGP", "NSC"];

/** Requests that only look names up. */
function lookups(calls: readonly { url: string }[]): string[] {
  return calls.map((c) => new URL(c.url)).filter((u) => entity(u) === "Fractie" || param(u, "$apply").includes("groupby((FractieNaam)")).map((u) => entity(u));
}

/** The name lookups: Fractie rows, and the distinct FractieNaam of Stemming and ZaakActor. */
function nameLookup(url: URL) {
  if (entity(url) === "Fractie") return json({ value: FRACTIES });
  const apply = param(url, "$apply");
  if (apply.includes("groupby((FractieNaam)") && (entity(url) === "Stemming" || apply.includes("FractieNaam ne null")))
    return json({ value: STEMNAMEN.map((FractieNaam) => ({ FractieNaam, n: 10 })) });
  return undefined;
}

describe("tk_members", () => {
  const klaver = {
    Id: "p1",
    Roepnaam: "Jesse",
    Achternaam: "Klaver",
    FractieZetelPersoon: [{ Functie: "Lid", FractieZetel: { Id: "z", Fractie: { Afkorting: "GroenLinks-PvdA" } } }],
  };
  const route = (url: URL) => {
    if (entity(url) === "Persoon") return json({ value: param(url, "$filter").includes("Afkorting eq 'GroenLinks-PvdA'") ? [klaver] : [] });
    return nameLookup(url);
  };

  test.each(["GL-PvdA", "groenlinks pvda"])("%j runs again under GroenLinks-PvdA, like a direct call", async (variant) => {
    const calls = mock(route);
    const viaVariant = await call("tk_members", { party: variant });
    expect(calls.map((c) => entity(new URL(c.url)))).toEqual(["Persoon", "Fractie", "Persoon"]);
    expect(decodeURIComponent(calls[0]?.url ?? "")).toContain(`Afkorting eq '${variant}'`);
    expect(decodeURIComponent(calls[2]?.url ?? "")).toContain("Afkorting eq 'GroenLinks-PvdA'");
    expect(await call("tk_members", { party: "GroenLinks-PvdA" })).toEqual(viaVariant);
    expect((viaVariant as { naam: string }[])[0]?.naam).toBe("Jesse Klaver");
  });

  test("a full name resolves to its afkorting", async () => {
    mock((url) => (entity(url) === "Persoon" && param(url, "$filter").includes("Afkorting eq 'PvdD'") ? json({ value: [{ ...klaver, Id: "p2" }] }) : route(url)));
    expect(((await call("tk_members", { party: "Partij voor de Dieren" })) as unknown[]).length).toBe(1);
  });

  test("nothing matches: the first line stays, the hint adds suggestions", async () => {
    mock(route);
    const near = await inputError("tk_members", { party: "Christenunie2" });
    expect(near.message).toBe('no current members for fractie "Christenunie2"');
    expect(near.hint).toBe('Did you mean "ChristenUnie"? Use the exact afkorting from tk_parties (case-sensitive).');
    const far = await inputError("tk_members", { party: "Forum voor Democratie" });
    expect(far.message).toBe('no current members for fractie "Forum voor Democratie"');
    expect(far.hint).toBe("Use the exact afkorting from tk_parties (case-sensitive).");
  });

  test("an existing afkorting without members keeps today's error", async () => {
    mock(route);
    const e = await inputError("tk_members", { party: "SGP" });
    expect(e.message).toBe('no current members for fractie "SGP"');
    expect(e.hint).toBe("Use the exact afkorting from tk_parties (case-sensitive).");
  });

  test("a variant that resolves to a fractie without members names the resolved fractie", async () => {
    mock((url) => (entity(url) === "Persoon" ? json({ value: [] }) : nameLookup(url)));
    const e = await inputError("tk_members", { party: "groenlinks pvda" });
    expect(e.message).toBe('no current members for fractie "GroenLinks-PvdA"');
    expect(e.hint).toBe("Use the exact afkorting from tk_parties (case-sensitive).");
  });

  test("a working call sends no lookup", async () => {
    const calls = mock((url) => (entity(url) === "Persoon" ? json({ value: [klaver] }) : nameLookup(url)));
    await call("tk_members", { party: "GroenLinks-PvdA" });
    expect(lookups(calls)).toEqual([]);
  });
});

describe("tk_voting_behaviour", () => {
  /** The party's counts: only the name used at the vote has rows; the comparison counts need both names. */
  function route(url: URL) {
    const filter = param(url, "$filter");
    const apply = param(url, "$apply");
    if (entity(url) === "Stemming" && apply.includes("groupby((Soort,Vergissing)")) {
      const mine = apply.includes("'GroenLinks-PvdA'") || apply.includes("'PVV'");
      return json({ value: mine ? [{ Soort: "Voor", n: 8 }, { Soort: "Tegen", n: 2 }] : [] });
    }
    if (entity(url) === "Stemming" && !apply) {
      const joint = filter.includes("'ChristenUnie'");
      return json({ "@odata.count": joint ? (filter.includes("$it/Soort") ? 3 : 4) : 0, value: [] });
    }
    if (entity(url) === "Besluit") return json({ value: [] });
    return nameLookup(url);
  }
  const PAST = { since: "2026-09-01", until: "2026-10-01" };

  test("the party is resolved when it has no votes, and the answer equals a direct call", async () => {
    const calls = mock(route);
    const viaVariant = (await call("tk_voting_behaviour", { party: "GL-PvdA", ...PAST })) as Record<string, unknown>;
    expect(viaVariant.fractie).toBe("GroenLinks-PvdA");
    expect(viaVariant.stemmen).toEqual({ Voor: 8, Tegen: 2 });
    expect(lookups(calls).length).toBeGreaterThan(0);
    expect(await call("tk_voting_behaviour", { party: "GroenLinks-PvdA", ...PAST })).toEqual(viaVariant);
  });

  test("compareWith is resolved when the comparison has no joint votes", async () => {
    mock(route);
    const r = (await call("tk_voting_behaviour", { party: "PVV", compareWith: "cu", ...PAST })) as { vergelijk: Record<string, unknown> };
    expect(r.vergelijk).toEqual({ met: "ChristenUnie", gezamenlijkeStemmingen: 4, gelijk: 3, percentageGelijk: 75 });
  });

  test("a party nothing matches is an input error with suggestions", async () => {
    mock(route);
    const e = await inputError("tk_voting_behaviour", { party: "Christenunie2", ...PAST });
    expect(e.message).toBe('no fractie matches "Christenunie2"');
    expect(e.hint).toBe('Did you mean "ChristenUnie"? Use the fractie name as at the votes (tk_parties afkorting for current fracties).');
  });

  test("a name used at the vote with no votes in the period keeps today's empty answer", async () => {
    mock(route);
    const r = (await call("tk_voting_behaviour", { party: "NSC", ...PAST })) as { stemmen: unknown; let_op?: string };
    expect(r.stemmen).toEqual({});
    expect(r.let_op).toContain("geen stemmen gevonden");
  });

  test("a working call sends no name lookup", async () => {
    const calls = mock(route);
    await call("tk_voting_behaviour", { party: "PVV", compareWith: "ChristenUnie", ...PAST });
    // the Fractie rows carry the start and end days for the period note (cached a day)
    expect(lookups(calls)).toEqual(["Fractie"]);
  });
});

describe("tk_voting_behaviour: a case variant counts every vote", () => {
  /** The API compares FractieNaam case-insensitively, so the handopsteken counts match for any case. */
  function route(url: URL) {
    const apply = param(url, "$apply");
    if (entity(url) === "Stemming" && apply.includes("groupby((Soort,Vergissing)")) return json({ value: [{ Soort: "Voor", n: 5 }, { Soort: "Tegen", n: 2 }] });
    if (entity(url) === "Besluit")
      return json({
        value: [
          {
            Id: "h1",
            Soort: "Stemmen - aangenomen",
            Tekst: "Hoofdelijk",
            Zaak: [],
            Stemming: [
              { Soort: "Voor", FractieNaam: "PvdD", Naam: "A" },
              { Soort: "Voor", FractieNaam: "PvdD", Naam: "B" },
              { Soort: "Tegen", FractieNaam: "PvdD", Naam: "C" },
            ],
          },
        ],
      });
    return nameLookup(url);
  }
  const PAST = { since: "2026-09-01", until: "2026-10-01" };

  test("the exact name and a lower-case variant count the same, and the hoofdelijke vote is in", async () => {
    mock(route);
    const exact = (await call("tk_voting_behaviour", { party: "PvdD", ...PAST })) as { stemmen: Record<string, number>; hoofdelijk: { gesplitst: number } };
    const lower = (await call("tk_voting_behaviour", { party: "pvdd", ...PAST })) as typeof exact & { fractie: string };
    expect(exact.stemmen).toEqual({ Voor: 6, Tegen: 2 });
    expect(lower.stemmen).toEqual(exact.stemmen);
    expect(lower.hoofdelijk).toEqual(exact.hoofdelijk);
    expect(lower.fractie).toBe("pvdd");
  });
});

describe("tk_votes", () => {
  const besluit = {
    Id: "b1",
    Soort: "Stemmen - aangenomen",
    Tekst: "Met handopsteken",
    Stemming: [
      { Soort: "Voor", FractieNaam: "GroenLinks-PvdA", FractieGrootte: 20 },
      { Soort: "Tegen", FractieNaam: "PVV", FractieGrootte: 37 },
    ],
    Zaak: [{ Nummer: "2026Z1", Soort: "Motie", Onderwerp: "Stikstof" }],
  };
  const route = (url: URL) => (entity(url) === "Besluit" ? json({ "@odata.count": 1, value: [besluit] }) : nameLookup(url));

  test("a party without a position in any item is resolved and the votes are read again", async () => {
    const calls = mock(route);
    const r = (await call("tk_votes", { date: "2026-12-10", party: "GL-PvdA" })) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.["GroenLinks-PvdA"]).toBe("Voor");
    expect(r.items[0]).not.toHaveProperty("GL-PvdA");
    expect(lookups(calls).length).toBeGreaterThan(0);
    expect(await call("tk_votes", { date: "2026-12-10", party: "GroenLinks-PvdA" })).toEqual(r);
  });

  test("a case variant is resolved to the name the rows carry", async () => {
    mock(route);
    const r = (await call("tk_votes", { date: "2026-12-10", party: "pvv" })) as { items: Record<string, unknown>[] };
    expect(r.items[0]?.PVV).toBe("Tegen");
    expect(r.items[0]).not.toHaveProperty("pvv");
  });

  test("nothing matches: an input error", async () => {
    mock(route);
    const e = await inputError("tk_votes", { date: "2026-12-10", party: "Forum voor Democratie" });
    expect(e.message).toBe('no fractie matches "Forum voor Democratie"');
  });

  test("a working call sends no name lookup", async () => {
    const calls = mock(route);
    await call("tk_votes", { date: "2026-12-10", party: "PVV" });
    // the Fractie rows carry the start and end days for the period note (cached a day)
    expect(lookups(calls)).toEqual(["Fractie"]);
  });
});

describe("tk_agreement_matrix", () => {
  const besluit = {
    Soort: "Stemmen - aangenomen",
    Stemming: [
      { FractieNaam: "GroenLinks-PvdA", Soort: "Voor" },
      { FractieNaam: "PVV", Soort: "Voor" },
      { FractieNaam: "SGP", Soort: "Tegen" },
    ],
  };
  const route = (url: URL) => (entity(url) === "Besluit" ? json({ "@odata.count": 1, value: [besluit] }) : nameLookup(url));
  const DAY = { since: "2026-12-02", until: "2026-12-02", handRaiseOnly: true };

  test("parties missing from the fetched rows are resolved locally, without a second fetch", async () => {
    const calls = mock(route);
    const r = (await call("tk_agreement_matrix", { ...DAY, parties: ["GL-PvdA", "PVV"] })) as { overeenstemming: Record<string, unknown> };
    expect(Object.keys(r.overeenstemming).sort()).toEqual(["GroenLinks-PvdA", "PVV"]);
    expect(calls.filter((c) => entity(new URL(c.url)) === "Besluit").length).toBe(2); // the count and the one chunk
    expect(await call("tk_agreement_matrix", { ...DAY, parties: ["GroenLinks-PvdA", "PVV"] })).toEqual(r);
  });

  test("two missing names load the name lookups once", async () => {
    const calls = mock(route);
    await call("tk_agreement_matrix", { ...DAY, parties: ["GL-PvdA", "GL PvdA", "PVV"] });
    expect(lookups(calls).sort()).toEqual(["Fractie", "Stemming", "ZaakActor"]);
  });

  test("a case variant of a name in the rows is kept under the row's name", async () => {
    mock(route);
    const r = (await call("tk_agreement_matrix", { ...DAY, parties: ["pvv", "SGP"] })) as { overeenstemming: Record<string, unknown> };
    expect(Object.keys(r.overeenstemming).sort()).toEqual(["PVV", "SGP"]);
  });

  test("a name nothing matches is an input error", async () => {
    mock(route);
    const e = await inputError("tk_agreement_matrix", { ...DAY, parties: ["Forum voor Democratie", "PVV"] });
    expect(e.message).toBe('no fractie matches "Forum voor Democratie"');
  });

  test("names present in the rows send no name lookup", async () => {
    const calls = mock(route);
    await call("tk_agreement_matrix", { ...DAY, parties: ["SGP", "PVV"] });
    // the Fractie rows carry the start and end days for the period note (cached a day)
    expect(lookups(calls)).toEqual(["Fractie"]);
  });
});

describe("tk_motions", () => {
  const zaak = { Id: "z1", Nummer: "2026Z1", Soort: "Motie", Onderwerp: "Stikstof", Datum: "2026-12-01T00:00:00+01:00" };
  const route = (url: URL) => {
    if (entity(url) === "Zaak") return json(param(url, "$filter").includes("FractieNaam eq 'GroenLinks-PvdA'") ? { "@odata.count": 1, value: [zaak] } : { "@odata.count": 0, value: [] });
    return nameLookup(url);
  };

  test("an empty answer for GL-PvdA runs again under the resolved name", async () => {
    const calls = mock(route);
    const r = (await call("tk_motions", { party: "GL-PvdA", top: 5 })) as { getoond: number };
    expect(r.getoond).toBe(1);
    expect(await call("tk_motions", { party: "GroenLinks-PvdA", top: 5 })).toEqual(r);
    expect(lookups(calls).length).toBeGreaterThan(0);
  });

  test("nothing matches: an input error; a name that is right keeps its empty answer", async () => {
    mock(route);
    expect((await inputError("tk_motions", { party: "Forum voor Democratie" })).message).toBe('no fractie matches "Forum voor Democratie"');
    expect(((await call("tk_motions", { party: "NSC" })) as { items: unknown[] }).items).toEqual([]);
  });

  test("a working call sends no name lookup", async () => {
    const calls = mock((url) => (entity(url) === "Zaak" ? json({ "@odata.count": 1, value: [zaak] }) : nameLookup(url)));
    await call("tk_motions", { party: "PVV" });
    // the Fractie rows carry the start and end days for the period note (cached a day)
    expect(lookups(calls)).toEqual(["Fractie"]);
  });
});

describe("tk_ranking", () => {
  const route = (url: URL) => {
    const apply = param(url, "$apply");
    if (entity(url) === "ZaakActor" && !apply.includes("FractieNaam ne null"))
      return json({ value: apply.includes("FractieNaam eq 'GroenLinks-PvdA'") ? [{ Naam: "Klaver", FractieNaam: "GroenLinks-PvdA", n: 3 }] : [] });
    return nameLookup(url);
  };

  test("an empty answer for GL-PvdA runs again under the resolved name", async () => {
    mock(route);
    const r = (await call("tk_ranking", { party: "GL-PvdA", since: "2026-01-01" })) as { items: unknown[] };
    expect(r.items).toEqual([{ lid: "Klaver", fractie: "GroenLinks-PvdA", aantal: 3 }]);
    expect(await call("tk_ranking", { party: "GroenLinks-PvdA", since: "2026-01-01" })).toEqual(r);
  });

  test("nothing matches: an input error", async () => {
    mock(route);
    expect((await inputError("tk_ranking", { party: "Forum voor Democratie", since: "2026-01-01" })).message).toBe('no fractie matches "Forum voor Democratie"');
  });

  test("a working call sends no name lookup", async () => {
    const calls = mock((url) => (entity(url) === "ZaakActor" ? json({ value: [{ Naam: "A", FractieNaam: "PVV", n: 2 }] }) : nameLookup(url)));
    await call("tk_ranking", { party: "PVV", since: "2026-01-01" });
    // the Fractie rows carry the start and end days for the period note (cached a day)
    expect(lookups(calls)).toEqual(["Fractie"]);
  });
});
