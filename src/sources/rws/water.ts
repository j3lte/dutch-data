/** rws_water_now and rws_water_series: resolve names, POST, shape. */
import { Clock, Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { resolveLocation, type RwsLocation, type Wanted } from "./catalog.ts";
import { catalog, ddapiSpec } from "./ddapi.ts";
import { ddapiFailure, latestRows, type RawWaarneming, waarde, waarnemingen } from "./observations.ts";
import { seriesPeriod, shapeSeries, type Soort } from "./series.ts";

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

function oneSeries(w: RawWaarneming): object {
  const punten = (w.MetingenLijst ?? []).flatMap((m) => {
    const ms = Date.parse(m.Tijdstip ?? "");
    return Number.isNaN(ms) ? [] : [{ tijd: amsterdamIso(ms), waarde: waarde(m) }];
  });
  return { procestype: w.AquoMetadata?.ProcesType ?? "", hoedanigheid: w.AquoMetadata?.Hoedanigheid?.Code ?? null, ...shapeSeries(punten) };
}

export const waterSeries = Effect.fn("rws.waterSeries")(function* (i: {
  locatie: string;
  grootheid: string;
  compartiment: string;
  soort: Soort;
  van?: string;
  tot?: string;
}): Effect.fn.Return<object, WaterError, Upstream | Memo> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const now = new Date(yield* Clock.currentTimeMillis);
  const period = yield* fromPure(() => seriesPeriod(i.soort, i.van, i.tot, now));
  const [loc] = yield* resolveAll([i.locatie], want);
  if (!loc) return yield* inputError(`no location '${i.locatie}'`, "Find the code with rws_locations.");
  const body = {
    Locatie: { Code: loc.code },
    AquoPlusWaarnemingMetadata: { AquoMetadata: { ...aquo(want), ProcesType: i.soort } },
    Periode: { Begindatumtijd: period.van, Einddatumtijd: period.tot },
  };
  const up = yield* Upstream;
  const raw = yield* up.json<unknown>({
    ...ddapiSpec("/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen", body, 60_000),
    cache: { key: `series:${JSON.stringify(body)}`, ttlSeconds: i.soort === "meting" ? 600 : 1_800 },
  });
  const list = waarnemingen(yield* fromPure(() => checked(raw)));
  const eenheid = list[0]?.AquoMetadata?.Eenheid?.Code ?? "";
  return { locatie: loc.code, naam: loc.naam, grootheid: i.grootheid, eenheid, van: period.van, tot: period.tot, series: list.map(oneSeries) };
});
