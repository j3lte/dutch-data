// Offline: OData helpers, XML/VLOS/SRU parsing, the zip reader. No network.
import { describe, expect, test } from "bun:test";
import { Exit, Schema } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { documentFilter, parseKamerstuk } from "../../../src/sources/tk/documents.ts";
import { Effect } from "effect";
import { docxToText, fileKind } from "../../../src/sources/tk/files.ts";
import { addDays, isDay, nlDate, today } from "../../../src/lib/dates.ts";
import { share as pct } from "../../../src/lib/numbers.ts";
import { and, lit } from "../../../src/lib/odata.ts";
import { activeOn, buildUrl, chunkTtl, clean, dateRange, isGuid, lower, naam, nameFilter, splitRange, truncatedNavs, TTL, votesTtl } from "../../../src/sources/tk/odata.ts";
import { since } from "../../../src/sources/tk/schemas.ts";
import { buildCql, parseSru } from "../../../src/sources/tk/sru.ts";
import { sruDiagnostic } from "../../../src/sources/shared/koop-sru.ts";
import { voteFilter } from "../../../src/sources/tk/tools/votes.ts";
import { decode } from "../../../src/lib/xml.ts";
import { motieParts, parseVlos, rankVerslagen, signatories, stripBom } from "../../../src/sources/tk/xml.ts";
import { xmlToText } from "../../../src/lib/xml-text.ts";
import { DOCUMENT_XML, fixture, makeZip } from "./tk-helpers.ts";

/** The ToolInputError docxToText fails with. */
async function docxFailure(bytes: Uint8Array, url?: string): Promise<ToolInputError> {
  const error = await Effect.runPromise(Effect.flip(docxToText(bytes, url)));
  expect(error).toBeInstanceOf(ToolInputError);
  return error as ToolInputError;
}

