// Offline: one stenogram download per verslag (A6/C4.5), the right verslag for a commissie debate, one word counter.
import { describe, expect, test } from "bun:test";
import { parsedVerslag, verslagWords } from "../../../src/sources/tk/documents.ts";
import { json, text } from "../../support/effect.ts";
import { call, mock, run, useSession } from "./harness.ts";
import { entity } from "./tk-helpers.ts";

useSession();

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
    const stats = Object.fromEntries(s.rijen.map((x) => [x.lid, x.woorden]));
    const trans = Object.fromEntries(Object.entries(t.woordenPerSpreker).map(([k, v]) => [k.replace(/^.*?(Jansen|Bos).*$/, "$1"), v]));
    expect(trans.Jansen).toBe(2);
    expect(stats.Jansen).toBe(2);
    expect(stats.Bos).toBe(trans.Bos);
  });
});
