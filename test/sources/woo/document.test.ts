import { describe, expect, test } from "bun:test";
import { Effect, type Duration } from "effect";
import { TestClock } from "effect/testing";
import { parseId } from "../../../src/sources/woo/detail.ts";
import { drive, json, runTest, text, world } from "../../support/effect.ts";
import { API, DETAIL, DETAIL_OEP, HARVESTER_ID, OEP_ID, OEP_PDF, PDF_ID, call, callE, fails, pdf, reader, tool, viaRunner, withFiles, wooRoute, type Fake, type Obj, type Reader } from "./helpers.ts";

const notes = (out: Obj) => ((out.notes as string[] | undefined) ?? []).join(" ");
const LINK = `https://open.overheid.nl/documenten/${PDF_ID}`;

function paths(): string[] {
  return world().calls.map((c) => c.url.replace("https://open.overheid.nl", ""));
}

/** The record of `PDF_ID` with `bestanden`, and `file` for any download. */
function fake(bestanden: Obj[], file?: () => Response): Fake {
  return {
    other: (u) => {
      if (u.pathname === `${API}/zoek/${PDF_ID}`) return json(withFiles(DETAIL, bestanden));
      return u.pathname.startsWith(`${API}/`) ? undefined : file?.();
    },
  };
}

const PDF_FILE = { bestandsnaam: "a.pdf", "mime-type": "application/pdf", grootte: 100, paginas: 1 };

describe("parseId", () => {
  test.each([
    [PDF_ID, PDF_ID],
    [`${PDF_ID}_2`, PDF_ID],
    [LINK, PDF_ID],
    [`${LINK}/pdf`, PDF_ID],
    [`http://open.overheid.nl/documenten/${OEP_ID}_1?x=1#p`, OEP_ID],
    [` ${OEP_ID} `, OEP_ID],
    ["ronl-1234abcd", "ronl-1234abcd"],
  ])("%p", (input, id) => {
    expect(parseId(input)).toBe(id);
  });

  test.each(["", "..", "a/b", "https://example.org/documenten/abc", "oep 1"])("%p is refused", (input) => {
    expect(() => parseId(input)).toThrow();
  });
});

