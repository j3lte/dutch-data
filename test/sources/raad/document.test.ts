import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { source } from "../../../src/sources/raad/index.ts";
import { documentTool } from "../../../src/sources/raad/tools.ts";
import { drive, json, runDriven, runTest, text, type Route } from "../../support/effect.ts";
import { entityCalls, fixture, fixtureText, IDS, raadRoute, viaRunner, type Obj } from "./support.ts";

const noRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
const errorBody = (name: string, status: number): Response => new Response(fixtureText(name), { status, headers: { "content-type": "application/json" } });

async function read(input: Obj, route: Route = raadRoute()) {
  const out = await runDriven(noRetry(viaRunner(documentTool, input)), { route });
  return { ...out, data: out.isError ? ({} as Obj) : (JSON.parse(out.text) as Obj) };
}

/** The entity fixture, changed by `edit`, served for its id. */
function edited(fixtureName: string, edit: (e: Obj) => void): Route {
  return raadRoute((u) => {
    if (!u.pathname.startsWith("/api/entities/")) return undefined;
    const e = fixture<Obj>(fixtureName);
    if (decodeURIComponent(u.pathname).endsWith(String(e.entityId))) {
      edit(e);
      return json(e);
    }
    return undefined;
  });
}

function decodes(input: Record<string, unknown>): boolean {
  return Schema.decodeUnknownExit(documentTool.parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
}

describe("raad_document schema", () => {
  test("documented examples decode; agenda_item and other ids do not, with the hint", () => {
    expect(decodes({ id: IDS.document })).toBe(true);
    expect(decodes({ id: IDS.motion, perLid: true })).toBe(true);
    expect(decodes({ id: IDS.meetingPutten, zoek: "rondweg", max: 500 })).toBe(true);
    expect(decodes({ id: IDS.recording, offset: 0 })).toBe(true);
    expect(decodes({ id: "document:ibabs:provincie:provincie-utrecht:abc-1", max: 50000, offset: 8000, zoek: "ab" })).toBe(true);
    expect(decodes({ id: "agenda_item:ibabs:gemeente:houten:24cf904a" })).toBe(false);
    expect(decodes({ id: "https://openbesluitvorming.nl/x" })).toBe(false);
    expect(decodes({})).toBe(false);
    expect(decodes({ id: IDS.document, max: 499 })).toBe(false);
    expect(decodes({ id: IDS.document, max: 50001 })).toBe(false);
    expect(decodes({ id: IDS.document, offset: -1 })).toBe(false);
    expect(decodes({ id: IDS.document, zoek: "a" })).toBe(false);
  });

  test("a refused id says what to use instead, before any request", async () => {
    const seen: URL[] = [];
    const out = await read({ id: "agenda_item:ibabs:gemeente:houten:24cf904a" }, raadRoute(() => undefined, seen));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("agenda_item ids are not served: use the meeting id");
    expect(seen).toHaveLength(0);
  });

  test("the description stays short and names what each kind of id gives", () => {
    expect(Buffer.byteLength(documentTool.description)).toBeLessThanOrEqual(560);
    expect(documentTool.description).toContain("offset = volgende");
    expect(documentTool.description).toContain("votes per fractie");
    expect(documentTool.positional).toEqual(["id"]);
    expect(documentTool.readOnly).toBe(true);
  });
});

describe("raad_document: document", () => {
  test("a long text says that only the first pages are extracted, also when zoek finds nothing; a short one does not", async () => {
    const long = edited("entity-document.json", (e) => void (e.markdownText = "woord ".repeat(10_000)));
    for (const input of [{ id: IDS.document, max: 500 }, { id: IDS.document, zoek: "onvindbaar" }]) {
      const { data } = await read(input, long);
      expect((data.notes as string[]).join("\n")).toContain("first 40 pages");
    }
    const { data } = await read({ id: IDS.document, max: 500 });
    expect(((data.notes as string[] | undefined) ?? []).join("\n")).not.toContain("40 pages");
  });

  test("fields, the stable pdf link, the source link and the first window", async () => {
    const seen: URL[] = [];
    const { data, isError } = await read({ id: IDS.document, max: 500 }, raadRoute(() => undefined, seen));
    expect(isError).toBe(false);
    expect(entityCalls(seen)).toHaveLength(1);
    expect(entityCalls(seen)[0]?.pathname).toBe(`/api/entities/${encodeURIComponent(IDS.document)}`);
    expect(Object.keys(data).slice(0, 9)).toEqual(["id", "soort", "titel", "organisatie", "orgType", "datum", "vergadering", "pdf", "bronUrl"]);
    expect(data).toMatchObject({
      soort: "document",
      titel: "Agendabundel",
      organisatie: "Utrecht",
      orgType: "gemeente",
      datum: "2026-12-03",
      vergadering: "meeting:ibabs:gemeente:utrecht:e59b2a50-a98f-435e-a986-1c7d70c1f804",
      pdf: `https://openbesluitvorming.nl/api/entities/${encodeURIComponent(IDS.document)}/pdf`,
      afgekapt: true,
      volgende: 500,
    });
    expect(String(data.bronUrl)).toStartWith("https://api1.ibabs.eu/publicdownload.aspx");
    expect(String(data.tekst)).toHaveLength(500);
    expect(String(data.bron)).toContain("CC0");
    // the bucket address is not stable and never shown
    expect(JSON.stringify(data)).not.toContain("woozi-dev");
  });

  test("reading on: offset continues where volgende stopped", async () => {
    const all = (await read({ id: IDS.document, max: 50000 })).data;
    const first = (await read({ id: IDS.document, max: 600 })).data;
    const second = (await read({ id: IDS.document, max: 600, offset: Number(first.volgende) })).data;
    expect(second.vanaf).toBe(600);
    expect(String(first.tekst) + String(second.tekst)).toBe(String(all.tekst).slice(0, 1200));
    expect(all.afgekapt).toBe(false);
  });

  test("zoek lists passages with an offset to read there; with an offset it is just the window", async () => {
    const { data } = await read({ id: IDS.document, zoek: "WARMTENET" });
    const hits = data.treffers as { offset: number; fragment: string }[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(10);
    expect(hits.every((h) => h.fragment.toLowerCase().includes("warmtenet"))).toBe(true);
    expect(data.tekst).toBeUndefined();
    expect(data.tekens).toBeGreaterThan(1000);
    const back = (await read({ id: IDS.document, zoek: "warmtenet", offset: hits[0]?.offset, max: 500 })).data;
    expect(back.treffers).toBeUndefined();
    expect(String(back.tekst).toLowerCase()).toContain("warmtenet");
  });

  test("zoek without a match says so; a long text with many matches stops at 10 and says so", async () => {
    const none = (await read({ id: IDS.document, zoek: "zeppelin" })).data;
    expect(none.treffers).toEqual([]);
    expect((none.notes as string[]).join("\n")).toContain("No passage in the extracted text (at most about the first 40 pages) contains all words");
    const route = edited("entity-document.json", (e) => {
      e.markdownText = Array.from({ length: 14 }, (_, i) => `Alinea ${i} over het warmtenet. ${"vulling ".repeat(80)}`).join("\n");
    });
    const many = (await read({ id: IDS.document, zoek: "warmtenet" }, route)).data;
    expect(many.treffers).toHaveLength(10);
    expect((many.notes as string[]).join("\n")).toContain("More than 10 passages");
  });

  test("zoek together with offset, zoek without a word, and an offset past the end each say so", async () => {
    const notes = async (input: Obj): Promise<string> => (((await read({ id: IDS.document, ...input })).data.notes as string[] | undefined) ?? []).join("\n");
    expect(await notes({ zoek: "warmtenet", offset: 100 })).toContain("zoek is not used together with offset");
    expect(await notes({ zoek: "!!" })).toContain("no letters or digits");
    expect(await notes({ offset: 9_000_000 })).toContain("offset 9000000 is past the end of the text (");
    expect(await notes({ offset: 100 })).toBe("");
  });

  test("decomposed text (a letter and a separate accent) is found, and the offset reads there", async () => {
    const route = edited("entity-document.json", (e) => void (e.markdownText = `${"cafe\u0301 ".repeat(200)}een coo\u0308rdinator voor de wijk`));
    const hits = (await read({ id: IDS.document, zoek: "coördinator" }, route)).data.treffers as { offset: number }[];
    expect(hits).toHaveLength(1);
    const { tekst } = (await read({ id: IDS.document, offset: hits[0]?.offset, max: 500 }, route)).data;
    expect(String(tekst)).toContain("coördinator");
  });

  test("a document without text points to the pdf; one without a pdf has no link", async () => {
    const route = edited("entity-document.json", (e) => {
      delete e.markdownText;
      delete e.downloadUrl;
      delete e.pdfUrl;
    });
    const { data } = await read({ id: IDS.document }, route);
    expect(data.pdf).toBeNull();
    expect(data.tekst).toBeUndefined();
    expect((data.notes as string[]).join("\n")).toContain("no extracted text");
  });

  test("a source link with a space is encoded", async () => {
    const route = edited("entity-document.json", (e) => {
      e.sourceUrl = "https://x.example/a b.pdf";
    });
    expect((await read({ id: IDS.document }, route)).data.bronUrl).toBe("https://x.example/a%20b.pdf");
  });
});

describe("raad_document: motion", () => {
  test("outcome, counts from the tally, votes per fractie, the attachment link; no member names by default", async () => {
    const { data } = await read({ id: IDS.motion, max: 500 });
    expect(data).toMatchObject({
      soort: "motie",
      organisatie: "Houten",
      datum: "2026-07-14",
      vergadering: IDS.meeting,
      documentId: "document:ibabs:gemeente:houten:9df5307b-3afd-4c18-b798-254edfbb2252",
      pdf: `https://openbesluitvorming.nl/api/entities/${encodeURIComponent("document:ibabs:gemeente:houten:9df5307b-3afd-4c18-b798-254edfbb2252")}/pdf`,
    });
    const motie = data.motie as Obj;
    expect(motie).toMatchObject({ soort: "Moties", status: "aangenomen", uitkomst: "aangenomen", voor: 28, tegen: 0 });
    expect(motie.stemverklaring).toBeUndefined();
    const rows = motie.perFractie as { fractie: string; voor: number; tegen: number }[];
    expect(rows.map((r) => r.fractie)).toEqual([...rows.map((r) => r.fractie)].sort());
    expect(rows.reduce((n, r) => n + r.voor, 0)).toBe(6);
    expect(data.stemmen).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain("Kasius");
    expect((data.notes as string[]).join("\n")).toContain("voor/tegen only: abstention and absence are not distinguished.");
    expect(String(data.tekst)).toHaveLength(500);
  });

  test("perLid lists every member's vote", async () => {
    const { data } = await read({ id: IDS.motion, perLid: true });
    const stemmen = data.stemmen as { naam: string; fractie: string; stem: string }[];
    expect(stemmen).toHaveLength(6);
    expect(stemmen[0]).toEqual({ naam: "Kasius, S.", fractie: "Partij ITH", stem: "voor" });
    expect((data.notes as string[]).join("\n")).not.toContain("perLid");
  });

  test("a split vote: the tally is the total, perFractie counts voor and tegen per fractie, the stemverklaring is shown", async () => {
    const route = edited("entity-motion.json", (e) => {
      const m = e.motion as { votes: Obj[]; tally: Obj; vote_summary?: string; result: string };
      m.votes = [
        { group_name: "VVD", option: "tegen", voter_name: "A" },
        { group_name: "CDA", option: "voor", voter_name: "B" },
        { group_name: "CDA", option: "voor", voter_name: "C" },
        { group_name: "CDA", option: "tegen", voter_name: "D" },
      ];
      m.tally = { in_favour: 2, against: 2 };
      m.result = "verworpen";
      m.vote_summary = "Verworpen met 2 stemmen voor, 2 tegen";
    });
    const motie = (await read({ id: IDS.motion }, route)).data.motie as Obj;
    expect(motie).toMatchObject({ uitkomst: "verworpen", voor: 2, tegen: 2, stemverklaring: "Verworpen met 2 stemmen voor, 2 tegen" });
    expect(motie.perFractie).toEqual([{ fractie: "CDA", voor: 2, tegen: 1 }, { fractie: "VVD", voor: 0, tegen: 1 }]);
  });

  test("no votes and no attachment: the notes say what is published for this motion", async () => {
    const route = edited("entity-motion.json", (e) => {
      (e.motion as Obj).votes = [];
      delete (e.motion as Obj).tally;
      delete e.markdownText;
      delete e.pdfEntityId;
    });
    const { data } = await read({ id: IDS.motion, perLid: true }, route);
    const motie = data.motie as Obj;
    expect(motie).toMatchObject({ voor: null, tegen: null, perFractie: [] });
    expect(data.documentId).toBeNull();
    expect(data.pdf).toBeNull();
    const notes = (data.notes as string[]).join("\n");
    expect(notes).toContain("No per-member votes are published for this motion");
    expect(notes).toContain("This motion has no attachment");
  });

  test("an attachment without extracted text points to its pdf", async () => {
    const { data } = await read({ id: IDS.motion }, edited("entity-motion.json", (e) => void delete e.markdownText));
    expect(data.pdf).toStartWith("https://openbesluitvorming.nl/api/entities/");
    expect((data.notes as string[]).join("\n")).toContain("The attachment has no extracted text (perhaps a scan): the pdf link has the original.");
  });

  test("zoek works on the attachment text", async () => {
    const route = edited("entity-motion.json", (e) => {
      e.markdownText = `Overwegende dat het CMK-gebied ${"vulling ".repeat(60)} verdient regie.`;
    });
    const hits = (await read({ id: IDS.motion, zoek: "regie" }, route)).data.treffers as { offset: number }[];
    expect(hits).toHaveLength(1);
  });
});

describe("raad_document: meeting", () => {
  test("agenda, moties and (no) recordings of an iBabs meeting", async () => {
    const { data } = await read({ id: IDS.meeting });
    expect(data).toMatchObject({ soort: "vergadering", organisatie: "Houten", datum: "2026-07-14" });
    expect(String(data.bronUrl)).toContain("bestuurlijkeinformatie.nl");
    const agenda = data.agenda as { nr: number; titel: string; documenten: { id: string; naam: string }[] }[];
    expect(agenda).toHaveLength(12);
    // iBabs has no number: the order stands in
    expect(agenda[0]).toMatchObject({ nr: 1, titel: "Opening", documenten: [] });
    expect(agenda.some((a) => a.documenten.length === 10)).toBe(true);
    expect(agenda.flatMap((a) => a.documenten)[0]).toEqual({ id: "document:ibabs:gemeente:houten:77f00057-2138-4a0d-baae-1db5e68caa8f", naam: "2026-07-14 Gemeenteraad Agenda v5" });
    const moties = data.moties as Obj[];
    expect(moties).toHaveLength(3);
    expect(moties[0]).toEqual({ id: "motion:ibabs:gemeente:houten:ce45747d-07f9-4fca-9cab-e5e68326945c", naam: "026-2026 Voorkom woningspeculatie en bescherm woningen voor Houtense inwoners", soort: "Moties", status: "aangenomen", uitkomst: "aangenomen", voor: 28, tegen: 0 });
    expect(data.opnames).toEqual([]);
    expect(data.fragmenten).toBeUndefined();
  });

  test("zoek in a meeting without recordings says there is no transcript", async () => {
    const { data } = await read({ id: IDS.meeting, zoek: "woningbouw" });
    expect(data.fragmenten).toBeUndefined();
    expect((data.notes as string[]).join("\n")).toContain("no recordings");
  });

  test("a Notubiz meeting: numbers, recordings with a stream link, and a hint to search the transcript", async () => {
    const { data } = await read({ id: IDS.meetingPutten });
    const agenda = data.agenda as { nr: string }[];
    expect(agenda.map((a) => a.nr)).toEqual(["1", "2", "3", "4"]);
    expect(data.opnames).toEqual([{ id: IDS.recording, type: "video", duurMin: 171, transcript: true, hoofdstukken: 3, streamUrl: expect.stringContaining("playlist.m3u8") }]);
    expect((data.notes as string[]).join("\n")).toContain("raad_document with zoek finds the moment");
  });

  test("zoek finds the moment: start as h:mm:ss, seconds, a window around the match, the speech-recognition note", async () => {
    const { data } = await read({ id: IDS.meetingPutten, zoek: "RONDWEG" });
    const hits = data.fragmenten as { opname: string; start: string; seconden: number; tekst: string }[];
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ opname: IDS.recording, start: "0:41:12", seconden: 2472 });
    expect(hits[0]?.tekst.toLowerCase()).toContain("rondweg");
    expect(hits[0]?.tekst.length).toBeLessThanOrEqual(304);
    expect((data.notes as string[]).join("\n")).toContain("speech recognition, no speaker names: not a quote of a named member.");
  });

  const spoken = (texts: string[], second: string[] = []) =>
    edited("entity-meeting-recording.json", (e) => {
      const rec = (e.recordings as Obj[])[0]!;
      const segments = (list: string[]) => list.map((text, i) => ({ start_seconds: i * 60, text }));
      e.recordings = [{ ...rec, segments: segments(texts) }, { ...rec, id: "recording:second", segments: segments(second) }];
    });
  const moments = async (zoek: string, route: ReturnType<typeof edited>) => {
    const { data } = await read({ id: IDS.meetingPutten, zoek }, route);
    return { starts: (data.fragmenten as { start: string }[]).map((f) => f.start), notes: (data.notes as string[]).join("\n"), data };
  };

  test("the words may be spread over neighbouring segments: the moment starts where the first one is said", async () => {
    const route = spoken(["Opening.", "Over de rondweg nu.", "Even tussendoor.", "Daar horen geluidsschermen bij.", "Sluiting."]);
    const r = await moments("geluidsschermen rondweg", route);
    expect(r.starts).toEqual(["0:01:00"]);
    expect((r.data.fragmenten as { tekst: string }[])[0]?.tekst).toContain("geluidsschermen");
    expect(r.notes).not.toContain("any of");
  });

  test("words far apart, or in two recordings, are not one moment: then any word, with a note", async () => {
    const far = spoken(["De rondweg.", "a", "b", "De geluidsschermen."]);
    const two = spoken(["a", "De rondweg."], ["De geluidsschermen."]);
    for (const route of [far, two]) {
      const r = await moments("rondweg geluidsschermen", route);
      expect(r.starts).toHaveLength(2);
      expect(r.notes).toContain("No moment holds all words: these hold any of them.");
    }
  });

  test("no word said at all says so", async () => {
    const r = await moments("zeppelin luchtschip", spoken(["De rondweg."]));
    expect(r.starts).toEqual([]);
    expect(r.notes).toContain("No moment in the transcripts holds any of these words");
  });

  test("a meeting without transcript text says so", async () => {
    const route = edited("entity-meeting-recording.json", (e) => {
      for (const r of e.recordings as Obj[]) r.segments = [];
    });
    const { data } = await read({ id: IDS.meetingPutten, zoek: "rondweg" }, route);
    expect((data.opnames as Obj[])[0]?.transcript).toBe(false);
    expect((data.notes as string[]).join("\n")).toContain("no transcript");
  });

  test("caps: 60 agenda items, 10 documents an item, 20 moments; each cut is a note", async () => {
    const route = edited("entity-meeting-recording.json", (e) => {
      e.agenda = Array.from({ length: 75 }, (_, i) => ({
        id: `agenda_item:x:${i}`,
        title: `Punt ${i}`,
        order: i + 1,
        documents: i === 0 ? Array.from({ length: 14 }, (_x, d) => ({ id: `document:notubiz:gemeente:putten:${d}`, name: `Stuk ${d}` })) : undefined,
      }));
      (e.recordings as { segments: Obj[] }[])[0]!.segments = Array.from({ length: 30 }, (_, i) => ({ start_seconds: i * 60, text: `Over de rondweg, deel ${i}.` }));
    });
    const { data } = await read({ id: IDS.meetingPutten }, route);
    const agenda = data.agenda as { documenten: unknown[] }[];
    expect(agenda).toHaveLength(60);
    expect(agenda[0]?.documenten).toHaveLength(10);
    const notes = (data.notes as string[]).join("\n");
    expect(notes).toContain("Agenda cut to the first 60 of 75 items.");
    expect(notes).toContain("more than 10 documents");
    // a transcript search answers with the moments, not the agenda
    const searched = (await read({ id: IDS.meetingPutten, zoek: "rondweg" }, route)).data;
    expect(searched.fragmenten).toHaveLength(20);
    expect(searched).not.toHaveProperty("agenda");
    expect(searched).not.toHaveProperty("moties");
    const searchedNotes = (searched.notes as string[]).join("\n");
    expect(searchedNotes).toContain("30 moments match: showing the first 20");
    expect(searchedNotes).toContain("agenda and moties are left out");
    expect(searchedNotes).not.toContain("Agenda cut");
  });

  test("a huge meeting is bounded as a whole, with a note", async () => {
    const route = edited("entity-meeting.json", (e) => {
      e.agenda = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, title: "T".repeat(3000), order: i + 1, documents: [] }));
    });
    const { data } = await read({ id: IDS.meeting }, route);
    expect(JSON.stringify(data).length).toBeLessThan(135_000);
    expect((data.notes as string[]).join("\n")).toContain("too large");
  });
});

