// Characterisation: the view rechtspraak_ruling returns is byte-identical whatever shape the cache keeps the document
// in. Golden file captured from the code before the stored value changed (2026-12-19).
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { rulingView, type RulingOptions } from "../../../src/sources/rechtspraak/ruling-view.ts";
import { runDriven, text, type Route } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const GOLDEN = join(import.meta.dirname, "..", "..", "fixtures", "rechtspraak", "ruling-views.golden.json");

const SYNTH = fixture("doc-synthetic.xml");
const NO_ROLES = SYNTH.replace(/ role="(procesverloop|overwegingen|beslissing)"/g, "");
const TWO_SAME_ROLE = SYNTH.replace("<section><title>1 Procesverloop", '<section role="overwegingen"><title>1 Procesverloop');

/** name → document; each served for its own ECLI. */
const DOCS: Record<string, { ecli: string; xml: string }> = {
  full: { ecli: "ECLI:NL:HR:2024:1000", xml: fixture("hr-2024-1000.xml") },
  "text outside sections": { ecli: "ECLI:NL:HR:2024:1000", xml: SYNTH },
  "no sections": { ecli: "ECLI:NL:HR:2024:1000", xml: NO_ROLES },
  "two sections, one role": { ecli: "ECLI:NL:HR:2024:1000", xml: TWO_SAME_ROLE },
};

const OPTIONS: Record<string, RulingOptions> = {
  whole: { metaOnly: false, chars: 0 },
  cut: { metaOnly: false, chars: 200 },
  "part overwegingen": { metaOnly: false, chars: 0, part: "overwegingen" },
  "part beslissing": { metaOnly: false, chars: 0, part: "beslissing" },
  "part procesverloop": { metaOnly: false, chars: 0, part: "procesverloop" },
  fragments: { metaOnly: false, chars: 0, re: /beslissing|verwerpt|Hoge Raad/i },
  meta: { metaOnly: true, chars: 0 },
};

function route(xml: string): Route {
  return (u) => (u.pathname === "/uitspraken/content" ? text(xml, 200, "application/xml") : undefined);
}

/** Every option, twice: the second pass is answered from the cache (the stored shape), the first from the parse. */
async function views(xml: string, ecli: string): Promise<string> {
  const out = await runDriven(
    Effect.gen(function* () {
      const passes: Record<string, unknown>[] = [];
      for (let pass = 0; pass < 2; pass++) {
        const one: Record<string, unknown> = {};
        for (const [name, o] of Object.entries(OPTIONS)) one[name] = yield* rulingView(ecli, o);
        passes.push(one);
      }
      return passes;
    }),
    { route: route(xml) },
  );
  expect(JSON.stringify(out[1])).toBe(JSON.stringify(out[0])); // cache hit = fresh parse
  return JSON.stringify(out[0]);
}

describe("rechtspraak_ruling view bytes", () => {
  if (process.env.WRITE_GOLDEN && !existsSync(GOLDEN)) {
    test("write golden", async () => {
      const g: Record<string, unknown> = {};
      for (const [name, d] of Object.entries(DOCS)) g[name] = JSON.parse(await views(d.xml, d.ecli));
      writeFileSync(GOLDEN, `${JSON.stringify(g, null, 1)}\n`);
    });
    return;
  }
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>;
  test.each(Object.keys(DOCS))("%s: identical to the golden views", async (name) => {
    const d = DOCS[name] as { ecli: string; xml: string };
    expect(JSON.parse(await views(d.xml, d.ecli))).toEqual(golden[name]);
    expect(await views(d.xml, d.ecli)).toBe(JSON.stringify(golden[name]));
  });
  test("the cases exist: no sections has no `delen`; text outside sections has text beyond them", () => {
    const g = golden as Record<string, Record<string, Record<string, unknown>>>;
    expect(g["no sections"]?.whole?.delen).toBeUndefined();
    expect(g["no sections"]?.["part beslissing"]?.let).toMatch(/geen gemarkeerde delen/);
    expect(g["text outside sections"]?.whole?.delen).toEqual(["overwegingen", "beslissing"]);
    expect(String(g["text outside sections"]?.whole?.tekst)).toContain("HOGE RAAD");
    expect(String(g["text outside sections"]?.["part overwegingen"]?.tekst)).not.toContain("HOGE RAAD");
  });
});
