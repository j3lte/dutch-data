// The matcher of the PDOK index: which nationwide OGC APIs a question is about (pure, no network).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { matchPdok, pdokByTitle, sameData } from "../../../src/sources/overheid/pdok-match.ts";
import { ELSEWHERE } from "../../../src/sources/overheid/pdok-words.ts";
import { reducePdok } from "../../../src/sources/overheid/pdok-index.ts";
import { INDEX_BODY, ngr } from "./pdok-fixture.ts";

const APIS = reducePdok(INDEX_BODY) ?? [];
const paths = (q: string) => matchPdok(q, APIS).map((h) => h.pad);

describe("reducePdok", () => {
  test("only OGC APIs, without the tile-only one, with clean titles and endpoints", () => {
    // of 139 entries: 129 are OGC APIs, one of those is tile-only
    expect(APIS.length).toBe(128);
    expect(APIS.find((a) => a.pad === "kadaster/brt-achtergrondkaart")).toBeUndefined();
    const top10 = APIS.find((a) => a.pad === "kadaster/brt-top10nl");
    expect(top10).toMatchObject({ titel: "BRT TOP10NL", endpoint: "https://api.pdok.nl/kadaster/brt-top10nl/ogc/v1" });
    for (const a of APIS) {
      expect(a.titel).not.toContain("(OGC API)");
      expect(a.wat.length).toBeLessThanOrEqual(160);
      expect(a.wat).not.toMatch(/\s\s/);
    }
  });
  test("a long description is cut at a word with an ellipsis", () => {
    const wat = APIS.find((a) => a.pad === "rvo/natura2000")?.wat ?? "";
    expect(wat).toEndWith("…");
    expect(wat.length).toBeGreaterThan(100);
  });
  test("a long title is cut for the answer only, matching reads all of it", () => {
    const long = { titel: `Zwemwater ${"x ".repeat(200)}(INSPIRE geharmoniseerd)`, pad: "a/b", endpoint: "https://api.pdok.nl/a/b/ogc/v1", wat: "d" };
    const titel = matchPdok("zwemwater inspire", [long])[0]?.titel ?? "";
    expect(titel.length).toBeLessThanOrEqual(160);
    expect(titel).toEndWith("…");
  });
  test.each([
    ["no apis key", {}],
    ["not an object", "<html>"],
    ["too few OGC APIs", { apis: INDEX_BODY.apis.slice(0, 5) }],
  ])("refuses a body that is not the index: %s", (_why, body) => {
    expect(reducePdok(body)).toBeUndefined();
  });
});