describe("raad_document: recording", () => {
  test("a recording is read as its meeting: one extra request, and a note", async () => {
    const seen: URL[] = [];
    const { data } = await read({ id: IDS.recording, zoek: "rondweg" }, raadRoute(() => undefined, seen));
    expect(entityCalls(seen).map((u) => decodeURIComponent(u.pathname.slice("/api/entities/".length)))).toEqual([IDS.recording, IDS.meetingPutten]);
    expect(data.id).toBe(IDS.meetingPutten);
    expect(data.soort).toBe("vergadering");
    expect((data.fragmenten as unknown[]).length).toBe(1);
    expect((data.notes as string[]).join("\n")).toContain(`${IDS.recording} is a recording; this is its meeting ${IDS.meetingPutten}.`);
  });

  test("a recording without a meeting is an input error with a way on", async () => {
    const route = edited("entity-recording.json", (e) => {
      delete e.meetingId;
    });
    const out = await read({ id: IDS.recording }, route);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("names no meeting");
    expect(out.text).toContain("raad_search");
  });
});

describe("raad_document: errors and caching", () => {
  test("404: no such item, use an id from raad_search", async () => {
    const out = await read({ id: IDS.document }, raadRoute((u) => (u.pathname.startsWith("/api/entities/") ? errorBody("error-entity-not-found.json", 404) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain(`no item ${IDS.document}`);
    expect(out.text).toContain("Use an id from raad_search.");
  });

  test("410: the reason and the day, and the griffie", async () => {
    const out = await read({ id: IDS.document }, raadRoute((u) => (u.pathname.startsWith("/api/entities/") ? errorBody("error-entity-removed.json", 410) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("removed_at_source");
    expect(out.text).toContain("2026-10-10");
    expect(out.text).toContain("ask the griffie");
  });

  test("500 is an error naming the source", async () => {
    const out = await read({ id: IDS.document }, raadRoute((u) => (u.pathname.startsWith("/api/entities/") ? text("down", 500) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("raad");
  });

  test("the same item is served from the cache within the hour: the page changes (max, offset, zoek) cost no request", async () => {
    const seen: URL[] = [];
    const route = raadRoute(() => undefined, seen);
    await runDriven(
      Effect.gen(function* () {
        yield* viaRunner(documentTool, { id: IDS.document, max: 500 });
        yield* viaRunner(documentTool, { id: IDS.document, max: 500, offset: 500 });
        yield* viaRunner(documentTool, { id: IDS.document, zoek: "warmtenet" });
      }),
      { route },
    );
    expect(entityCalls(seen)).toHaveLength(1);
  });

  test("a 410 after a stored 200 (TTL passed) is the error, not the old text; the stale limit is an hour", async () => {
    let gone = false;
    const seen: URL[] = [];
    const route = raadRoute((u) => (gone && u.pathname.startsWith("/api/entities/") ? errorBody("error-entity-removed.json", 410) : undefined), seen);
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          const first = yield* viaRunner(documentTool, { id: IDS.document });
          yield* TestClock.adjust("2 hours");
          gone = true;
          const second = yield* viaRunner(documentTool, { id: IDS.document });
          const third = yield* viaRunner(documentTool, { id: IDS.document });
          return { first, second, third };
        }),
      ),
      { route },
    );
    expect(result.first.isError).toBe(false);
    expect(result.second.isError).toBe(true);
    expect(result.second.text).toContain("was removed");
    expect(result.third.isError).toBe(true);
    expect(entityCalls(seen)).toHaveLength(3);
  });

  test("the source down: the stored copy answers up to an hour after it was read, never later (a removal must reach the model)", async () => {
    let down = false;
    const route = raadRoute((u) => (down && u.pathname.startsWith("/api/entities/") ? text("down", 500) : undefined));
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          const first = yield* viaRunner(documentTool, { id: IDS.document });
          // past the 30 minutes it is fresh, so the source is asked and fails
          yield* TestClock.adjust("45 minutes");
          down = true;
          const within = yield* viaRunner(documentTool, { id: IDS.document });
          yield* TestClock.adjust("16 minutes");
          const gone = yield* viaRunner(documentTool, { id: IDS.document });
          return { first, within, gone };
        }),
      ),
      { route },
    );
    expect(result.within.isError).toBe(false);
    expect(result.within.text).toBe(result.first.text);
    expect(result.gone.isError).toBe(true);
    expect(result.gone.text).toContain("raad");
  });
});

describe("raad_document over MCP", () => {
  function viaMcp(route: Route, input: Record<string, unknown>) {
    return runTest(
      drive(
        Effect.gen(function* () {
          const config = yield* AppConfig;
          const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
          const listed = yield* client.listTools({});
          const result = yield* client.callTool({ name: "raad_document", arguments: input });
          return { listed, result };
        }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      ),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("the input schema lists id as required; a motion answers as TOON with the per-fractie rows", async () => {
    const { listed, result } = await viaMcp(raadRoute(), { id: IDS.motion });
    const tool = listed.tools.find((t) => t.name === "raad_document");
    expect(tool?.inputSchema.required).toEqual(["id"]);
    expect(Object.keys((tool?.inputSchema as { properties: Obj }).properties)).toEqual(["id", "max", "offset", "zoek", "perLid"]);
    expect(result.isError).toBeFalsy();
    const out = textOf(result as never);
    expect(out).toContain("perFractie");
    expect(out).toContain("Partij D66");
    expect(out).toContain("openbesluitvorming.nl");
  });

  test("a removed item is an isError result with the hint", async () => {
    const { result } = await viaMcp(raadRoute((u) => (u.pathname.startsWith("/api/entities/") ? errorBody("error-entity-removed.json", 410) : undefined)), { id: IDS.document });
    expect(result.isError).toBe(true);
    expect(textOf(result as never)).toContain("griffie");
  });
});
