import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { loggerLayer } from "../../../src/core/log.ts";
import { commands } from "../../../src/sources/wetten/commands.ts";
import { indexDb } from "../../../src/sources/wetten/index-db.ts";
import { buildIndex, catchUp, ensureIndex } from "../../../src/sources/wetten/indexer.ts";
import { SpawnChild } from "../../../src/sources/wetten/spawn.ts";
import { type Route, runDriven, runDrivenExit, text, world } from "../../support/effect.ts";

function record(id: string): string {
  return `<record><recordData><gzd><originalData><overheidbwb:meta>
    <dcterms:identifier>${id}</dcterms:identifier><dcterms:title>Regeling ${id}</dcterms:title><dcterms:type>wet</dcterms:type>
    <dcterms:modified>2026-12-17</dcterms:modified>
    <overheidbwb:geldigheidsperiode_startdatum>2020-01-01</overheidbwb:geldigheidsperiode_startdatum>
    <overheidbwb:geldigheidsperiode_einddatum>9999-12-31</overheidbwb:geldigheidsperiode_einddatum>
    <overheidbwb:zichtperiode_startdatum>2020-01-01</overheidbwb:zichtperiode_startdatum>
    <overheidbwb:locatie_toestand>https://repository.test/bwb/${id}/xml/${id}.xml</overheidbwb:locatie_toestand>
  </overheidbwb:meta></originalData></gzd></recordData></record>`;
}

function page(ids: readonly string[], total: number, next?: number): string {
  const nextTag = next === undefined ? "" : `<nextRecordPosition>${next}</nextRecordPosition>`;
  return `<?xml version="1.0"?><searchRetrieveResponse><numberOfRecords>${total}</numberOfRecords><records>${ids.map(record).join("")}</records>${nextTag}</searchRetrieveResponse>`;
}

/** Two build pages (3 regelingen); catch-up queries answer one changed record; `fail` answers HTML. */
function sru(o: { fail?: boolean } = {}): Route {
  return (u) => {
    if (u.hostname !== "zoekservice.overheid.nl") return undefined;
    if (o.fail) return text("<html><body>Onderhoud</body></html>", 200, "text/html");
    if ((u.searchParams.get("query") ?? "").startsWith("dcterms.modified")) return text(page(["BWBR0000009"], 1));
    return text(u.searchParams.get("startRecord") === "3" ? page(["BWBR0000003"], 3) : page(["BWBR0000001", "BWBR0000002"], 3, 3));
  };
}

const index = commands.get("index")?.run as (args: readonly string[]) => Effect.Effect<string, unknown, never>;

/** Runs `wetten index <args>` at the CLI's default log level (warn), capturing the log lines. */
function runIndex(args: readonly string[], lines: string[]) {
  return index(args).pipe(Effect.provide(loggerLayer("warn", (l) => void lines.push(l))));
}

describe("wetten index", () => {
  test("builds in the foreground: progress per page in the log, the summary as the result", async () => {
    const lines: string[] = [];
    const out = await runDriven(runIndex([], lines), { route: sru(), env: { WETTEN_INDEX: "off" } });
    expect(out).toMatch(/^index: 3 regelingen, generatie 1, \d+ s$/);
    expect(lines.filter((l) => l.includes("INFO wetten index page"))).toHaveLength(2);
  });

  test("--quiet: no progress, no result text", async () => {
    const lines: string[] = [];
    const out = await runDriven(runIndex(["--quiet"], lines), { route: sru() });
    expect(out).toBe("");
    expect(lines).toEqual([]);
  });

  test("busy: another owner holds the lease, one warning line, empty result, no SRU call", async () => {
    const lines: string[] = [];
    const out = await runDriven(
      Effect.gen(function* () {
        yield* (yield* indexDb()).takeLease("other", 60_000);
        return yield* runIndex(["--quiet"], lines);
      }),
      { route: sru() },
    );
    expect(out).toBe("");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("WARN wetten index: another process is building the index");
  });

  test("failed: a ToolInputError (exit 1 on the CLI)", async () => {
    const exit = await runDrivenExit(runIndex(["--quiet"], []), { route: sru({ fail: true }) });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(String((Cause.squash(exit.cause) as { message: string }).message)).toContain("wetten index failed");
  });

  test("--catch-up builds when there is no index, then catches up the existing one", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const first = yield* runIndex(["--catch-up"], []);
        // the next day: a catch-up is due, no rebuild
        const second = yield* runIndex(["--catch-up"], []);
        return { first, second };
      }),
      { route: sru() },
    );
    expect(out.first).toMatch(/^index: 3 regelingen, generatie 1, /);
    expect(out.second).toMatch(/^index: 4 regelingen, generatie 1, /);
  });

  test("CACHE_DISABLED: refused with the reason", async () => {
    const exit = await runDrivenExit(runIndex([], []), { route: sru(), env: { CACHE_DISABLED: "true" } });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as { message: string }).message).toContain("CACHE_DISABLED");
  });

  test("unknown flag: input error with the usage", async () => {
    const exit = await runDrivenExit(runIndex(["--fast"], []), { route: sru() });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as { message: string }).message).toStartWith("unknown flag --fast\n\ndutch-data wetten index");
  });

  test("an unusable index file (a directory at its path): unavailable, exit 1 naming the file, never busy", async () => {
    const lines: string[] = [];
    const out = await runDrivenExit(
      Effect.gen(function* () {
        mkdirSync(join(world().cacheDir, "wetten-index.db"));
        const results = { build: yield* buildIndex("me"), catchUp: yield* catchUp("me") };
        const cmd = yield* Effect.exit(runIndex([], lines));
        return { results, cmd };
      }),
      { route: sru() },
    );
    if (!Exit.isSuccess(out)) throw new Error("the effect itself must not fail");
    expect(out.value.results).toEqual({ build: "unavailable", catchUp: "unavailable" });
    const cmd = out.value.cmd;
    expect(Exit.isFailure(cmd)).toBe(true);
    if (Exit.isFailure(cmd)) {
      const message = (Cause.squash(cmd.cause) as { message: string }).message;
      expect(message).toStartWith("wetten index unavailable: cannot use ");
      expect(message).toContain("wetten-index.db");
      expect(message).toContain("is not a dutch-data wetten index");
    }
    expect(lines.join("\n")).not.toContain("another process is building");
    expect(world().calls).toEqual([]);
  });

  test("the tool path with an unusable index file still answers (unavailable), no child started", async () => {
    let spawned = 0;
    const note = await runDriven(
      Effect.gen(function* () {
        mkdirSync(join(world().cacheDir, "wetten-index.db"));
        return yield* ensureIndex();
      }).pipe(Effect.provideService(SpawnChild, () => Effect.sync(() => (spawned++, true)))),
      { route: sru() },
    );
    expect(note).toBe("unavailable");
    expect(spawned).toBe(0);
  });
});