describe("matchPdok", () => {
  test.each([
    ["ligt dit in een Natura 2000 gebied", ["rvo/natura2000"]],
    ["ligt dit in een Natura 2000-gebied", ["rvo/natura2000"]],
    ["Natura2000-gebieden in Utrecht", ["rvo/natura2000"]],
    ["BGT-data", ["kadaster/bgt"]],
    ["BRP-gewaspercelen", ["rvo/gewaspercelen"]],
    ["wegen in Utrecht", ["rws/nationaal-wegenbestand-wegen"]],
    ["nationaal park de hoge veluwe", ["rvo/nationale-parken"]],
    ["dijken langs de Maas", ["hwh/waterschappen-keringen-imwa"]],
    ["beschermde gebieden", ["rvo/nationaal-beschermde-gebieden-cdda", "rce/beschermde-gebieden-cultuurhistorie"]],
    ["KRM beschermde gebieden", ["rvo/krm-beschermde-gebieden", "rws/kaderrichtlijn-mariene-strategie"]],
    ["geografische namen", ["kadaster/brt-geografische-namen"]],
    ["publiekrechtelijke beperkingen op mijn perceel", ["kadaster/brk-publiekrechtelijke-beperkingen-wkpb"]],
    ["is mijn huis een beschermd stadsgezicht", ["rce/beschermde-gebieden-cultuurhistorie"]],
    ["beschermde stads- en dorpsgezichten", ["rce/beschermde-gebieden-cultuurhistorie"]],
    ["rijksbeschermd stadsgezicht", ["rce/beschermde-gebieden-cultuurhistorie"]],
    ["N2000 gebieden", ["rvo/natura2000"]],
    ["warmte-koudeopslag", ["rvo/potentieel-warmte-koude-opslagsystemen"]],
    ["warmte koude opslag bij mij", ["rvo/potentieel-warmte-koude-opslagsystemen"]],
    ["ramsar", ["rvo/wetlands"]],
    ["spoorovergangen in Ede", ["prorail/spoorwegen"]],
    ["natura 2000 inspire", ["rvo/natura2000-geharmoniseerd"]],
    ["funderingsproblematiek", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["risico op funderingsproblemen in Gouda", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["foundation problems", ["rvo/indicatieve-aandachtsgebieden-funderingsproblematiek"]],
    ["gewaspercelen bij Ede", ["rvo/gewaspercelen"]],
    ["crop parcels", ["rvo/gewaspercelen"]],
    ["railway tracks", ["prorail/spoorwegen"]],
    ["train stations", ["prorail/spoorwegen"]],
    ["waterkeringen Utrecht", ["hwh/waterschappen-keringen-imwa"]],
    ["dijken", ["hwh/waterschappen-keringen-imwa"]],
    ["waterschapsgrenzen", ["hwh/waterschappen-waterbeheergebieden-imwa"]],
    ["national parks in the Netherlands", ["rvo/nationale-parken"]],
    ["nationale parken in Overijssel", ["rvo/nationale-parken"]],
    ["windsnelheid op 100 meter", ["rvo/windsnelheden"]],
    ["wind speed", ["rvo/windsnelheden"]],
    ["riolering", ["rioned/beheer-stedelijk-watersystemen-gwsw"]],
    ["bodemgebruik 2015", ["cbs/bestand-bodemgebruik-2015"]],
    ["TOP10NL", ["kadaster/brt-top10nl"]],
    ["BGT", ["kadaster/bgt"]],
  ])("%s", (q, want) => {
    expect(want).not.toBeEmpty();
    expect(paths(q).slice(0, want.length)).toEqual(want);
  });

  test.each(["waterschappen in Utrecht", "wie is mijn waterschap"])("%s: the water boards' areas only", (q) => {
    expect(paths(q)).toEqual(["hwh/waterschappen-waterbeheergebieden-imwa"]);
  });
  test("volledig: every word is covered, a place included", () => {
    expect(matchPdok("windsnelheid op 100 meter", APIS)[0]?.volledig).toBe(true);
    expect(matchPdok("wat is de windsnelheid in De Bilt", APIS)[0]?.volledig).toBe(false);
  });
  test("the newest year of a family wins when the question names none", () => {
    expect(paths("bodemgebruik")).toContain("cbs/bestand-bodemgebruik-2017");
    expect(paths("bodemgebruik")).not.toContain("cbs/bestand-bodemgebruik-2015");
  });
  test("feedback sets only on request", () => {
    expect(paths("bgt")).not.toContain("kadaster/bgt-terugmeldingen");
    expect(paths("bgt terugmeldingen")).toContain("kadaster/bgt-terugmeldingen");
  });
  test("coverage says how much of the question the title covers", () => {
    expect(matchPdok("gewaspercelen", APIS)[0]?.dekking).toBe(1);
    expect(matchPdok("risico op funderingsproblemen in Gouda", APIS)[0]?.dekking).toBeLessThan(1);
  });
  test("at most three", () => {
    expect(paths("noordzee")).toHaveLength(3);
  });
  test("a much weaker hit next to the best one is left out", () => {
    expect(paths("kwetsbare agglomeraties")).toEqual(["rws/kwetsbaar-gebied-agglomeraties"]);
  });
  test("the INSPIRE double of a plain set is left out", () => {
    expect(paths("gewaspercelen")).toEqual(["rvo/gewaspercelen"]);
  });

  // as important as the hits: these belong to another tool, or to no PDOK API at all
  test.each([
    "",
    "hoeveel inwoners heeft Utrecht",
    "gemiddelde WOZ-waarde per gemeente",
    "geregistreerde misdrijven per wijk",
    "waterstand Lobith",
    "gemeentegrenzen",
    "kadastraal perceel Dam 1",
    "parkeren",
    "verkeersongelukken op wegen",
    "speed limits",
    "bouwjaar van gebouwen",
    "population by age",
    "wijken en buurten",
    "laadpalen Rotterdam",
    "aanbestedingen",
    "In welk jaar is het huis aan de Kerkstraat 12 in Zwolle gebouwd?",
    "Zoek in de datacatalogus van de overheid naar datasets over aanbestedingen",
    "In welke wijk wonen de meeste mensen met een beperking?",
    "inwoners per stedelijk gebied",
    "kwetsbare wijken",
    "kaderrichtlijn water",
    "misdrijven per jaar",
    "wat is de postcode van mijn adres",
    "In welke provincie is de verspreiding van corona het grootst?",
    "stadsbus",
    "bomen in de stad",
    "stads",
  ])("no PDOK API for '%s'", (q) => {
    expect(paths(q)).toEqual([]);
  });
});

describe("every API is found by its own title", () => {
  /** Its title has only COMMON words: none says what the set is about. */
  const NOT_BY_TITLE = new Set(["kvk/overheidsdiensten-geharmoniseerd"]);
  const plain = (titel: string) => titel.replace(/\s*\(inspire.*?\)/i, "").toLowerCase();
  test("or by the plain version of it", () => {
    const missed = APIS.filter((a) => !ELSEWHERE.test(a.pad))
      .filter((a) => !matchPdok(plain(a.titel), APIS).some((h) => a.pad.startsWith(h.pad) || plain(a.titel).startsWith(plain(h.titel).replace("…", ""))))
      .map((a) => a.pad);
    expect(missed.filter((p) => !NOT_BY_TITLE.has(p))).toEqual([]);
  });
});

/** Eval questions for which a PDOK API is the right offer. */
const EVAL_HITS = new Set([
  "Ik zoek de BGT-kaartlaag van wegdelen in Nederland. Via welke API kan ik die downloaden?",
  // the API that bodem_nearby and bodem_groundwater read; the bodem source itself comes first in the answer
  "Is het grondwater bij het Domplein in Utrecht de afgelopen jaren gezakt? Kijk naar een meetput in de buurt.",
]);
const EVAL_QUESTION = /"(?:query|question|prompt|vraag|q)":\s*"((?:[^"\\]|\\.)*)"/g;

