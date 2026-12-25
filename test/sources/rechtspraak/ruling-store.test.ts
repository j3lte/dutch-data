// What the cache keeps of a ruling: its text once (findings C4.4).
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { SOURCE } from "../../../src/sources/rechtspraak/client.ts";
import { findDoc, packDoc, parseDoc, unpackDoc } from "../../../src/sources/rechtspraak/document.ts";
import { runDriven, text, type Route } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const ECLI = "ECLI:NL:HR:2024:1000";
const KEY = `doc3:${ECLI}`;

/** A ruling of real size (~300 KB of text): the fixture's three parts with many paragraphs each. */
function bigRuling(paragraphs: number): string {
  const para = (n: number) => `<para>Alinea ${n}: het hof overweegt dat de verdachte, gelet op artikel 420bis Sr, de gebruikelijke zorgvuldigheid niet in acht heeft genomen; zie ook ECLI:NL:HR:2019:${n}.</para>`;
  const body = (from: number) => Array.from({ length: paragraphs }, (_, i) => para(from + i)).join("");
  return fixture("hr-2024-1000.xml").replace(
    /<uitspraak[\s\S]*<\/uitspraak>/,
    `<uitspraak><uitspraak.info><para>HOGE RAAD</para></uitspraak.info>
<section role="procesverloop"><title>1 Procesverloop</title>${body(0)}</section>
<section role="overwegingen"><title>2 Beoordeling</title>${body(10_000)}</section>
<section role="beslissing"><title>3 Beslissing</title>${body(20_000)}</section></uitspraak>`,
  );
}

function route(xml: string): Route {
  return (u) => (u.pathname === "/uitspraken/content" ? text(xml, 200, "application/xml") : undefined);
}

describe("the cached ruling", () => {
  test("holds its text once: the stored value is about the text, not twice", async () => {
    const { stored, tekst, delen } = await runDriven(
      Effect.gen(function* () {
        const d = yield* findDoc(ECLI);
        const row = yield* (yield* CacheStore).get(SOURCE, KEY);
        return { stored: row?.read()?.length, tekst: d?.tekst?.length ?? 0, delen: d?.delen };
      }),
      { route: route(bigRuling(900)) },
    );
    expect(tekst).toBeGreaterThan(200_000);
    expect(Object.keys(delen ?? {})).toEqual(["procesverloop", "overwegingen", "beslissing"]);
    expect(stored).toBeDefined();
    expect(stored as number).toBeLessThan(tekst * 1.05);
  });
  test("a ruling stays fresh 30 days and is a fallback for 30 days more", async () => {
    const [row] = (await runDriven(
      Effect.gen(function* () {
        yield* findDoc(ECLI);
        return yield* (yield* CacheStore).query(SOURCE, "SELECT (fresh_until - fetched_at)/1000 AS fresh, (stale_until - fetched_at)/1000 AS stale FROM entries WHERE key = 'doc3:" + ECLI + "'");
      }),
      { route: route(bigRuling(3)) },
    )) as Array<{ fresh: number; stale: number }>;
    expect(row).toEqual({ fresh: 30 * 86_400, stale: 60 * 86_400 });
  });
  test("packDoc/unpackDoc: the document comes back exactly, keys in the same order", () => {
    const synth = fixture("doc-synthetic.xml");
    const xmls = [
      bigRuling(3),
      fixture("hr-2024-1000.xml"),
      synth,
      synth.replace(/ role="(procesverloop|overwegingen|beslissing)"/g, ""),
      synth.replace("<section><title>1 Procesverloop", '<section role="overwegingen"><title>1 Procesverloop'),
      fixture("hr-2024-1000-meta.xml"),
    ];
    for (const xml of xmls) {
      const d = parseDoc(xml);
      const back = unpackDoc(JSON.parse(JSON.stringify(packDoc(d))));
      expect(JSON.stringify(back)).toBe(JSON.stringify(d));
    }
  });
  test("a section role that is no slice of the text is kept as text", () => {
    const d = { ecli: "e", zaaknummers: [], procedures: [], rechtsgebieden: [], relaties: [], vindplaatsen: [], tekst: "a\n\nb", delen: { beslissing: "a\n\n\n\nb" } };
    expect(packDoc(d).delen).toEqual({ beslissing: "a\n\n\n\nb" });
    expect(unpackDoc(packDoc(d))).toEqual(d);
  });
});
