/**
 * Child process of the "two processes at once" index test: waits for the go file, opens the wetten index of CACHE_DIR,
 * stores one law and prints what it sees.
 */
import { existsSync } from "node:fs";
import { Effect, Layer } from "effect";
import { configFromEnv } from "../../src/core/config.ts";
import { sqliteFilesLayer } from "../../src/core/db.ts";
import { openIndexDb } from "../../src/sources/wetten/index-db.ts";

const [cacheDir = "", go = "", id = ""] = process.argv.slice(2);
const layer = Layer.mergeAll(Layer.orDie(configFromEnv({ CACHE_DIR: cacheDir }, {})), sqliteFilesLayer);
const version = { bwbId: id, titel: "Wet", type: "wet", rechtsgebied: [], overheidsdomein: [], geldigVanaf: "2020-01-01", geldigTot: null, zichtVanaf: "", toestandUri: "", xmlUrl: id, modified: "" };
const artikel = { nr: "1", label: "Artikel 1", pad: "", inBijlage: false, status: "geldend" as const, leden: [], tekst: "besluit" };

process.stdout.write("ready\n");
while (!existsSync(go)) await Bun.sleep(5);

const seen = await Effect.runPromise(
  Effect.gen(function* () {
    const db = yield* openIndexDb();
    const state = yield* db.state();
    yield* db.putLaw(version, { artikelen: [artikel] });
    const stored = yield* db.searchArtikelen(id, id, "besluit");
    yield* db.close();
    return { available: state.available, generation: state.generation, stored: stored.length };
  }).pipe(Effect.provide(layer)),
);
process.stdout.write(`${JSON.stringify(seen)}\n`);
