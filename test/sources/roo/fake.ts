/** Offline routes for the roo tool tests, and a clock fixed on the day the fixtures were cut. */
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import seedJson from "../../../src/sources/roo/changes-seed.json" with { type: "json" };
import { codeOf, uriOf } from "../../../src/sources/roo/model.ts";
import type { Seed } from "../../../src/sources/roo/seed-format.ts";
import { fakeCbs } from "../../fixtures/cbs/fake.ts";
import { ALL_TABLES } from "../../fixtures/cbs/tables.ts";
import * as R from "../../fixtures/roo/register.ts";
import { json, type Route } from "../../support/effect.ts";

export const SEED = seedJson as unknown as Seed;
export const NOW = Date.parse("2026-12-22T12:00:00Z");

const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";
const cbs = fakeCbs(ALL_TABLES);

/** Events registered after the seed: a new body. */
export const NEW_EVENT = {
  uri: `${ID}so/wzg_99000001`,
  type: `${DEF}Oprichting`,
  tijdstipWijziging: "2026-12-01T00:00:00+01:00",
  generated: [`${ID}so/so9999`],
};

/** An event of the seed as the API would answer it. */
export function rawEvent(id: string): Record<string, unknown> | undefined {
  const e = SEED.events.find((x) => x.id === id);
  if (e === undefined) return undefined;
  const uris = (codes: string[]) => codes.map(uriOf);
  return {
    uri: ID + id,
    type: DEF + e.soort,
    ...(e.datum === "" ? {} : { tijdstipWijziging: `${e.datum}T00:00:00+01:00` }),
    generated: uris(e.nieuw),
    invalidated: [...uris(e.opgeheven), ...(e.versie === undefined ? [] : [`${ID}${id.split("/")[0]}/${e.versie}`])],
    used: uris(e.blijft),
    ...(e.grondslag === undefined ? {} : { heeftJuridischeGrondslag: e.grondslag }),
  };
}

export const EVENT_LIST = [...SEED.events.map((e) => ({ uri: ID + e.id, type: "" })), { uri: NEW_EVENT.uri, type: NEW_EVENT.type }];

const notFound = () => json({ message: "Niet gevonden" }, 404);

function detail(code: string): Response {
  const entry = R.LIST.find((o) => codeOf(o.uri) === code);
  return entry === undefined ? notFound() : json({ ...entry, organisatiecode: code, ...R.DETAILS[code] });
}

const PARTS: Record<string, unknown> = {
  contact: R.CONTACT,
  adressen: R.ADRESSEN,
  beschrijving: R.BESCHRIJVING,
  identificatie: R.IDENTIFICATIE,
  woo: R.WOO,
  "gemeenschappelijke-regelingen": R.REGELINGEN,
  classificaties: R.CLASSIFICATIES,
  domeinen: R.DOMEINEN,
  domeinnaamregistraties: R.REGISTRATIES,
};

/** Only gm0153 has sub-resources; any other body answers 404, as a body without Woo information does. */
function part(code: string, name: string): Response {
  return code === "gm0153" && name in PARTS ? json(PARTS[name]) : notFound();
}

function identify(url: URL): Response {
  const [[key, value] = ["", ""]] = [...url.searchParams];
  return (R.IDENTIFICATIE as Record<string, unknown>)[key] === value ? json(R.IDENTIFICATIE) : notFound();
}

const DOMAINS: Record<string, unknown[]> = {
  "enschede.nl": [R.byDomain("Gemeente Enschede", "gemeente/gm0153", "www.enschede.nl")],
  "rivm.nl": [R.byDomain("RIVM", "oorg/oorg10123", "www.lci.rivm.nl"), R.byDomain("RIVM", "oorg/oorg10123", "mcra.rivm.nl")],
  "overheid.nl": [R.byDomain("BZK", "ministerie/mnre1034", "a.overheid.nl"), R.byDomain("Enschede", "gemeente/gm0153", "b.overheid.nl")],
};

const LISTS: Record<string, () => Response> = {
  "/v1/overheidsorganisaties": () => json(R.LIST),
  "/v1/overheidsorganisaties/classificaties": () => json(R.ACTIVE),
  "/v1/wijzigingsgebeurtenissen": () => json(EVENT_LIST),
  "/v1/overheidsorganisaties/domein": () => json([]),
};

function event(uri: string): Response {
  const raw = uri === NEW_EVENT.uri ? NEW_EVENT : rawEvent(uri.slice(ID.length));
  return raw === undefined ? notFound() : json(raw);
}

function register(url: URL): Response {
  const path = url.pathname;
  if (path === "/v1/overheidsorganisaties/identificatie") return identify(url);
  if (path === "/v1/overheidsorganisaties/domein") return json(DOMAINS[url.searchParams.get("domein") ?? ""] ?? []);
  const list = LISTS[path];
  if (list !== undefined) return list();
  const [, , kind, uri = "", sub] = path.split("/");
  if (kind === "wijzigingsgebeurtenissen") return event(decodeURIComponent(uri));
  const code = codeOf(decodeURIComponent(uri));
  return sub === undefined ? detail(code) : part(code, sub);
}

export const route: Route = (url) => (url.hostname === "api-organisaties.overheid.nl" ? register(url) : cbs(url));

/** Run on a TestClock that starts at NOW, moved on until the effect is done (throttle waits, backoff). */
export function onDay<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    if ((yield* Clock.currentTimeMillis) < NOW) yield* TestClock.setTime(NOW);
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 5_000; i++) {
      yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0)));
      if (fiber.pollUnsafe()) break;
      yield* TestClock.adjust(100);
    }
    return yield* Fiber.join(fiber);
  });
}
