/**
 * rws_waterway_objects: bridges, locks, lock chambers and berths on the waterways (FIS), by name, fairway or place,
 * optionally with operating hours. FIS fairway names repeat ("Maas" is 7 fairways), so a name is a set of ids.
 */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { nearest } from "../../lib/geo.ts";
import { type Bediening, type FisObject, type FisType, fairwayNames, fisList, operatingTimes } from "../shared/fis.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { normalise } from "./catalog.ts";
import { coord } from "./roads.ts";

export const WATERWAY_SOORTEN = { brug: "bridge", sluis: "lock", kolk: "chamber", ligplaats: "berth" } as const satisfies Record<string, FisType>;
export type WaterwaySoort = keyof typeof WATERWAY_SOORTEN;

const FIS_CALLER = { source: "rws", breakerKey: "rws-fis" };
const PDOK = { source: "rws", breakerKey: "rws-pdok" };
const NEAR_KM = 25;
/** FIS is the dataservice of vaarweginformatie.nl, which states no dataset page (checked 2026-12-20). */
export const FIS_URL = "https://www.vaarweginformatie.nl";
const BRON = "FIS dataservice 1.4 (vaarweginformatie.nl)";

export interface WaterwayInput {
  soort: WaterwaySoort;
  naam?: string;
  vaarweg?: string;
  bij?: string;
  metBedieningstijden: boolean;
  limit: number;
}

export interface WaterwayObject {
  id: number;
  naam: string;
  vaarweg: string | null;
  plaats: string | null;
  lat: number | null;
  lon: number | null;
  kanOpenen: boolean | null;
  afstandBediend: boolean | null;
  telefoon: string | null;
  afstandKm?: number;
  bedieningstijden?: Bediening | null;
}

type Err = ToolInputError | UpstreamError | SourceUnavailable;
type Svc = Upstream | Cache | Memo;

function tokens(s: string): string[] {
  return normalise(s).split(" ").filter(Boolean);
}

/** Every query token is a prefix of a name token (names have a handful of tokens). */
function nameMatches(name: string, query: readonly string[]): boolean {
  const own = tokens(name);
  return query.every((q) => own.some((t) => t.startsWith(q)));
}

/** Fairway ids for a name: the exact name (all fairways that carry it), else the one name the words point to. */
function fairwayIds(names: Map<number, string>, query: string): Set<number> {
  const q = normalise(query);
  const exact = [...names].filter(([, n]) => normalise(n) === q);
  if (exact.length) return new Set(exact.map(([id]) => id));
  const words = tokens(query);
  const hits = [...names].filter(([, n]) => nameMatches(n, words));
  const distinct = [...new Set(hits.map(([, n]) => n))].sort();
  if (distinct.length === 1) return new Set(hits.map(([id]) => id));
  if (distinct.length === 0) throw inputError(`No fairway called '${query}' in FIS.`, "Use the fairway's name as on vaarweginformatie.nl, e.g. 'Maas', 'Amsterdam-Rijnkanaal', or search by naam or bij.");
  throw inputError(`'${query}' matches several fairways: ${distinct.slice(0, 8).join(", ")}${distinct.length > 8 ? ", …" : ""}.`, "Pass one of these names as vaarweg.");
}

function toRow(o: FisObject, names: Map<number, string>): WaterwayObject {
  const vaarweg = o.vaarwegId === null ? null : (names.get(o.vaarwegId) ?? null);
  return { id: o.id, naam: o.naam, vaarweg, plaats: o.plaats, lat: coord(o.lat), lon: coord(o.lon), kanOpenen: o.kanOpenen, afstandBediend: o.afstandBediend, telefoon: o.telefoon };
}

const nearby = Effect.fn("rws.waterwayNear")(function* (rows: WaterwayObject[], bij: string) {
  const p = yield* locate(PDOK, bij);
  // This source tested the 0.1 km rounded distance against the radius; `nearest` tests the 2-decimal one, so the radius
  // gets the 0.04 km the rounding used to give (a 25.04 km object stays in, as before).
  return { rows: nearest(rows, p, NEAR_KM + 0.04, (r) => r, (r, afstandKm): WaterwayObject => ({ ...r, afstandKm })), bij: placeUsed(p) };
});

/** Operating-times id per object: its own, or for a chamber its lock's (chambers have none). */
const hoursIds = Effect.fn("rws.waterwayHoursIds")(function* (objects: FisObject[], soort: FisType) {
  if (soort !== "chamber") return new Map(objects.map((o) => [o.id, o.bedieningstijdenId]));
  const locks = new Map((yield* fisList(FIS_CALLER, "lock")).map((l) => [l.id, l.bedieningstijdenId]));
  return new Map(objects.map((o) => [o.id, o.parentId === null ? null : (locks.get(o.parentId) ?? null)]));
});

const withHours = Effect.fn("rws.waterwayHours")(function* (rows: WaterwayObject[], objects: FisObject[], soort: FisType) {
  const shown = new Set(rows.map((r) => r.id));
  const ids = yield* hoursIds(objects.filter((o) => shown.has(o.id)), soort);
  const hours = yield* operatingTimes(FIS_CALLER, [...ids.values()].filter((v) => v !== null));
  return rows.map((r) => {
    const id = ids.get(r.id);
    return { ...r, bedieningstijden: id == null ? null : (hours.get(id) ?? null) };
  });
});

const filtered = Effect.fn("rws.waterwayFilter")(function* (i: WaterwayInput, objects: FisObject[], names: Map<number, string>) {
  let list = objects;
  if (i.vaarweg !== undefined) {
    const vaarweg = i.vaarweg;
    const ids = yield* fromPure(() => fairwayIds(names, vaarweg));
    list = list.filter((o) => o.vaarwegId !== null && ids.has(o.vaarwegId));
  }
  if (i.naam !== undefined) {
    const words = tokens(i.naam);
    list = list.filter((o) => nameMatches(o.naam, words));
  }
  const rows = list.map((o) => toRow(o, names));
  if (i.bij !== undefined) return yield* nearby(rows, i.bij);
  return { rows: rows.sort((a, b) => a.naam.localeCompare(b.naam, "nl")) };
});

export const findWaterwayObjects = Effect.fn("rws.findWaterwayObjects")(function* (i: WaterwayInput): Effect.fn.Return<
  { soort: WaterwaySoort; bij?: ReturnType<typeof placeUsed>; aantal: number; objecten: WaterwayObject[]; bron: string; url: string },
  Err,
  Svc
> {
  if (i.naam === undefined && i.vaarweg === undefined && i.bij === undefined) {
    return yield* inputError("Give naam, vaarweg or bij.", "e.g. naam 'Erasmusbrug', vaarweg 'Maas' or bij 'Zwolle'.");
  }
  const type = WATERWAY_SOORTEN[i.soort];
  const [objects, names] = yield* Effect.all([fisList(FIS_CALLER, type), fairwayNames(FIS_CALLER)], { concurrency: 2 });
  const { rows, ...near } = yield* filtered(i, objects, names);
  const page = rows.slice(0, i.limit);
  const objecten = i.metBedieningstijden ? yield* withHours(page, objects, type) : page;
  return { soort: i.soort, ...near, aantal: rows.length, objecten, bron: BRON, url: FIS_URL };
});