describe("woo_document", () => {
  test("metadata and the text", async () => {
    const out = await call("woo_document", { id: `${PDF_ID}_1` });
    expect(out).toMatchObject({
      id: PDF_ID,
      titel: "Beantwoording vragen over het bericht Gebruikers warmtenet betalen in 2027 tot 530 euro meer",
      organisatie: "ministerie van Economische Zaken en Klimaat",
      datum: "2026-12-17",
      categorie: ["inspanningsverplichting art 3.1 Woo"],
      soort: ["Kamervraag"],
      kenmerken: ["109453822"],
      link: LINK,
      bestand: 1,
      tekst: "Beantwoording vragen over het warmtenet",
      afgekapt: false,
    });
    expect(out.bestanden).toEqual([{ nr: 1, naam: expect.stringContaining(".pdf"), type: "application/pdf", bytes: 82573, paginas: 5 }]);
    expect(out.themas).toBeUndefined();
    expect(paths()).toEqual([`${API}/zoek/${PDF_ID}`, `/documenten/${PDF_ID}`]);
  });

  test("an officielebekendmakingen record is read through its file url", async () => {
    const out = await call("woo_document", { id: OEP_ID });
    expect(out.tekst).toBe("Ontwerp Warmteprogramma Utrecht");
    expect(out.bronUrl).toBe("https://zoek.officielebekendmakingen.nl/gmb-2026-589149.html");
    expect(out.themas).toEqual(["ruimte en infrastructuur"]);
    expect(paths()[1]).toBe(OEP_PDF);
  });

  test("a harvested record lists no file, the download route has one", async () => {
    const out = await call("woo_document", { id: HARVESTER_ID });
    expect(out.tekst).toContain("warmtenet");
    expect(out.bestanden).toBeUndefined();
    expect(paths()[1]).toBe(`/documenten/${HARVESTER_ID}`);
  });

  test("text in windows: max and offset", async () => {
    const long = fake([PDF_FILE], () => pdf("a".repeat(1200)));
    const out = await call("woo_document", { id: PDF_ID, max: 500, offset: 500 }, long);
    expect(out).toMatchObject({ tekens: 1200, vanaf: 500, afgekapt: true, volgende: 1000 });
    expect(out.tekst).toHaveLength(500);
    expect(notes(await call("woo_document", { id: PDF_ID, offset: 5000 }, long))).toContain("past the end");
  });

  test("zoek gives passages", async () => {
    const out = await call("woo_document", { id: PDF_ID, zoek: "WARMTENET" });
    expect(out.treffers).toEqual([{ offset: 0, fragment: "Beantwoording vragen over het warmtenet" }]);
    expect(out.tekst).toBeUndefined();
    expect(notes(await call("woo_document", { id: PDF_ID, zoek: "windmolen" }))).toContain("No passage");
  });

  test("the text is exactly as published", async () => {
    const said = "J. Jansen, j.jansen@example.org, 06-12345678, Dorpsstraat 1";
    expect((await call("woo_document", { id: PDF_ID }, fake([PDF_FILE], () => pdf(said)))).tekst).toBe(said);
  });

  test("the file is fetched and read once over paging and zoek", async () => {
    const seen: Reader = { calls: 0 };
    const three = Effect.gen(function* () {
      yield* callE("woo_document", { id: PDF_ID, max: 500 });
      yield* callE("woo_document", { id: PDF_ID, offset: 10 });
      yield* callE("woo_document", { id: LINK, zoek: "warmtenet" });
    });
    await runTest(drive(three).pipe(Effect.provide(reader(seen))), { route: wooRoute(), clock: "test" });
    expect(seen.calls).toBe(1);
    expect(world().calls).toHaveLength(2);
  });

  test("bestand picks a file; one past the last is refused", async () => {
    const two = [
      { ...PDF_FILE, bestandsnaam: "besluit.pdf", url: "https://repository.overheid.nl/a.pdf" },
      { ...PDF_FILE, bestandsnaam: "bijlage.pdf", url: "https://repository.overheid.nl/b.pdf" },
    ];
    const files: Fake = { other: (u) => (u.hostname === "repository.overheid.nl" ? pdf(u.pathname) : fake(two).other!(u)) };
    const first = await call("woo_document", { id: PDF_ID }, files);
    expect(first.tekst).toBe("/a.pdf");
    expect(notes(first)).toContain("2 files");
    expect((await call("woo_document", { id: PDF_ID, bestand: 2 }, files)).tekst).toBe("/b.pdf");
    expect((await fails("woo_document", { id: PDF_ID, bestand: 3 }, files)).message).toContain("2");
  });

  test("a later file without an address has no text, and says so", async () => {
    const out = await call("woo_document", { id: PDF_ID, bestand: 2 }, fake([PDF_FILE, PDF_FILE], () => pdf("x")));
    expect(out.tekst).toBeUndefined();
    expect(notes(out)).toContain(LINK);
  });

  const none = async (bestanden: Obj[], file?: () => Response) => {
    const out = await call("woo_document", { id: PDF_ID }, fake(bestanden, file));
    expect(out.titel).toBeDefined();
    expect(out.link).toBe(LINK);
    expect(out.tekst).toBeUndefined();
    expect(notes(out)).toContain(LINK);
    return out;
  };

  test("HTML instead of a PDF is never text", async () => {
    const seen: Reader = { calls: 0 };
    const html = fake([PDF_FILE], () => text("<!DOCTYPE html><html>pagina</html>", 200, "text/html"));
    const out = await runTest(drive(callE("woo_document", { id: PDF_ID })).pipe(Effect.provide(reader(seen))), { route: wooRoute(html), clock: "test" });
    expect(notes(out)).toContain("web page");
    expect(out.tekst).toBeUndefined();
    expect(seen.calls).toBe(0);
  });

  test("a scan", async () => {
    expect(notes(await none([PDF_FILE], () => pdf("   ")))).toContain("scan");
  });

  test("a file that is no PDF, by its listed type: not downloaded", async () => {
    const out = await none([{ ...PDF_FILE, "mime-type": "application/zip" }]);
    expect(notes(out)).toContain("application/zip");
    expect(world().calls).toHaveLength(1);
  });

  test("a file that is no PDF, by its bytes", async () => {
    expect(notes(await none([{ bestandsnaam: "x", grootte: 4 }], () => text("PK\u0003\u0004")))).toContain("not a PDF");
  });

  test("a listed size over 64 MB: not downloaded", async () => {
    expect(notes(await none([{ ...PDF_FILE, grootte: 70 * 1024 * 1024 }]))).toContain("too large");
    expect(world().calls).toHaveLength(1);
  });

  test("a download over 64 MB without a listed size", async () => {
    const huge = () => new Response("%PDF-", { headers: { "content-length": String(65 * 1024 * 1024) } });
    expect(notes(await none([{ bestandsnaam: "x.pdf" }], huge))).toContain("too large");
  });

  test.each(["https://evil.example/a.pdf", "http://repository.overheid.nl/a.pdf", "https://overheid.nl.evil.example/a.pdf"])("a file url elsewhere is not followed, the download route is used: %s", async (url) => {
    const out = await call("woo_document", { id: PDF_ID }, fake([{ ...PDF_FILE, url }], () => pdf("via de route")));
    expect(out.tekst).toBe("via de route");
    expect(paths()).toEqual([`${API}/zoek/${PDF_ID}`, `/documenten/${PDF_ID}`]);
  });

  test.each([404, 500])("a file url elsewhere and no file at the download route (%p): the reason names the url", async (status) => {
    const out = await none([{ ...PDF_FILE, url: "https://opendata.rijksoverheid.nl/a.pdf" }], () => text("{}", status));
    expect(notes(out)).toContain("https://opendata.rijksoverheid.nl/a.pdf");
    expect(world().calls).toHaveLength(2);
  });

  test("a later file elsewhere has no download route", async () => {
    const out = await call("woo_document", { id: PDF_ID, bestand: 2 }, fake([PDF_FILE, { ...PDF_FILE, url: "https://evil.example/b.pdf" }], () => pdf("x")));
    expect(out.tekst).toBeUndefined();
    expect(notes(out)).toContain("evil.example");
    expect(world().calls).toHaveLength(1);
  });

  test.each([502, 503, 504])("a record without a file while the download route is down (%p): an error, not a remembered 'no file'", async (status) => {
    let down = true;
    const route = wooRoute(fake([], () => (down ? text("down", status) : text('{"status":500}', 500))));
    const { first, second } = await runTest(
      drive(
        Effect.gen(function* () {
          const first = yield* viaRunner("woo_document", { id: PDF_ID });
          down = false;
          return { first, second: yield* viaRunner("woo_document", { id: PDF_ID }) };
        }),
      ).pipe(Effect.provide(reader())),
      { route, clock: "test" },
    );
    expect(first.isError).toBe(true);
    expect(second.isError).toBeFalsy();
  });
  test.each([404, 410, 500])("a record without a file and a download route answering %p: no file, one try, remembered", async (status) => {
    const twice = Effect.gen(function* () {
      yield* callE("woo_document", { id: PDF_ID });
      return yield* callE("woo_document", { id: PDF_ID });
    });
    const route = wooRoute(fake([], () => text('{"status":500}', status)));
    const out = (await runTest(drive(twice).pipe(Effect.provide(reader())), { route, clock: "test" })) as Obj;
    expect(out.titel).toBeDefined();
    expect(out.link).toBe(LINK);
    expect(out.tekst).toBeUndefined();
    expect(notes(out)).toContain("lists no file");
    expect(world().calls).toHaveLength(2);
  });

  test("records without a file never cut off searching or other downloads", async () => {
    const route = wooRoute({ other: (u) => (u.pathname.startsWith("/documenten/") ? text("{}", 500) : u.pathname.startsWith(`${API}/zoek/`) ? json(withFiles(DETAIL, [])) : undefined) });
    const many = Effect.gen(function* () {
      for (let n = 0; n < 8; n++) yield* callE("woo_document", { id: `ronl-${n}` });
      yield* callE("woo_search", { zoek: "warmtenet" });
      return yield* callE("woo_document", { id: "ronl-9" });
    });
    const out = (await runTest(drive(many).pipe(Effect.provide(reader())), { route, clock: "test" })) as Obj;
    expect(notes(out)).toContain("lists no file");
  });

  test("failing downloads of listed files have their own cutoff: searching goes on", async () => {
    const route = wooRoute({ other: (u) => (u.pathname.startsWith("/documenten/") ? text("kapot", 500) : undefined) });
    const program = Effect.gen(function* () {
      for (let n = 0; n < 8; n++) yield* viaRunner("woo_document", { id: PDF_ID });
      return yield* callE("woo_search", { zoek: "warmtenet" });
    });
    const out = (await runTest(drive(program).pipe(Effect.provide(reader())), { route, clock: "test" })) as Obj;
    expect(out.totaal).toBeGreaterThan(0);
  });

  const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });

  test.each(["https://evil.example/a.pdf", "http://repository.overheid.nl/a.pdf"])("a download is not redirected off https overheid.nl: %s", async (to) => {
    const out = await none([PDF_FILE], redirect(to));
    expect(notes(out)).toContain("redirect");
    expect(world().calls).toHaveLength(2);
  });

  test("a redirect within overheid.nl is followed", async () => {
    const hop: Fake = { other: (u) => (u.hostname === "repository.overheid.nl" ? pdf("daar") : fake([PDF_FILE], redirect("https://repository.overheid.nl/x.pdf")).other!(u)) };
    expect((await call("woo_document", { id: PDF_ID }, hop)).tekst).toBe("daar");
  });

  test("organisatie is the responsible body; the publisher only without one", async () => {
    const record = (document: Obj): Fake => ({ other: (u) => (u.pathname === `${API}/zoek/${PDF_ID}` ? json({ ...DETAIL, document: { ...DETAIL.document, ...document } }) : undefined) });
    const uwv = record({ publisher: { label: "ministerie van Binnenlandse Zaken en Koninkrijksrelaties" }, verantwoordelijke: { label: "Uitvoeringsinstituut Werknemersverzekeringen" } });
    expect((await call("woo_document", { id: PDF_ID }, uwv)).organisatie).toBe("Uitvoeringsinstituut Werknemersverzekeringen");
    const tk = record({ publisher: { label: "Onbekend" }, verantwoordelijke: { label: "Tweede Kamer" } });
    expect((await call("woo_document", { id: PDF_ID }, tk)).organisatie).toBe("Tweede Kamer");
    const only = record({ publisher: { label: "gemeente Utrecht" }, verantwoordelijke: undefined });
    expect((await call("woo_document", { id: PDF_ID }, only)).organisatie).toBe("gemeente Utrecht");
    const neither = record({ publisher: { label: "Onbekend" }, verantwoordelijke: undefined });
    expect((await call("woo_document", { id: PDF_ID }, neither)).organisatie).toBeUndefined();
  });

  test("no PDF reader: said, and not downloaded", async () => {
    const out = await runTest(drive(callE("woo_document", { id: PDF_ID })).pipe(Effect.provide(reader({ calls: 0 }, { pdfJs: null }))), { route: wooRoute(), clock: "test" });
    expect(notes(out)).toContain("pdftotext");
    expect(out.tekst).toBeUndefined();
    expect(world().calls).toHaveLength(1);
  });

  test("a reader that fails: the metadata and why", async () => {
    const broken = reader({ calls: 0 }, { pdfJs: { pdfTextJs: () => Promise.reject(new Error("bad xref")) } });
    const out = await runTest(drive(callE("woo_document", { id: PDF_ID })).pipe(Effect.provide(broken)), { route: wooRoute(), clock: "test" });
    expect(notes(out)).toContain("bad xref");
  });

  test("a file the download route no longer has", async () => {
    expect(notes(await none([PDF_FILE], () => text("", 404)))).toContain("no file");
  });

  test("an unknown id is input to fix, and is not cached", async () => {
    const twice = Effect.gen(function* () {
      const first = yield* viaRunner("woo_document", { id: "nope" });
      yield* viaRunner("woo_document", { id: "nope" });
      return first;
    });
    const r = await runTest(drive(twice), { route: wooRoute(), clock: "test" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("woo_search");
    expect(world().calls).toHaveLength(2);
  });

  test("upstream errors → isError, for the record and for the file", async () => {
    const record = await runTest(drive(viaRunner("woo_document", { id: PDF_ID })), { route: () => text("kapot", 500), clock: "test" });
    expect(record.isError).toBe(true);
    const file = await runTest(drive(viaRunner("woo_document", { id: PDF_ID })).pipe(Effect.provide(reader())), { route: wooRoute(fake([PDF_FILE], () => text("kapot", 500))), clock: "test" });
    expect(file.isError).toBe(true);
  });

  test("a record and its text are never served older than an hour, also when the source is down", async () => {
    let down = false;
    const route = wooRoute({ other: () => (down ? text("kapot", 503) : undefined) });
    const later = (wait: Duration.Input) =>
      Effect.gen(function* () {
        down = false;
        yield* viaRunner("woo_document", { id: PDF_ID });
        down = true;
        yield* TestClock.adjust(wait);
        return yield* viaRunner("woo_document", { id: PDF_ID });
      });
    const soon = await runTest(drive(later("50 minutes")).pipe(Effect.provide(reader())), { route, clock: "test" });
    expect(soon.text).toContain("warmtenet");
    const late = await runTest(drive(later("61 minutes")).pipe(Effect.provide(reader())), { route, clock: "test" });
    expect(late.isError).toBe(true);
  });

  test("a withdrawn record is not answered from the cache", async () => {
    let gone = false;
    const route = wooRoute({ other: (u) => (gone && u.pathname.startsWith(API) ? text("", 404) : undefined) });
    const program = Effect.gen(function* () {
      yield* viaRunner("woo_document", { id: PDF_ID });
      gone = true;
      yield* TestClock.adjust("65 minutes");
      return yield* viaRunner("woo_document", { id: PDF_ID });
    });
    const r = await runTest(drive(program).pipe(Effect.provide(reader())), { route, clock: "test" });
    expect(r.isError).toBe(true);
  });

  test("the download route gets 180 s", () => {
    expect(tool("woo_document").deadlineSeconds).toBe(180);
    expect(DETAIL_OEP.versies).toHaveLength(1);
  });
});
