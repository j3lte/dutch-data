/** rws_water_now (and the shared steps of the water tools): resolve names, POST, shape. */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { resolveLocation, type RwsLocation, type Wanted } from "./catalog.ts";
import { catalog, ddapiSpec } from "./ddapi.ts";
import { ddapiFailure, latestRows } from "./observations.ts";

type WaterError = ToolInputError | UpstreamError | SourceUnavailable;

export function aquo(w: Wanted): { Compartiment: { Code: string }; Grootheid: { Code: string } } {
  return { Compartiment: { Code: w.compartiment }, Grootheid: { Code: w.grootheid } };
}

export const resolveAll = Effect.fn("rws.resolveAll")(function* (names: readonly string[], want: Wanted): Effect.fn.Return<RwsLocation[], WaterError, Upstream | Memo> {
  const ix = yield* catalog();
  return yield* fromPure(() => names.map((n) => resolveLocation(ix, n, want)));
});

/** A DD-API answer with `Succesvol: false` is about the request (no data, unknown combination). */
export function checked(raw: unknown): unknown {
  const fail = ddapiFailure(raw);
  if (fail) throw inputError("the DD-API returned no observations", `${fail}. Check the location's grootheden with rws_locations, or another period.`);
  return raw;
}

export const waterNow = Effect.fn("rws.waterNow")(function* (i: { locaties: readonly string[]; grootheid: string; compartiment: string }): Effect.fn.Return<object, WaterError, Upstream | Memo> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const locs = yield* resolveAll(i.locaties, want);
  const body = { LocatieLijst: locs.map((l) => ({ Code: l.code })), AquoPlusWaarnemingMetadataLijst: [{ AquoMetadata: aquo(want) }] };
  const up = yield* Upstream;
  const raw = yield* up.json<unknown>({
    ...ddapiSpec("/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen", body),
    cache: { key: `latest:${JSON.stringify(body)}`, ttlSeconds: 300, staleSeconds: 3_600 },
  });
  const rows = latestRows(yield* fromPure(() => checked(raw)));
  return { bron: "Rijkswaterstaat WaterWebservices (DD-API)", waarnemingen: rows };
});