describe("odata helpers", () => {
  test("nlDate uses the Amsterdam offset (winter/summer), passes ISO through", () => {
    expect(nlDate("2026-01-15")).toBe("2026-01-15T00:00:00+01:00");
    expect(nlDate("2026-07-15")).toBe("2026-07-15T00:00:00+02:00");
    expect(nlDate("2026-07-15T10:00:00Z")).toBe("2026-07-15T10:00:00Z");
  });
  test("dateRange is inclusive of until", () => {
    expect(dateRange("Datum", "2026-12-01", "2026-12-10")).toEqual(["Datum ge 2026-12-01T00:00:00+01:00", "Datum lt 2026-12-11T00:00:00+01:00"]);
    expect(dateRange("Datum")).toEqual([undefined, undefined]);
  });
  test("addDays crosses month and year", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
  test("splitRange cuts on calendar months; the edges are clipped to the range", () => {
    expect(splitRange("2026-01-15", "2026-03-10")).toEqual([
      ["2026-01-15", "2026-01-31"],
      ["2026-02-01", "2026-02-28"],
      ["2026-03-01", "2026-03-10"],
    ]);
    expect(splitRange("2026-12-10", "2026-12-10")).toEqual([["2026-12-10", "2026-12-10"]]);
    expect(splitRange("2026-05-03", "2026-05-20")).toEqual([["2026-05-03", "2026-05-20"]]);
    expect(splitRange("2026-12-20", "2027-01-05")).toEqual([
      ["2026-12-20", "2026-12-31"],
      ["2027-01-01", "2027-01-05"],
    ]);
    // a full month, a leap February, and the first/last day of a month land in exactly one chunk
    expect(splitRange("2028-02-01", "2028-02-29")).toEqual([["2028-02-01", "2028-02-29"]]);
    expect(splitRange("2026-03-31", "2026-04-01")).toEqual([
      ["2026-03-31", "2026-03-31"],
      ["2026-04-01", "2026-04-01"],
    ]);
  });
  test("splitRange: since after until is empty; the range across a DST change still tiles by day", () => {
    expect(splitRange("2026-03-10", "2026-03-01")).toEqual([]);
    const r = splitRange("2026-03-15", "2026-04-15");
    expect(r).toEqual([
      ["2026-03-15", "2026-03-31"],
      ["2026-04-01", "2026-04-15"],
    ]);
  });
  test("splitRange with halves cuts every month at the 15th, never relative to since", () => {
    expect(splitRange("2026-01-10", "2026-02-20", true)).toEqual([
      ["2026-01-10", "2026-01-15"],
      ["2026-01-16", "2026-01-31"],
      ["2026-02-01", "2026-02-15"],
      ["2026-02-16", "2026-02-20"],
    ]);
  });
  test("chunkTtl: a week for settled chunks, a day for older than two days, 15 minutes for the open month", () => {
    const t = "2026-06-15";
    expect(chunkTtl("2026-05-01", t)).toBe(TTL.votesSettled);
    expect(chunkTtl("2026-06-05", t)).toBe(TTL.votesPast);
    expect(chunkTtl("2026-06-30", t)).toBe(TTL.votesRecent);
    expect(votesTtl("2026-05-01", t)).toBe(TTL.votesPast);
    expect(TTL.votesSettled).toBe(7 * 86_400);
  });
  test("lit escapes quotes, lower lower-cases, and() drops empties", () => {
    expect(lit("O'Neill")).toBe("'O''Neill'");
    expect(lower("ABC")).toBe("'abc'");
    expect(and("a", undefined, false, null, 0, "b")).toBe("a and b");
  });
  test("isGuid, naam, pct", () => {
    expect(isGuid("5273fd25-9818-4ab2-a0de-b5780250b094")).toBe(true);
    expect(isGuid("2026D61434")).toBe(false);
    expect(naam({ Roepnaam: "Caroline", Tussenvoegsel: "van der", Achternaam: "Plas" })).toBe("Caroline van der Plas");
    expect(naam(null)).toBeNull();
    expect(pct(1, 3)).toBe(33.3);
    expect(pct(1, 0)).toBeNull();
  });
  test("buildUrl encodes values and drops empty params", () => {
    const u = buildUrl("Zaak", { $filter: "Datum ge 2026-12-01T00:00:00+01:00", $top: 5, $select: undefined, $orderby: "" });
    expect(u).toBe("https://gegevensmagazijn.tweedekamer.nl/OData/v5/Zaak?$filter=Datum%20ge%202026-12-01T00%3A00%3A00%2B01%3A00&$top=5");
  });
  test("isDay: real calendar dates only", () => {
    for (const [d, ok] of [
      ["2026-12-17", true],
      ["2024-02-29", true],
      ["2026-02-29", false],
      ["2026-02-30", false],
      ["2026-13-01", false],
      ["2026-00-10", false],
      ["2026-1-1", false],
    ] as const)
      expect([d, isDay(d)]).toEqual([d, ok]);
  });
  test("an impossible date is a ToolInputError (schema and helpers), not a RangeError", () => {
    const s = Schema.Struct({ since });
    expect(Exit.isSuccess(Schema.decodeUnknownExit(s)({ since: "2026-02-30" }))).toBe(false);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(s)({ since: "2026-02-28" }))).toBe(true);
    expect(() => addDays("2026-02-30", 1)).toThrow(ToolInputError);
    expect(() => nlDate("2026-02-30")).toThrow(ToolInputError);
  });
  test("activeOn: TotEnMet is the last day, inclusive; Van the first", () => {
    // the 2023 term ended on 2023-12-05 (TotEnMet 2023-12-05T00:00), the new one started 2023-12-06 (Van 2023-12-06T00:00)
    const old = { Van: "2021-03-31T00:00:00+02:00", TotEnMet: "2023-12-05T00:00:00+01:00" };
    const nieuw = { Van: "2023-12-06T00:00:00+01:00", TotEnMet: null };
    function evalFilter(f: string, r: { Van: string; TotEnMet: string | null }): boolean {
      // the clause shape is fixed by activeOn: Van lt A and (TotEnMet eq null or TotEnMet ge B)
      const m = /^Van lt (\S+) and \(TotEnMet eq null or TotEnMet ge (\S+)\)$/.exec(f);
      if (!m) throw new Error(`unexpected filter ${f}`);
      return Date.parse(r.Van) < Date.parse(m[1] ?? "") && (r.TotEnMet === null || Date.parse(r.TotEnMet) >= Date.parse(m[2] ?? ""));
    }
    for (const [day, oldIn, newIn] of [
      ["2023-12-04", true, false],
      ["2023-12-05", true, false],
      ["2023-12-06", false, true],
      ["2023-12-07", false, true],
    ] as const) {
      const f = activeOn(day);
      expect([day, evalFilter(f, old), evalFilter(f, nieuw)]).toEqual([day, oldIn, newIn]);
    }
    expect(activeOn("2023-12-05", "z/")).toBe("z/Van lt 2023-12-06T00:00:00+01:00 and (z/TotEnMet eq null or z/TotEnMet ge 2023-12-05T00:00:00+01:00)");
  });
  test("nameFilter: every word in roepnaam, tussenvoegsel or achternaam", () => {
    const f = nameFilter("Van der  PLAS", "t/Persoon/");
    expect(f.split(" and ")).toHaveLength(3);
    expect(f).toContain("(contains(tolower(t/Persoon/Roepnaam),'van') or contains(tolower(t/Persoon/Tussenvoegsel),'van') or contains(tolower(t/Persoon/Achternaam),'van'))");
    expect(f).toContain("contains(tolower(t/Persoon/Achternaam),'plas')");
    expect(nameFilter("o'brien")).toContain("'o''brien'");
  });
  test("nameFilter: no words left is a ToolInputError, never an empty clause", () => {
    expect(() => nameFilter("   ", "t/Persoon/")).toThrow(ToolInputError);
    expect(() => nameFilter("")).toThrow(ToolInputError);
  });
  test("nameFilter: more than 5 words is a ToolInputError (the server's 100-node $filter limit)", () => {
    expect(nameFilter("a b c d e").split(" and ")).toHaveLength(5);
    expect(() => nameFilter("a b c d e f")).toThrow(ToolInputError);
  });
  test("truncatedNavs finds nested @odata.nextLink (lists cut at 250)", () => {
    expect(truncatedNavs([{ Nummer: "a", Document: [], "Document@odata.nextLink": "x" }, { Besluit: [{ "Stemming@odata.nextLink": "y" }] }])).toEqual([
      "Document",
      "Besluit/Stemming",
    ]);
    expect(truncatedNavs([{ Nummer: "a" }])).toEqual([]);
  });
  test("clean drops @odata annotations and undefined, recursively", () => {
    expect(clean({ a: 1, "@odata.count": 3, "X@odata.nextLink": "u", b: undefined, c: [{ d: 1, "@odata.id": "x" }] })).toEqual({ a: 1, c: [{ d: 1 }] });
  });
});

