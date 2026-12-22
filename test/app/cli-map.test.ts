import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { today } from "../../src/lib/dates.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { CliError, cliMain, helpText, runMapCli, type CliIO } from "../../src/app/cli.ts";
import { expandYears } from "../../src/app/map/index-csv.ts";
import { RECORDED } from "../../src/app/map/recorded-index.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { UpstreamSettings } from "../../src/core/http/settings.ts";
import { runDriven, runDrivenExit, text, world, type Route } from "../support/effect.ts";

const U = "https://cartomap.github.io/nl";
const BODY = new Uint8Array(Array.from({ length: 3000 }, (_, i) => i % 251));

function liveCsv(): string {
  const rows = Object.entries(RECORDED).flatMap(([regio, r]) => expandYears(r.jaren).map((y) => `${regio},${y},${U}/wgs84/${regio}_${y}.geojson,${U}/rd/${regio}_${y}.geojson`));
  return ["region,year,wgs84,rd", ...rows].join("\n");
}

/** The offline site: the index, HEADs with a size, and the bytes of every .geojson/.topojson GET. */
const site: Route = (u, c) => {
  if (u.hostname !== "cartomap.github.io") return undefined;
  if (u.pathname === "/nl/index.csv") return text(liveCsv(), 200, "text/csv");
  if (c.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(BODY.length) } });
  return new Response(BODY, { status: 200, headers: { "content-type": "application/json" } });
};

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dutch-data-map-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (argv: string[]) => runDriven(runMapCli(argv).pipe(Effect.map((r) => r.text)), { route: site });

async function fails(argv: string[], capBytes?: number): Promise<CliError> {
  const effect = capBytes === undefined ? runMapCli(argv) : Effect.gen(function* () {
    const settings = yield* UpstreamSettings;
    return yield* runMapCli(argv).pipe(Effect.provideService(UpstreamSettings, { ...settings, maxBytes: capBytes }));
  });
  const exit = await runDrivenExit(effect, { route: site });
  if (!Exit.isFailure(exit)) throw new Error("expected a CliError");
  return Cause.squash(exit.cause) as CliError;
}

describe("dutch-data map: list", () => {
  test("`map` alone and `map list` list every type", async () => {
    const a = JSON.parse(await run(["--json"]));
    const b = JSON.parse(await run(["list", "--json"]));
    expect(a.typen.length).toBe(36);
    expect(b).toEqual(a);
  });

  test("`map list <word>` filters on the word", async () => {
    const r = JSON.parse(await run(["list", "politie", "--json"]));
    const regios = r.typen.map((t: { regio: string }) => t.regio);
    expect(regios).toContain("politieregio");
    expect(regios).not.toContain("gemeente");
  });
});

describe("dutch-data map: get", () => {
  test("`map <type>` is get", async () => {
    const r = JSON.parse(await run(["gemeente", "--json"]));
    expect(r).toMatchObject({ regio: "gemeente", jaar: Math.min(2027, Number(today().slice(0, 4))), projectie: "wgs84", formaat: "geojson" });
  });

  test("English flag names", async () => {
    const r = JSON.parse(await run(["get", "gemeente", "--year", "2025", "--projection", "rd", "--format", "topojson", "--json"]));
    expect(r).toMatchObject({ url: `${U}/rd/gemeente_2025.topojson`, jaar: 2025, projectie: "rd", formaat: "topojson" });
  });

  test("Dutch flag names, output flag anywhere", async () => {
    const r = JSON.parse(await run(["--json", "get", "provincie", "--jaar", "2024", "--projectie", "rd", "--formaat", "geojson"]));
    expect(r).toMatchObject({ url: `${U}/rd/provincie_2024.geojson`, regio: "provincie" });
  });

  test("--toon and the default pretty JSON", async () => {
    expect(await run(["gemeente", "--toon"])).toContain("regio: gemeente");
    expect(await run(["gemeente"])).toContain('"regio": "gemeente"');
  });

  test("an unknown type fails with the tool's message", async () => {
    const e = await fails(["get", "gemeenet"]);
    expect(e).toBeInstanceOf(CliError);
    expect(e.message).toContain("No region type matches");
    expect(e.message).toContain("gemeente");
  });

  test("a bad flag value fails naming the flag", async () => {
    expect((await fails(["gemeente", "--projectie", "utm"])).message).toContain("--projectie");
  });
});

describe("dutch-data map --download", () => {
  test("streams the returned URL into the file and says so; only that URL is fetched", async () => {
    const file = join(dir, "gemeente.geojson");
    const r = JSON.parse(await run(["get", "gemeente", "--year", "2025", "--download", file, "--json"]));
    expect(r.opgeslagen).toBe(`${file} (${BODY.length} bytes)`);
    expect(r.url).toBe(`${U}/wgs84/gemeente_2025.geojson`);
    expect(new Uint8Array(readFileSync(file))).toEqual(BODY);
    const gets = world().calls.filter((c) => c.method === "GET" && !c.url.endsWith("index.csv"));
    expect(gets.map((c) => c.url)).toEqual([`${U}/wgs84/gemeente_2025.geojson`]);
  });

  test("--download=<file> works too", async () => {
    const file = join(dir, "x.geojson");
    await run(["gemeente", `--download=${file}`]);
    expect(readFileSync(file).length).toBe(BODY.length);
  });

  test("a file over the size cap fails and leaves no file", async () => {
    const file = join(dir, "big.geojson");
    const e = await fails(["get", "gemeente", "--download", file], 1000);
    expect(e).toBeInstanceOf(CliError);
    expect(e.message).toMatch(/1000|size|groot|larger|exceed/i);
    expect(existsSync(file)).toBe(false);
  });

  test("a file that cannot be written fails with a message, not a defect", async () => {
    const e = await fails(["get", "gemeente", "--download", join(dir, "no", "such", "dir", "f.geojson")]);
    expect(e.message).toContain("cannot write");
  });

  test("--download= with an empty value", async () => {
    expect((await fails(["gemeente", "--download="])).message).toBe("--download needs a file name");
  });

  test("--download without a value", async () => {
    expect((await fails(["gemeente", "--download"])).message).toContain("--download needs a file");
  });
});

describe("dutch-data map: help and routing", () => {
  const main = async (argv: string[]) => {
    let out = "";
    let err = "";
    const io: CliIO = { out: (s) => void (out += s), err: (s) => void (err += s) };
    const exit = await Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir }, io));
    return { ok: Exit.isSuccess(exit), out, err };
  };

  test("`map --help` and `map list --help` print the usage, offline", async () => {
    const r = await main(["map", "--help"]);
    expect(r.ok).toBe(true);
    expect(r.out).toContain("dutch-data map list [word]");
    expect(r.out).toContain("--download <file>");
    expect(r.out).toContain("--projection");
    expect((await main(["map", "get", "--help"])).out).toBe(r.out);
  });

  test("the main help names map", () => {
    expect(helpText()).toContain("dutch-data map");
  });
});
