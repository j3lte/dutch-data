// Offline: one stenogram download per verslag (A6/C4.5), the right verslag for a commissie debate, one word counter.
import { describe, expect, test } from "bun:test";
import { parsedVerslag, verslagWords } from "../../../src/sources/tk/documents.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { parseVerslag, parseVlos, signatories, verslagSpeeches, wordsPerActiviteit } from "../../../src/sources/tk/xml.ts";
import { json, text } from "../../support/effect.ts";
import { Effect } from "effect";
import { call, mock, run, useSession } from "./harness.ts";
import { entity, fixture } from "./tk-helpers.ts";

useSession();
const byNumber = (a: number, b: number): number => a - b;

function speech(naam: string, fractie: string, words: string): string {
  return (
    `<woordvoerder><spreker><aanhef>De heer</aanhef><verslagnaam>${naam}</verslagnaam><fractie>${fractie}</fractie></spreker>` +
    `<tekst><alinea><alineaitem>De heer ${naam}:</alineaitem></alinea><alinea><alineaitem>${words}</alineaitem></alinea></tekst></woordvoerder>`
  );
}

function vlos(...acts: [string, string][]): string {
  const body = acts.map(([nr, s]) => `<activiteit soort="Plenair debat"><parlisid>${nr}</parlisid>${s}</activiteit>`).join("");
  return `<?xml version="1.0"?><vlosCoreDocument><vergadering><titel>V</titel>${body}</vergadering></vlosCoreDocument>`;
}

const V1 = { Id: "vs1", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "2026-12-09T12:00:00" };
const TWO = vlos(["2026A00001", speech("Jansen", "PVV", "een twee drie")], ["2026A00002", speech("Bos", "D66", "vier vijf")]);

function downloads(calls: { url: string }[]): string[] {
  return calls.filter((c) => c.url.includes("/resource")).map((c) => entity(new URL(c.url)));
}

describe("one download per verslag", () => {
  test("two activiteiten of one verslag make one download", async () => {
    const calls = mock((url) => (entity(url) === "Verslag/vs1/resource" ? text(TWO, 200, "application/xml") : undefined));
    const a = await run(parsedVerslag(V1, "2026A00001"));
    const b = await run(parsedVerslag(V1, "2026A00002"));
    expect(a.speeches.map((s) => s.spreker)).toEqual(["De heer Jansen"]);
    expect(b.speeches.map((s) => s.spreker)).toEqual(["De heer Bos"]);
    expect(downloads(calls)).toHaveLength(1);
  });

  test("verslagWords after parsedVerslag makes no download", async () => {
    const calls = mock((url) => (entity(url) === "Verslag/vs1/resource" ? text(TWO, 200, "application/xml") : undefined));
    await run(parsedVerslag(V1, "2026A00001"));
    const w = await run(verslagWords(V1));
    expect(w["2026A00002"]?.[0]?.woorden).toBe(2);
    expect(downloads(calls)).toHaveLength(1);
  });

  test("verslagWords reads its own small key, not the full parse", async () => {
    const calls = mock((url) => (entity(url) === "Verslag/vs1/resource" ? text(TWO, 200, "application/xml") : undefined));
    await run(verslagWords(V1));
    await run(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const row = yield* store.get("tk", `verslag4:vs1:${V1.GewijzigdOp}`);
        expect(row).toBeDefined();
        if (!row) throw new Error("verslag4 row missing");
        // break the full value: a reader that decoded it would fail
        yield* store.put("tk", { ...row, body: "not json" });
      }),
    );
    expect((await run(verslagWords(V1)))["2026A00002"]?.[0]?.woorden).toBe(2);
    expect(downloads(calls)).toHaveLength(1);
  });

  test("a verslag changed upstream (GewijzigdOp moves) is downloaded again, the old parts are not served", async () => {
    let xml = TWO;
    const calls = mock((url) => (entity(url) === "Verslag/vs1/resource" ? text(xml, 200, "application/xml") : undefined));
    await run(parsedVerslag(V1, "2026A00001"));
    xml = vlos(["2026A00001", speech("Jansen", "PVV", "gecorrigeerd")]);
    const v2 = { ...V1, GewijzigdOp: "2026-12-10T08:00:00" };
    const b = await run(parsedVerslag(v2, "2026A00001"));
    expect(b.speeches[0]?.tekst).toBe("\ngecorrigeerd");
    expect((await run(verslagWords(v2)))["2026A00001"]?.[0]?.woorden).toBe(1);
    expect(downloads(calls)).toHaveLength(2);
    expect((await run(parsedVerslag(v2, "2026A00002"))).found).toBe(false);
  });
});

