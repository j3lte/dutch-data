// `vindplaatsen` names journals, never the people who annotated the ruling there (#173). The names below are invented.
import { describe, expect, test } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { formatResult } from "../../../src/format.ts";
import { parseDoc, withoutAnnotator } from "../../../src/sources/rechtspraak/document.ts";
import { SOURCE } from "../../../src/sources/rechtspraak/client.ts";
import { source } from "../../../src/sources/rechtspraak/index.ts";
import { type Route, runDriven, text } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const ECLI = "ECLI:NL:HR:2024:1000";
const NAME = "Q.Z. Verzonnen";

const LIST = [
  "Rechtspraak.nl",
  "RvdW 2024/724",
  `NJ 2005, 482 met annotatie van ${NAME}`,
  `NJ 2005, 482 met annotatie van W. Bedacht`,
  `met noot van ${NAME}`,
]
  .map((v) => `<rdf:li>${v}</rdf:li>`)
  .join("");

function annotated(name: string): string {
  return fixture(name).replace(/<rdf:list>[\s\S]*<\/rdf:list>/, `<rdf:list>${LIST}</rdf:list>`);
}

describe("withoutAnnotator", () => {
  test.each<[string, string]>([
    ["NJ 2005, 482 met annotatie van Q.Z. Verzonnen", "NJ 2005, 482"],
    ["NTFR 2007/878 met annotatie van mr. Q.Z. Verzonnen MRE MRICS RV", "NTFR 2007/878"],
    ["AA20240775 met annotatie van Jan Q.Z. Verzonnen", "AA20240775"],
    ["TvHB 2024/09, UDH:TvHB/18242 met annotatie van mr. D.J.A. van den Verzonnen", "TvHB 2024/09, UDH:TvHB/18242"],
    ["V-N 2016/15.20 met annotatie van Redactie", "V-N 2016/15.20"],
    ["Arbeidsrecht in 50 uitspraken 2012, p. 116 met annotatie van Verzonnen, Bedacht, Gedroomd", "Arbeidsrecht in 50 uitspraken 2012, p. 116"],
    ["NJ 2005/1 met annotaties van Verzonnen en Bedacht", "NJ 2005/1"],
    ["NJ 2005/1 Met Noot van Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1 met noten van Verzonnen en Bedacht", "NJ 2005/1"],
    ["NJ 2005/1 met annotatie van Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1, m.nt. Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1 m. nt. Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1 M.nt Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1; mnt. Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1 (m.nt. Verzonnen)", "NJ 2005/1"],
    ["NJ 2005/1 [met annotatie van Verzonnen]", "NJ 2005/1"],
    ["NJ 2005/1 - met annotatie van Verzonnen", "NJ 2005/1"],
    ["NJ 2005/1 – met annotatie van Verzonnen", "NJ 2005/1"],
    ["met annotatie van Verzonnen", ""],
  ])("%s", (ref, expected) => {
    expect(withoutAnnotator(ref)).toBe(expected);
  });

  test.each([
    "EeR 2020, afl. 3, p. 109",
    "M en R 2005, 68K",
    "Gst. 2010-1, 5",
    "Rechtspraak.nl",
    "JOR 2001/5 met annex",
    "Helmnt. 2001",
    "Tijdschrift met nootmuskaat 4",
    " NJ 2005, 482, ",
    "NJ 2005/1 [verkort] -",
  ])("leaves %p as it is", (ref) => {
    expect(withoutAnnotator(ref)).toBe(ref);
  });
});

test("parseDoc shortens vindplaatsen, drops empty ones and the duplicates that arise", () => {
  expect(parseDoc(annotated("hr-2024-1000.xml")).vindplaatsen).toEqual(["Rechtspraak.nl", "RvdW 2024/724", "NJ 2005, 482"]);
});

const route: Route = (u) => {
  if (u.pathname === "/uitspraken/content") {
    return text(annotated(u.searchParams.get("return") === "META" ? "hr-2024-1000-meta.xml" : "hr-2024-1000.xml"), 200, "application/xml");
  }
  if (u.pathname === "/uitspraken/zoeken") {
    const feed = `<feed><subtitle>Aantal gevonden ECLI's: 1</subtitle><entry><id>${ECLI}</id><title>${ECLI}, Hoge Raad, 02-07-2024, 22/01514</title></entry></feed>`;
    return text(u.searchParams.get("max") === "0" ? `<feed><subtitle>Aantal gevonden ECLI's: 1</subtitle></feed>` : feed, 200, "application/xml");
  }
  return undefined;
};

/** The tool call as the runner makes it, its answer as a client reads it. */
function callE(name: string, input: Record<string, unknown>): Effect.Effect<string, unknown, ToolServices> {
  const t = source.tools.find((x) => x.name === name) as ToolDef;
  // the helpers in schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  const call = Effect.flatMap(decoded, (i) => t.handler(i)) as Effect.Effect<unknown, unknown, ToolServices>;
  return Effect.map(call, (out) => formatResult(out, "json"));
}

function answer(name: string, input: Record<string, unknown>): Promise<string> {
  return runDriven(callE(name, input), { route });
}

describe("no tool returns an annotator", () => {
  test.each<[string, string, Record<string, unknown>]>([
    ["rechtspraak_ruling metaOnly", "rechtspraak_ruling", { ecli: [ECLI], metaOnly: true }],
    ["rechtspraak_ruling in full", "rechtspraak_ruling", { ecli: [ECLI] }],
    ["rechtspraak_search withMetadata", "rechtspraak_search", { limit: 1, withMetadata: true }],
  ])("%s", async (_, name, input) => {
    const out = await answer(name, input);
    expect(out).toContain("NJ 2005, 482");
    expect(out).not.toContain("Verzonnen");
    expect(out).not.toContain("Bedacht");
    expect(out).not.toContain("annotatie");
  });
});

// rows written before the names were cut: the keys changed, so they are not served
test.each(["meta", "doc2"])("a fresh `%s:` row with an annotator is not served to metaOnly", async (prefix) => {
  const old = { ecli: ECLI, zaaknummers: [], procedures: [], rechtsgebieden: [], relaties: [], vindplaatsen: [`NJ 2005, 482 met annotatie van ${NAME}`] };
  const body = JSON.stringify(old);
  const out = await runDriven(
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + 3_600_000;
      yield* (yield* CacheStore)
        .query(SOURCE, `INSERT INTO entries VALUES ('${prefix}:${ECLI}', '${body}', 'json', 'none', ${body.length}, 0, ${until}, ${until}, 2)`)
        .pipe(Effect.orDie);
      return yield* callE("rechtspraak_ruling", { ecli: [ECLI], metaOnly: true });
    }),
    { route },
  );
  expect(out).toContain("NJ 2005, 482");
  expect(out).not.toContain("Verzonnen");
});