describe("references", () => {
  test("kamerstuk notations", () => {
    expect(parseKamerstuk("37020-XIV nr 87")).toEqual({ dossier: 37020, toevoeging: "XIV", volgnummer: 87 });
    expect(parseKamerstuk("37020-xiv nr. 87")).toEqual({ dossier: 37020, toevoeging: "XIV", volgnummer: 87 });
    expect(parseKamerstuk("36600-VII-12")).toEqual({ dossier: 36600, toevoeging: "VII", volgnummer: 12 });
    expect(parseKamerstuk("37097 nr 5")).toEqual({ dossier: 37097, toevoeging: null, volgnummer: 5 });
    expect(parseKamerstuk("stikstof")).toBeNull();
  });
  test("document filter per reference kind", () => {
    expect(documentFilter("2026d61434")).toBe("Nummer eq '2026D61434'");
    expect(documentFilter("2026Z26558")).toBe("Zaak/any(z: z/Nummer eq '2026Z26558')");
    expect(documentFilter("37097 nr 5")).toContain("k/Toevoeging eq null");
    expect(documentFilter("37020-XIV nr 87")).toBe("Ondernummer eq 87 and Kamerstukdossier/any(k: k/Nummer eq 37020 and k/Toevoeging eq 'XIV')");
    expect(() => documentFilter("motie over stikstof")).toThrow(/can't parse document reference/);
  });
  test("vote filter per reference kind", () => {
    expect(voteFilter("2026z26558")).toBe("Nummer eq '2026Z26558'");
    expect(voteFilter("2026D61434")).toBe("Document/any(d: d/Verwijderd eq false and d/Nummer eq '2026D61434')");
    expect(voteFilter("37020-XIV nr 87")).toContain("d/Ondernummer eq 87");
    expect(voteFilter("37020-XIV nr 87")).toContain("k/Nummer eq 37020 and k/Toevoeging eq 'XIV'");
    // no toevoeging means "the dossier without one", not every 36600-* dossier
    expect(voteFilter("36600 nr 12")).toContain("k/Nummer eq 36600 and k/Toevoeging eq null");
    expect(() => voteFilter("x")).toThrow(/can't parse vote reference/);
  });
});

describe("xml", () => {
  test("decode entities", () => {
    expect(decode("a &amp; b &#233; &#x20AC; &unknown;")).toBe("a & b é € &unknown;");
  });
  test("publication XML → text, signatories and motie clauses", () => {
    const xml = fixture("motie-kst-37020-XIV-87.xml");
    const t = xmlToText(stripBom(xml));
    expect(t).toContain("MOTIE VAN HET LID TEN HOVE C.S.");
    expect(t).not.toContain("<");
    expect(t).not.toContain("\r");
    expect(t).not.toContain("externMetadataRecord");
    const m = motieParts(t, signatories(xml));
    expect(m.constaterende).toHaveLength(1);
    expect(m.overwegende).toHaveLength(2);
    expect(m.dictum[0]).toStartWith("verzoekt de regering");
    expect(m.indieners).toEqual(["Ten Hove", "Keijzer", "Van der Plas"]);
  });
  test("VLOS stenogram → speeches, parlisid filter", () => {
    const xml = fixture("vlos-sample.xml");
    const all = parseVlos(xml);
    expect(all.titel).toBe("35e vergadering, woensdag 9 december 2026");
    expect(all.activiteiten).toEqual(["2026A09195"]);
    expect(all.speeches.length).toBeGreaterThanOrEqual(3);
    const first = all.speeches[0];
    expect(first?.spreker.length).toBeGreaterThan(0);
    expect(first?.tekst).not.toContain("<");
    expect(first?.tijd).toMatch(/^\d\d:\d\d$/);
    expect(first?.begin).toMatch(/^2026-12-09T\d\d:\d\d:\d\d$/);
    expect(all.zaal).toBe("Plenaire zaal");
    expect(all.datum).toBe("2026-12-09");
    expect(all.speeches.some((x) => x.voorzitter)).toBe(true);
    expect(all.speeches.some((x) => x.fractie === "JA21")).toBe(true);
    // uniform rows: every key present, null for missing
    for (const s of all.speeches) expect(Object.keys(s).sort()).toEqual(["begin", "eind", "fractie", "functie", "persoon", "spreker", "tekst", "tijd", "voorzitter"]);
    const one = parseVlos(xml, "2026A09195");
    expect(one.speeches.length).toBeGreaterThan(0);
    expect(one.speeches.length).toBeLessThan(all.speeches.length); // the opening is outside the debate
    expect(parseVlos(xml, "2099A99999").speeches).toHaveLength(0);
  });
  test("rankVerslagen: Eind > Voor > Tussen, newest first", () => {
    const r = rankVerslagen([
      {
        Id: "v",
        Verslag: [
          { Id: "t1", Soort: "Tussenpublicatie", GewijzigdOp: "2026-12-10T10:00:00" },
          { Id: "t2", Soort: "Tussenpublicatie", GewijzigdOp: "2026-12-10T12:00:00" },
          { Id: "e", Soort: "Eindpublicatie", GewijzigdOp: "2026-12-01T00:00:00" },
          { Id: "v1", Soort: "Voorpublicatie", GewijzigdOp: "2026-12-05T00:00:00" },
        ],
      },
    ]);
    expect(r.map((x) => x.Id)).toEqual(["e", "v1", "t2", "t1"]);
    expect(r[0]?.vergadering.Id).toBe("v");
  });
});

describe("sru", () => {
  test("CQL: defaults to parliament, sort inside CQL, quoting", () => {
    const q = buildCql({ term: '"vrije artsenkeuze" zorg', soort: "antwoorden", since: "2026-01-01" });
    expect(q).toContain('w.organisatietype=="staten generaal"');
    expect(q).toContain('cql.textAndIndexes="vrije artsenkeuze" AND cql.textAndIndexes="zorg"');
    expect(q).toContain('w.publicatienaam=="Kamervragen (Aanhangsel)"');
    expect(q).toContain("dt.date>=2026-01-01");
    expect(q).toEndWith("sortBy dt.date/sort.descending");
    const ek = buildCql({ term: "x", relevantie: true, alleOverheden: true, kamer: "EK", dossier: "37020-xiv" });
    expect(ek).not.toContain("sortBy");
    expect(ek).not.toContain("staten generaal");
    expect(ek).toContain('dt.creator=="Eerste Kamer der Staten-Generaal"');
    expect(ek).toContain('w.dossiernummer=="37020-XIV"');
    const stb = buildCql({ term: '"betaalbare huur"', soort: "staatsblad" });
    expect(stb).toContain('w.publicatienaam=="Staatsblad"');
    expect(stb).not.toContain("staten generaal");
    expect(buildCql({ identifier: "kst-1-2" })).toBe('c.product-area==officielepublicaties AND dt.identifier=="kst-1-2" sortBy dt.date/sort.descending');
  });
  test("CQL: an unknown soort passes through, also an Object.prototype name", () => {
    for (const soort of ["constructor", "__proto__", "toString"]) expect(buildCql({ term: "x", soort })).toContain(`w.publicatienaam=="${soort}"`);
  });
  test("CQL quoting turns a backslash into a space (the server has no \\\\ escape, a trailing one would reopen the string)", () => {
    expect(buildCql({ term: "x\\" })).toContain('cql.textAndIndexes="x "');
    expect(buildCql({ term: '"a\\ b"' })).toContain('cql.textAndIndexes="a  b"');
  });
  test("parse gzd record", () => {
    const r = parseSru(fixture("sru-sample.xml"));
    expect(r.totaal).toBe(1);
    expect(r.items).toHaveLength(1);
    const it = r.items[0];
    expect(it?.id).toBe("kst-36713-8");
    expect(it?.soort).toBe("Kamerstuk");
    expect(it?.dossier).toBe("36713");
    expect(it?.kamer).toBe("Tweede Kamer");
    expect(it?.indieners).toEqual(["N.J.F. Pouw-Verweij"]);
    expect(it?.lezen).toBe("36713 nr 8");
    expect(it?.xml).toEndWith(".xml");
  });
  test("diagnostics with any namespace prefix", () => {
    expect(sruDiagnostic(fixture("sru-diagnostic.xml"))).toContain("mismatched input");
    expect(sruDiagnostic(fixture("sru-sample.xml"))).toBeNull();
  });
});

describe("files and zip", () => {
  test("fileKind", () => {
    expect(fileKind("application/pdf")).toBe("pdf");
    expect(fileKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("docx");
    expect(fileKind("application/msword")).toBe("doc");
    expect(fileKind("image/png")).toBeNull();
  });
  test("docxToText: deflated and stored entries", async () => {
    for (const deflate of [true, false]) {
      const zip = makeZip({ "[Content_Types].xml": "<Types/>", "word/document.xml": DOCUMENT_XML }, deflate);
      expect(await Effect.runPromise(docxToText(zip))).toContain("\n");
    }
  });
  test("docxToText refuses an entry whose central-directory size is over the cap", async () => {
    const zip = makeZip({ "word/document.xml": "<w:p>x</w:p>" });
    setCentralUncompressedSize(zip, 33 * 1024 * 1024);
    expect((await docxFailure(zip)).message).toContain("is too large (33 MB)");
  });
  test("docxToText stops inflating at the cap when the header lies (zip bomb)", async () => {
    const zip = makeZip({ "word/document.xml": "a".repeat(33 * 1024 * 1024) });
    setCentralUncompressedSize(zip, 100);
    expect((await docxFailure(zip)).message).toContain("inflates to more than 32 MB");
  });
  test("docxToText: corrupt offsets, sizes, CRC and deflate data", async () => {
    const base = makeZip({ "word/document.xml": DOCUMENT_XML });
    const badOffset = base.slice();
    setCentral(badOffset, 42, 0x7fffffff);
    const badSize = base.slice();
    setCentral(badSize, 20, 0x7fffffff);
    const badCrc = base.slice();
    setCentral(badCrc, 16, 1);
    const garbage = makeZip({ "word/document.xml": DOCUMENT_XML });
    garbage.fill(0xff, 40, 80); // inside the deflate stream of the first entry
    for (const zip of [badOffset, badSize, badCrc, garbage]) expect((await docxFailure(zip)).message).toStartWith("could not read the DOCX's text: corrupt");
  });
  test("docxToText: zip problems become a ToolInputError with the file URL", async () => {
    for (const bytes of [new TextEncoder().encode("not a zip at all, but long enough to scan"), makeZip({ "x.xml": "<a/>" })]) {
      expect((await docxFailure(bytes, "https://example.test/Document/d/resource")).hint).toContain("https://example.test/Document/d/resource");
    }
  });
  test("DOCX → text: paragraphs, tabs, breaks, entities", async () => {
    const t = await Effect.runPromise(docxToText(makeZip({ "word/document.xml": DOCUMENT_XML })));
    expect(t).toBe("Beslisnota\nBedrag: € 10 & meer\nRegel\ntwee"); // tabs collapse to a space like all horizontal whitespace
  });
});

/** Overwrite a uint32 field of the (first) central-directory entry. */
function setCentral(zip: Uint8Array, field: number, value: number): void {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 4 <= zip.length; i++)
    if (v.getUint32(i, true) === 0x02014b50) {
      v.setUint32(i + field, value, true);
      return;
    }
  throw new Error("no central directory entry");
}

function setCentralUncompressedSize(zip: Uint8Array, size: number): void {
  setCentral(zip, 24, size);
}

describe("motieParts over visual lines (PDF text)", () => {
  const PDF = `De Kamer,
gehoord de beraadslaging,
constaterende dat de richtlijnen verplichten tot bescherming, maar niet expliciet
vragen om stikstofreductie, en dat de sector zelf
vraagt om duidelijkheid;
verzoekt de regering het natuurbeleid te herzien door per gebied
uit te gaan van de staat van de natuur,
en gaat over tot de orde van de dag.
Van der Plas`;

  test("a clause runs to the next opener or the closing formula; a wrapped line is no dictum", () => {
    const m = motieParts(PDF, [], true);
    expect(m?.constaterende).toEqual([
      "constaterende dat de richtlijnen verplichten tot bescherming, maar niet expliciet vragen om stikstofreductie, en dat de sector zelf vraagt om duidelijkheid;",
    ]);
    expect(m?.dictum).toEqual(["verzoekt de regering het natuurbeleid te herzien door per gebied uit te gaan van de staat van de natuur,"]);
  });

  test("no closing formula: PDF text gives nothing, XML text one line per clause", () => {
    const cut = PDF.slice(0, PDF.indexOf("en gaat over"));
    expect(motieParts(cut, [], true)).toBeUndefined();
    expect(motieParts("verzoekt de regering iets te doen.\nVan der Plas", [])?.dictum).toEqual(["verzoekt de regering iets te doen."]);
  });
});