function evalQuestions(): string[] {
  const dir = join(import.meta.dirname, "..", "..", "..", "evals");
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".json") && !f.includes("baseline"));
  return files.flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(EVAL_QUESTION)].map((m) => JSON.parse(`"${m[1]}"`) as string));
}

describe("the eval questions against the full index", () => {
  const all = [...new Set(evalQuestions())];
  // in batches: all of them in one test took 0.7 s, and more than the test's 5 s on a busy machine
  const BATCH = 100;
  const batches = Array.from({ length: Math.ceil(all.length / BATCH) }, (_, i): [number, string[]] => [i + 1, all.slice(i * BATCH, (i + 1) * BATCH)]);
  test("there are questions to check", () => {
    expect(all.length).toBeGreaterThan(100);
  });
  test.each(batches)("only the allowlisted ones get a PDOK API: batch %i", (_n, questions) => {
    const hits = questions.filter((q) => paths(q).length);
    const unexpected = hits.filter((q) => !EVAL_HITS.has(q)).map((q) => `${q} -> ${paths(q).join(", ")}`);
    expect(unexpected, "add the question to EVAL_HITS when the hit is right, else fix the matcher").toEqual([]);
  });
});

describe("sameData", () => {
  const byTitle = pdokByTitle(APIS);
  test.each([
    ["exact title", ngr("a", "Nationale Parken", []), "rvo/nationale-parken"],
    ["case and spacing", ngr("a", "nationale  parken", []), "rvo/nationale-parken"],
    ["INSPIRE marker is part of the title", ngr("a", "Nationale Parken (INSPIRE Geharmoniseerd)", []), "rvo/nationale-parken-geharmoniseerd"],
    ["another title", ngr("a", "Nationale Parken 2019", []), undefined],
    ["another publisher", ngr("a", "Nationale Parken", [], { organization: { name: "data-rotterdam" } }), undefined],
    ["organisation as object", ngr("a", "Nationale Parken", [], { organization: { name: "nationaalgeoregister-nl" } }), "rvo/nationale-parken"],
  ])("%s", (_why, d, want) => {
    expect(sameData(d, byTitle)?.pad).toBe(want);
  });
});
