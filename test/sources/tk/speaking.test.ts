// Offline: tk_speaking_stats (words spoken per fractie or lid over the debates on a subject) and its VLOS word counts.
import { describe, expect, test } from "bun:test";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { MAX_SPEAKING_DEBATES, speakingRows } from "../../../src/sources/tk/tools/speaking.ts";
import { parseVlos, wordsPerActiviteit } from "../../../src/sources/tk/xml.ts";
import { json, text } from "../../support/effect.ts";
import { call, mock, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

function speech(tag: string, aanhef: string, naam: string, who: string, words: string, voorzitter = false, id?: string): string {
  const header = `${aanhef} ${naam}:`;
  return (
    `<${tag}><spreker${id ? ` objectid="${id}"` : ""}><aanhef>${aanhef}</aanhef><verslagnaam>${naam}</verslagnaam>${who}</spreker>` +
    (voorzitter ? "<isvoorzitter>true</isvoorzitter>" : "") +
    `<tekst><alinea><alineaitem>${header}</alineaitem></alinea><alinea><alineaitem>${words}</alineaitem></alinea></tekst>`
  );
}

const PVV = "<fractie>PVV</fractie>";
const D66 = "<fractie>D66</fractie>";
const MINISTER = "<functie>minister van Klimaat en Groene Groei</functie>";

/** Two debates in one plenary verslag: speeches, an interruption, the chair and a minister. */
const VLOS =
  '<?xml version="1.0"?><vlosCoreDocument><vergadering soort="Plenair"><titel>35e vergadering</titel>' +
  '<activiteit soort="Plenair debat" objectid="a1"><parlisid>2025A00001</parlisid>' +
  speech("woordvoerder", "De heer", "Jansen", PVV, "een twee  drie\nvier") +
  speech("interrumpant", "Mevrouw", "Bos", D66, "vijf zes") +
  "</interrumpant></woordvoerder>" +
  speech("woordvoerder", "De", "voorzitter", "", "dank u wel collega's", true) +
  "</woordvoerder>" +
  speech("woordvoerder", "Minister", "Hermans", MINISTER, "een twee drie") +
  "</woordvoerder>" +
  speech("woordvoerder", "De heer", "Jansen", PVV, "zeven") +
  "</woordvoerder></activiteit>" +
  '<activiteit soort="Plenair debat" objectid="a2"><parlisid>2025A00002</parlisid>' +
  speech("woordvoerder", "De heer", "Jansen", PVV, "acht negen") +
  "</woordvoerder></activiteit></vergadering></vlosCoreDocument>";

describe("word counts", () => {
  test("wordsPerActiviteit: per debate and speaker, interruptions to the interrupter, chair left out", () => {
    const w = wordsPerActiviteit(VLOS);
    expect(Object.keys(w).sort()).toEqual(["2025A00001", "2025A00002"]);
    expect(w["2025A00001"]).toEqual([
      { naam: "Jansen", persoon: null, fractie: "PVV", functie: null, woorden: 5 },
      { naam: "Bos", persoon: null, fractie: "D66", functie: null, woorden: 2 },
      { naam: "Hermans", persoon: null, fractie: null, functie: "minister van Klimaat en Groene Groei", woorden: 3 },
    ]);
    expect(w["2025A00002"]).toEqual([{ naam: "Jansen", persoon: null, fractie: "PVV", functie: null, woorden: 2 }]);
  });

  test("speakingRows per fractie: kabinet one row, debatten counted once per debate, sorted by woorden", () => {
    const w = wordsPerActiviteit(VLOS);
    const r = speakingRows(
      [
        { nummer: "2025A00001", sprekers: w["2025A00001"] ?? [] },
        { nummer: "2025A00002", sprekers: w["2025A00002"] ?? [] },
      ],
      "fractie",
    );
    expect(r.woorden).toBe(12);
    expect(r.rijen).toEqual([
      { fractie: "PVV", debatten: 2, woorden: 7, aandeelPct: 58.3 },
      { fractie: "kabinet", debatten: 1, woorden: 3, aandeelPct: 25 },
      { fractie: "D66", debatten: 1, woorden: 2, aandeelPct: 16.7 },
    ]);
  });

  test("speakingRows per lid: name with fractie (kabinet for ministers), others as overig", () => {
    const r = speakingRows(
      [
        {
          nummer: "2025A00001",
          sprekers: [
            { naam: "Jansen", persoon: null, fractie: "PVV", functie: null, woorden: 4 },
            { naam: "Hermans", persoon: null, fractie: null, functie: "staatssecretaris van Financiën", woorden: 4 },
            { naam: "Smit", persoon: null, fractie: null, functie: "voorzitter van de Raad van State", woorden: 2 },
          ],
        },
      ],
      "lid",
    );
    expect(r.rijen).toEqual([
      { lid: "Hermans", fractie: "kabinet", debatten: 1, woorden: 4, aandeelPct: 40 },
      { lid: "Jansen", fractie: "PVV", debatten: 1, woorden: 4, aandeelPct: 40 },
      { lid: "Smit", fractie: "overig", debatten: 1, woorden: 2, aandeelPct: 20 },
    ]);
  });
});

/** The APB pattern: one debate in two parts around the Regeling van werkzaamheden; a part that also names another debate. */
const RESUMED =
  '<?xml version="1.0"?><vlosCoreDocument><vergadering soort="Plenair"><titel>2e vergadering</titel>' +
  '<activiteit soort="Plenair debat" objectid="a1"><parlisid>2025A05180</parlisid>' +
  speech("woordvoerder", "De heer", "Wilders", PVV, "een twee drie", false, "p-wilders") +
  "</woordvoerder></activiteit>" +
  '<activiteit soort="Regeling van werkzaamheden" objectid="r"><parlisid>2025A09999</parlisid>' +
  speech("woordvoerder", "Mevrouw", "Bos", D66, "regeling woorden hier") +
  "</woordvoerder><zaken><zaak><parlisid>2025A05180</parlisid></zaak></zaken></activiteit>" +
  '<activiteit soort="Plenair debat" objectid="a2"><parlisid>2025A05180</parlisid>' +
  speech("woordvoerder", "Minister-president", "Schoof", "<functie>minister-president</functie>", "vier vijf") +
  "</woordvoerder>" +
  '<woordvoerder><spreker objectid="p-wilders"><aanhef>De heer</aanhef><verslagnaam>Wilders</verslagnaam><fractie>PVV</fractie></spreker>' +
  "<tekst><alinea><alineaitem>De heer Wilders (PVV):</alineaitem></alinea><alinea><alineaitem>zes</alineaitem></alinea>" +
  '<alineagroep type="Motietekst"><alinea><alineaitem>De Kamer, gehoord de beraadslaging, verzoekt de regering iets</alineaitem></alinea></alineagroep>' +
  '<alineagroep type="Motieinfo"><alinea><alineaitem>Zij krijgt nr. 12 (36800).</alineaitem></alinea></alineagroep></tekst>' +
  "</woordvoerder></activiteit></vergadering></vlosCoreDocument>";

describe("resumed debates, shared parts, motion texts", () => {
  test("wordsPerActiviteit sums every part of a resumed debate; a part counts only for its own number", () => {
    const w = wordsPerActiviteit(RESUMED);
    expect(w["2025A05180"]).toEqual([
      { naam: "Wilders", persoon: "p-wilders", fractie: "PVV", functie: null, woorden: 4 },
      { naam: "Schoof", persoon: null, fractie: null, functie: "minister-president", woorden: 2 },
    ]);
    // the Regeling part mentions 2025A05180 but belongs to 2025A09999 only
    expect(w["2025A09999"]).toEqual([{ naam: "Bos", persoon: null, fractie: "D66", functie: null, woorden: 3 }]);
  });

  test("parseVlos (tk_transcript) returns both parts of a resumed debate, motion text kept there", () => {
    const v = parseVlos(RESUMED, "2025A05180");
    expect(v.speeches.map((s) => s.spreker)).toEqual(["De heer Wilders", "Minister-president Schoof", "De heer Wilders"]);
    expect(v.speeches.at(-1)?.tekst).toContain("gehoord de beraadslaging");
    expect(v.speeches[0]?.persoon).toBe("p-wilders");
  });

  test("per lid keyed on the speaker's objectid: a fractie switch stays one row (latest fractie), namesakes stay apart", () => {
    const r = speakingRows(
      [
        {
          nummer: "2024A00001",
          sprekers: [
            { naam: "Omtzigt", persoon: "p1", fractie: "CDA", functie: null, woorden: 3 },
            { naam: "Jansen", persoon: "p2", fractie: "PVV", functie: null, woorden: 2 },
            { naam: "Jansen", persoon: "p3", fractie: "PVV", functie: null, woorden: 1 },
          ],
        },
        { nummer: "2024A00002", sprekers: [{ naam: "Omtzigt", persoon: "p1", fractie: "NSC", functie: null, woorden: 4 }] },
      ],
      "lid",
    );
    expect(r.rijen).toEqual([
      { lid: "Omtzigt", fractie: "NSC", debatten: 2, woorden: 7, aandeelPct: 70 },
      { lid: "Jansen", fractie: "PVV", debatten: 1, woorden: 2, aandeelPct: 20 },
      { lid: "Jansen", fractie: "PVV", debatten: 1, woorden: 1, aandeelPct: 10 },
    ]);
  });
});

const DEBATES = [
  { Nummer: "2025A00001", Soort: "Plenair debat (debat)", Onderwerp: "Debat over stikstof", Datum: "2025-02-20T00:00:00+01:00" },
  { Nummer: "2025A00002", Soort: "Plenair debat (tweeminutendebat)", Onderwerp: "Tweeminutendebat Stikstof", Datum: "2025-02-20T00:00:00+01:00" },
  { Nummer: "2025A00003", Soort: "Commissiedebat", Onderwerp: "Stikstof en natuur", Datum: "2025-04-02T00:00:00+02:00" },
  { Nummer: "2025A00004", Soort: "Commissiedebat", Onderwerp: "Stikstof en mest", Datum: "2025-06-18T00:00:00+02:00" },
];

function vergaderingen(url: URL): Response {
  const f = param(url, "$filter");
  if (f.includes("2025-02-20"))
    return json({
      value: [
        { Id: "c1", Titel: "Box 3", Soort: "Commissie", Verslag: [{ Id: "vc1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "x" }] },
        {
          Id: "p1",
          Titel: "57e vergadering",
          Soort: "Plenair",
          Verslag: [
            { Id: "vp-old", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2025-02-20T12:00:00" },
            { Id: "vp", Soort: "Eindpublicatie", Status: "Gecorrigeerd", GewijzigdOp: "2025-03-01T12:00:00" },
          ],
        },
      ],
    });
  if (f.includes("2025-04-02"))
    return json({ value: [{ Id: "c3", Titel: "Stikstof en natuur", Soort: "Commissie", Verslag: [{ Id: "vc3", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "y" }] }] });
  return json({ value: [] });
}

describe("tk_speaking_stats", () => {
  test("debates on a subject: one download per verslag, missing verslag and failed download reported, rows per fractie", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ "@odata.count": DEBATES.length, value: DEBATES });
      if (e === "Vergadering") return vergaderingen(url);
      if (e === "Verslag/vp/resource") return text(VLOS, 200, "application/xml");
      if (e === "Verslag/vc3/resource") return new Response("boom", { status: 500 });
      return undefined;
    });
    const r = (await call("tk_speaking_stats", { onderwerp: "stikstof", since: "2025-01-01", until: "2025-12-31" })) as Record<string, unknown>;
    const filter = param(new URL(calls.find((c) => entity(new URL(c.url)) === "Activiteit")?.url ?? ""), "$filter");
    expect(filter).toContain("contains(tolower(Onderwerp),'stikstof')");
    expect(filter).toContain("startswith(Soort,'Plenair debat')");
    expect(filter).toContain("Soort eq 'Commissiedebat'");
    expect(filter).toContain("Besloten eq false");
    expect(r.debatten).toBe(4);
    expect(r.gebruikt).toBe(2);
    expect(r.zonderVerslag).toEqual(["2025A00004"]);
    expect(String((r.fout as string[])[0])).toStartWith("2025A00003: ");
    expect(r.voorlopig).toEqual([]);
    expect(String(r.let_op)).toContain("1 debat niet gelezen (fout)");
    expect(r.woorden).toBe(12);
    expect((r.rijen as Record<string, unknown>[])[0]).toEqual({ fractie: "PVV", debatten: 2, woorden: 7, aandeelPct: 58.3 });
    // plenary debates skip the commissie vergadering; both share the plenary verslag's one download; the older version is never read
    const downloads = calls.filter((c) => c.url.includes("/resource")).map((c) => entity(new URL(c.url)));
    expect(downloads.filter((d) => d === "Verslag/vp/resource")).toHaveLength(1);
    expect(downloads).not.toContain("Verslag/vc1/resource");
    expect(downloads).not.toContain("Verslag/vp-old/resource");
    // second call: word counts from the cache, no verslag download
    const again = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ "@odata.count": 1, value: [DEBATES[0]] });
      if (e === "Vergadering") return vergaderingen(url);
      return undefined;
    });
    const r2 = (await call("tk_speaking_stats", { onderwerp: "stikstof", per: "lid", since: "2025-02-20", until: "2025-02-20" })) as Record<string, unknown>;
    expect(again.filter((c) => c.url.includes("/resource"))).toHaveLength(0);
    expect((r2.rijen as Record<string, unknown>[])[0]).toEqual({ lid: "Jansen", fractie: "PVV", debatten: 1, woorden: 5, aandeelPct: 50 });
  });

  test(`more than ${MAX_SPEAKING_DEBATES} debates: refused before any verslag is read`, async () => {
    const calls = mock((url) => (entity(url) === "Activiteit" ? json({ "@odata.count": MAX_SPEAKING_DEBATES + 1, value: DEBATES }) : undefined));
    const err = await call("tk_speaking_stats", { since: "2025-01-01", until: "2025-12-31" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInputError);
    expect((err as ToolInputError).message).toContain(`${MAX_SPEAKING_DEBATES + 1} debates`);
    expect((err as ToolInputError).hint).toContain("onderwerp");
    expect(calls).toHaveLength(1);
  });

  test("a debate read from a Tussenpublicatie is listed under voorlopig", async () => {
    mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ "@odata.count": 1, value: [DEBATES[0]] });
      if (e === "Vergadering")
        return json({ value: [{ Id: "p1", Titel: "57e vergadering", Soort: "Plenair", Verslag: [{ Id: "vt", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "t" }] }] });
      if (e === "Verslag/vt/resource") return text(VLOS, 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_speaking_stats", { onderwerp: "stikstof", since: "2025-02-20", until: "2025-02-20" })) as Record<string, unknown>;
    expect(r.voorlopig).toEqual(["2025A00001"]);
    expect(String(r.let_op)).toContain("voorlopig");
  });

  test("without onderwerp the period defaults to 14 days (with onderwerp 90)", async () => {
    const calls = mock((url) => (entity(url) === "Activiteit" ? json({ "@odata.count": 0, value: [] }) : undefined));
    const r = (await call("tk_speaking_stats", { until: "2025-03-15" })) as Record<string, unknown>;
    expect(r.since).toBe("2025-03-01");
    expect(param(new URL(calls[0]?.url ?? ""), "$filter")).toContain("Datum ge 2025-03-01");
    const r2 = (await call("tk_speaking_stats", { onderwerp: "x", until: "2025-03-15" })) as Record<string, unknown>;
    expect(r2.since).toBe("2024-12-15");
  });

  test("no debates: empty rows, not an error", async () => {
    mock((url) => (entity(url) === "Activiteit" ? json({ "@odata.count": 0, value: [] }) : undefined));
    const r = (await call("tk_speaking_stats", { onderwerp: "xyzzy" })) as Record<string, unknown>;
    expect(r.debatten).toBe(0);
    expect(r.rijen).toEqual([]);
  });

  test("every verslag download fails: the call fails", async () => {
    mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ "@odata.count": 1, value: [DEBATES[0]] });
      if (e === "Vergadering") return vergaderingen(url);
      return new Response("boom", { status: 500 });
    });
    await expect(call("tk_speaking_stats", { onderwerp: "stikstof", since: "2025-02-20", until: "2025-02-20" })).rejects.toBeInstanceOf(UpstreamError);
  });

  test("until before since → ToolInputError", async () => {
    mock(() => undefined);
    await expect(call("tk_speaking_stats", { since: "2025-02-01", until: "2025-01-01" })).rejects.toBeInstanceOf(ToolInputError);
  });
});