describe("a commissie debate", () => {
  test("asks for commissie verslagen first", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Wonen en ruimte", Soort: "Commissiedebat" }] });
      if (e === "Vergadering")
        return json({
          value: [
            { Id: "vp", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vsp", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "a" }] },
            { Id: "vc", Titel: "Commissie BZK", Soort: "Commissie", Verslag: [{ Id: "vsc", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "b" }] },
          ],
        });
      if (e === "Verslag/vsc/resource") return text(vlos(["2026A00009", speech("Jansen", "PVV", "een twee")]), 200, "application/xml");
      if (e === "Verslag/vsp/resource") return text(vlos(["2026A00009", speech("Bos", "D66", "drie")]), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_transcript", { activity: "2026A00009" })) as Record<string, unknown>;
    expect(downloads(calls)).toEqual(["Verslag/vsc/resource"]);
    expect(r.vergadering).toBe("Commissie BZK");
  });
});

describe("plenary activiteiten that are not called Plenair", () => {
  for (const soort of ["Vragenuur", "Stemmingen"]) {
    test(`tk_transcript finds the plenary verslag of a ${soort}`, async () => {
      mock((url) => {
        const e = entity(url);
        if (e === "Activiteit") return json({ value: [{ Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Mondelinge vragen", Soort: soort }] });
        if (e === "Vergadering")
          return json({
            value: [
              { Id: "vc", Titel: "Commissie BZK", Soort: "Commissie", Verslag: [{ Id: "vsc", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "b" }] },
              { Id: "vp", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vsp", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "a" }] },
            ],
          });
        if (e === "Verslag/vsp/resource") return text(vlos(["2026A00007", speech("Bos", "D66", "drie")]), 200, "application/xml");
        return undefined;
      });
      const r = (await call("tk_transcript", { activity: "2026A00007" })) as Record<string, unknown>;
      expect(r.vergadering).toBe("35e vergadering");
    });
  }

  test("tk_speaking_stats reads the plenary verslag of a Vragenuur", async () => {
    const calls = mock((url) => {
      const e = entity(url);
      if (e === "Activiteit")
        return json({ "@odata.count": 1, value: [{ Nummer: "2026A00007", Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "Mondelinge vragen", Soort: "Vragenuur" }] });
      if (e === "Vergadering")
        return json({
          value: [
            { Id: "vc", Titel: "Commissie BZK", Soort: "Commissie", Verslag: [{ Id: "vsc", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "b" }] },
            { Id: "vp", Titel: "35e vergadering", Soort: "Plenair", Verslag: [{ Id: "vsp", Soort: "Tussenpublicatie", Status: "Ongecorrigeerd", GewijzigdOp: "a" }] },
          ],
        });
      if (e === "Verslag/vsp/resource") return text(vlos(["2026A00007", speech("Bos", "D66", "drie vier")]), 200, "application/xml");
      return undefined;
    });
    const r = (await call("tk_speaking_stats", { since: "2026-12-01", until: "2026-12-31" })) as { gebruikt: number; zonderVerslag: string[] };
    expect(r.gebruikt).toBe(1);
    expect(r.zonderVerslag).toEqual([]);
    expect(downloads(calls)).toEqual(["Verslag/vsp/resource"]);
  });
});

describe("one word counter", () => {
  test("tk_transcript and tk_speaking_stats count the same words", async () => {
    const xml = vlos(["2026A00001", speech("Jansen", "PVV", "  een twee") + speech("Bos", "PVV", "   ")]);
    mock((url) => {
      const e = entity(url);
      if (e === "Activiteit")
        return json({ "@odata.count": 1, value: [{ Nummer: "2026A00001", Datum: "2026-12-09T00:00:00+01:00", Onderwerp: "X", Soort: "Plenair debat" }] });
      if (e === "Vergadering") return json({ value: [{ Id: "vp", Titel: "35e", Soort: "Plenair", Verslag: [V1] }] });
      if (e === "Verslag/vs1/resource") return text(xml, 200, "application/xml");
      return undefined;
    });
    const t = (await call("tk_transcript", { activity: "2026A00001" })) as { woordenPerSpreker: Record<string, number> };
    const s = (await call("tk_speaking_stats", { since: "2026-12-01", until: "2026-12-31", per: "lid" })) as { rijen: { lid: string; woorden: number }[] };
    // the empty speech is only its "De heer Bos:" header, which is left out: no words; Jansen's leading whitespace is not a word
    expect(Object.values(t.woordenPerSpreker).sort(byNumber)).toEqual([0, 2]);
    expect(s.rijen.map((x) => x.woorden).sort(byNumber)).toEqual([0, 2]);
  });
});

describe("the cached parse keeps every speech once", () => {
  const RESUMED = vlos(
    ["2026A00001", speech("Jansen", "PVV", "een twee drie")],
    ["2026A00002", speech("Bos", "D66", "vier vijf")],
    ["2026A00001", speech("Jansen", "PVV", "zes zeven")],
  ).replace("<vergadering><titel>V</titel>", `<vergadering><titel>V</titel>${speech("Voor", "VVD", "los begin")}`);
  const motie = '<alineagroep type="Motietekst"><alinea><alineaitem>De Kamer, gehoord de beraadslaging</alineaitem></alinea></alineagroep></tekst>';
  const MOTION = vlos(
    ["2026A00001", speech("Jansen", "PVV", "een twee").replace("</tekst>", motie) + speech("Bos", "D66", "drie")],
    ["2026A00002", speech("Bos", "D66", "vier vijf")],
    ["2026A00001", speech("Jansen", "PVV", "zes")],
  );

  for (const [name, xml] of [
    ["the sample verslag", fixture("vlos-sample.xml")],
    ["a debate resumed after another one, with a speech outside any activiteit", RESUMED],
    ["a debate with a motion read out", MOTION],
  ] as const) {
    test(`${name}: derived speeches equal parseVlos for the whole verslag and every activiteit`, () => {
      const parse = parseVerslag(xml);
      expect(verslagSpeeches(parse)).toEqual(parseVlos(xml).speeches);
      expect(parse.activiteiten.length).toBeGreaterThan(0);
      for (const nr of parse.activiteiten) expect(verslagSpeeches(parse, nr)).toEqual(parseVlos(xml, nr).speeches);
      expect(verslagSpeeches(parse, "2099A00000")).toBeUndefined();
      expect(parse.words).toEqual(wordsPerActiviteit(xml));
    });
  }

  test("a part is split into speeches again only when it has motion text to leave out", () => {
    const real = String.prototype.matchAll;
    let splits = 0;
    String.prototype.matchAll = function (this: string, re: RegExp) {
      if (re.source.startsWith("<(woordvoerder|interrumpant)")) splits++;
      return real.call(this, re);
    };
    try {
      parseVerslag(MOTION);
    } finally {
      String.prototype.matchAll = real;
    }
    // the preamble and three activiteit parts, plus the one with the motion
    expect(splits).toBe(5);
  });
});

describe("a verslag with elements that are never closed", () => {
  const SPEECH = '<woordvoerder><spreker a="1" objectid="p1"><verslagnaam>X</verslagnaam></spreker><tekst><alinea>a b</alinea></tekst></woordvoerder>';
  const HEAD = "<activiteit a><parlisid>2026A00001</parlisid>";
  test.each(["<woordvoerder ", "<spreker>", "<spreker ", "<tekst>", "<titel ", "<fractie>", '<alineagroep type="Motietekst">', "<"])("the speech before many %j is read", (open) => {
    const v = parseVerslag(`${HEAD}${SPEECH}<x>${open.repeat(100_000)}`);
    expect(v.parts.flat()[0]).toMatchObject({ spreker: "X", persoon: "p1", tekst: "a b" });
    expect(v.words["2026A00001"]).toMatchObject([{ naam: "X", woorden: 2 }]);
  });
  test("signatories come from the last closed al-groep", () => {
    expect(signatories("<al-groep><al>A</al></al-groep><al-groep><al>B <b>C</b></al><al>D</al><al>E</al-groep><al-groep><al>F</al>")).toEqual(["B C", "D"]);
    for (const open of ["<al-groep>", "<al>", "<b"]) expect(signatories(`<al-groep><al>A</al>${open.repeat(100_000)}</al-groep>`)).toEqual(["A"]);
  });
  test("the index: a part's own number first, else the parts that mention it", () => {
    const v = parseVerslag(
      "<activiteit a><parlisid>2026A00001</parlisid><parlisid>2026A00002</parlisid><parlisid>2026A00003</parlisid><parlisid>2026A00003</parlisid></activiteit>" +
        "<activiteit b><parlisid>2026A00002</parlisid><parlisid>2026A00003</parlisid></activiteit><activiteit c><parlisid>2026A00001</parlisid></activiteit>",
    );
    expect(v.index).toEqual({ "2026A00001": [0, 2], "2026A00002": [1], "2026A00003": [0, 1] });
  });
});
