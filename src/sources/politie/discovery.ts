/** Discovery: tables, table info, methodology text, region and category lookups, hierarchy, address → codes, raw OData. */
import { Clock, Effect } from "effect";
import { fromPure, inputError, ToolInputError } from "../../core/errors.ts";
import { CAP, HOST, portal, rows, type Params, type Pol, type PolFn, type RawRow } from "./client.ts";
import { dim, politieTable, politieTables, props, tableInfo, type DimItem, type Prop, type TableInfo, type TableRow } from "./meta.ts";
import { locate } from "./pdok.ts";
import { LOC } from "../shared/pdok.ts";
import { population } from "./population.ts";
import {
  DATASETS,
  hierarchy,
  isWijkBuurt,
  type GemeenteRegio,
  type Hierarchy,
  levelName,
  levelPrefix,
  membersOf,
  plainName,
  regioNames,
  resolveGeo,
  searchWijkBuurtTiered,
  type DatasetName,
  type Geo,
  type Level,
} from "./regions.ts";
import { resolveCategories } from "./selection.ts";
import { splitSections } from "./text.ts";
import { base, nameKey, norm } from "../../lib/text.ts";
import { replaceClosed } from "../../lib/xml.ts";

const NEXT_UPDATE = /Wanneer komen er nieuwe cijfers\?\s*\n([^\n]+)/;
const TAGS = /<[^>]+>/g;
const CR = /\r/g;
const SECTION_HEAD = /^\d\.\s+[A-Z][A-Z ]+$/;
const SOORT_CODE = /^\d+(\.\d+)*\s+/;
const ENTITY = /^[A-Za-z]\w*$/;

export function tables(): Pol<TableRow[]> {
  return politieTables();
}

interface DimInfo {
  key: string;
  titel: string;
  aantal: number | null;
  voorbeeld: string[];
}

/** Dimensions (with counts and examples), topics, latest period, next update. */
export const info = Effect.fn("politie.info")(function* (table: string): PolFn<Record<string, unknown>> {
  const t = yield* politieTable(table);
  const [ti, ps] = yield* Effect.all([tableInfo(t), props(t)], { concurrency: "unbounded" });
  const dimProps = ps.filter((p) => p.Type.includes("Dimension"));
  const dims = yield* Effect.forEach(
    dimProps,
    (p) => Effect.map(dim(t, p.Key), (d): DimInfo => ({ key: p.Key, titel: p.Title, aantal: d.length, voorbeeld: d.slice(0, 5).map((x) => `${x.Key}=${x.Title}`) })),
    { concurrency: 4 },
  );
  const periods = dims.some((d) => d.key === "Perioden") ? yield* dim(t, "Perioden") : [];
  return infoOf(t, ti, ps, dims, periods);
});

function infoOf(t: string, ti: TableInfo, ps: readonly Prop[], dims: readonly DimInfo[], periods: readonly DimItem[]): Record<string, unknown> {
  const geoDetail = ps
    .filter((p) => p.Type === "GeoDetail")
    .map((p) => ({ key: p.Key, titel: p.Title, aantal: null, voorbeeld: ["codes GM…/WK…/BU… (10 tekens); zoek met politie_find_region (level wijk|buurt)"] }));
  const desc = ti.Description.replace(CR, "");
  const next = desc.match(NEXT_UPDATE)?.[1]?.trim();
  let lastMonth = "";
  let lastAny = "";
  for (const x of periods) {
    if (x.Key > lastAny) lastAny = x.Key;
    if (x.Key.includes("MM") && x.Key > lastMonth) lastMonth = x.Key;
  }
  return {
    tabel: t,
    bron: portal(t),
    titel: ti.Title.trim(),
    gewijzigd: String(ti.Modified).slice(0, 10),
    frequentie: ti.Frequency ?? null,
    periode: ti.Period ?? null,
    laatstePeriode: lastMonth || lastAny || null,
    volgendeUpdate: next ?? null,
    dimensies: [...dims, ...geoDetail],
    onderwerpen: ps.filter((p) => p.Type === "Topic").map((p) => ({ key: p.Key, titel: p.Title, eenheid: p.Unit ?? null, type: p.Datatype ?? null })),
  };
}

/** Methodology text (TableInfos Description), optionally one numbered section (1 toelichting … 5 meer informatie). */
export const methodology = Effect.fn("politie.methodology")(function* (table: string, section?: number): PolFn<Record<string, unknown>> {
  const t = yield* politieTable(table);
  const d = replaceClosed((yield* tableInfo(t)).Description.replace(CR, ""), ">", TAGS, "");
  return yield* fromPure(() => methodologyOf(t, d, section));
});

function methodologyOf(t: string, text: string, section: number | undefined): Record<string, unknown> {
  let d = text;
  if (section !== undefined) {
    const parts = splitSections(d);
    const hit = parts.find((p) => p.trim().startsWith(`${section}.`) && SECTION_HEAD.test((p.trim().split("\n")[0] ?? "").trim()));
    if (!hit) throw inputError(`${t} has no section ${section}`, "Sections are numbered 1–5; leave section empty for the whole text.");
    d = hit;
  }
  return { tabel: t, bron: portal(t), ...(section !== undefined ? { sectie: section } : {}), tekst: d.replace(/\n{3,}/g, "\n\n").trim() };
}

/** Region codes by name: gemeenten, provincies, eenheden, landsdelen (47013), woonplaatsen (47015), wijken/buurten (47022). */
export const findRegion = Effect.fn("politie.findRegion")(function* (q: string, level: Level | undefined, gemeente: string | undefined, top: number): PolFn<unknown> {
  const want = levelPrefix(level);
  const wantWb = !want || isWijkBuurt(want);
  const wantRegio = !want || !isWijkBuurt(want);
  // resolved up front: an unknown gemeente is an input error, not an empty answer
  const gm = gemeente?.trim() ? (yield* resolveGeo(gemeente, "misdrijven", "GM")).code : undefined;
  const [wb, lists] = yield* Effect.all(
    [
      // no wijk/buurt match is an empty answer here, not an error; an outage stays one
      wantWb ? noMatchAsEmpty(searchWijkBuurtTiered(q, want, "misdrijven", gm).pipe(Effect.map((h) => h.all))) : Effect.succeed<Geo[]>([]),
      wantRegio ? Effect.all([dim("47013NED", "RegioS"), dim("47015NED", "Plaatsen")], { concurrency: "unbounded" }) : Effect.succeed<DimItem[][]>([]),
    ],
    { concurrency: "unbounded" },
  );
  return regionHits(wb, lists, { q, want, top });
});

function noMatchAsEmpty(search: Pol<Geo[]>): Pol<Geo[]> {
  return search.pipe(Effect.catchIf((e): e is ToolInputError => e instanceof ToolInputError, () => Effect.succeed<Geo[]>([])));
}

/** Order within one rank: gemeenten and larger regions, then woonplaatsen, wijken and buurten. */
const KIND_ORDER: Record<string, number> = { WP: 1, WK: 2, BU: 3 };

/** A later word of `name` starts with the query (Súdwest-Fryslân for "fryslan"). */
function startsAWord(name: string, nq: string): boolean {
  for (let i = name.indexOf(nq, 1); i > 0; i = name.indexOf(nq, i + 1)) if (!/[\p{L}\p{N}]/u.test(name[i - 1] as string)) return true;
  return false;
}

/** A name to find: normalised, as a whole name (`nameKey`), and its base form. */
interface Wanted {
  nq: string;
  key: string;
  bq: string;
}

/**
 * Order of the hits: the name with the suffix that was asked for, the exact name (or base name), names that start with
 * the query, a later word of it, fragments.
 */
function hitRank(g: Geo, { nq, key, bq }: Wanted): number {
  const name = plainName(g.naam);
  if (key.endsWith(")") && nameKey(name) === key) return 0;
  const n = norm(name);
  if (n === nq || base(name) === bq) return 1;
  if (n.startsWith(nq) || base(name).startsWith(bq)) return 2;
  return startsAWord(n, nq) ? 3 : 4;
}

/** The first `top` hits; when more match, how many, so the list is not taken for all of them. */
function regionHits(wb: readonly Geo[], lists: readonly (readonly DimItem[])[], o: { q: string; want: string | undefined; top: number }): unknown {
  const { want, top } = o;
  const nq = norm(o.q);
  // "Den Haag" and "s Hertogenbosch" are not substrings of "'s-Gravenhage (gemeente)": compare the base names too
  const bq = base(o.q);
  const res: Geo[] = [...wb];
  for (const list of lists)
    for (const x of list) {
      const kind = x.Key.slice(0, 2);
      if ((!want || kind === want) && (norm(x.Title).includes(nq) || base(x.Title) === bq)) res.push({ code: x.Key, naam: x.Title, kind });
    }
  const wanted = { nq, key: nameKey(o.q), bq };
  // stable: hits of one rank and kind keep their order
  const ranked = res.map((g) => ({ g, r: hitRank(g, wanted), k: KIND_ORDER[g.kind] ?? 0 })).sort((a, b) => a.r - b.r || a.k - b.k);
  const regios = ranked.slice(0, top).map(({ g }) => ({ code: g.code, naam: g.naam, kind: levelName(g.kind) }));
  if (res.length <= top) return regios;
  return { totaal: res.length, let: `${regios.length} of ${res.length} shown: raise top, or add level (gemeente narrows wijken/buurten only).`, regios };
}

/** Category codes of a dataset (crime types, overlast types), optionally filtered. */
export function crimeTypes(q: string | undefined, ds: DatasetName): Pol<{ tabel: string; bron: string; soorten: { code: string; titel: string }[] }> {
  const t = DATASETS[ds === "reactietijd" ? "misdrijven" : ds].regio;
  return Effect.map(resolveCategories(t, q?.trim() ? q : "alle"), (r) => ({
    tabel: t,
    bron: portal(t),
    soorten: (r ?? []).map((x) => ({ code: x.Key, titel: x.Title.replace(SOORT_CODE, "") })),
  }));
}

/** Hierarchy (provincie, eenheid, landsdeel, veiligheidsregio or member gemeenten) + inwoners of a region. */
export const area = Effect.fn("politie.area")(function* (input: string, level: Level | undefined): PolFn<Record<string, unknown>> {
  if (!input.trim()) return yield* inputError("region is empty", "Give a name or code, e.g. Utrecht, 'Amsterdam (RE)', PV26, WK0363AB.");
  const geo = yield* resolveGeo(input, "misdrijven", levelPrefix(level));
  const [names, h] = yield* Effect.all([regioNames(), hierarchy()], { concurrency: "unbounded" });
  const res: Record<string, unknown> = { code: geo.code, naam: geo.naam, kind: geo.kind };
  if (geo.kind === "GM") parentsOf(res, h.byGm.get(geo.code), names);
  else if (geo.kind === "PV" || geo.kind === "RE" || geo.kind === "LD") {
    const ms = yield* membersOf(geo.code);
    res.gemeenten = ms.map((m) => `${names.get(m) ?? h.byGm.get(m)?.naam ?? m} (${m})`);
  } else if (isWijkBuurt(geo.kind)) {
    const gm = `GM${geo.code.slice(2, 6)}`;
    res.gemeente = `${names.get(gm) ?? gm} (${gm})`;
  }
  if (geo.kind !== "WP") {
    const year = new Date(yield* Clock.currentTimeMillis).getFullYear();
    const pop = yield* population([geo.code], [year]);
    res.inwoners = pop.get(geo.code, year);
    res.bevolking = pop.bron;
  }
  return res;
});

/** A gemeente's provincie, eenheid, landsdeel and veiligheidsregio onto `res`. */
function parentsOf(res: Record<string, unknown>, g: GemeenteRegio | undefined, names: ReadonlyMap<string, string>): void {
  if (!g) return;
  res.provincie = `${g.provincie} (${g.pv})`;
  res.eenheid = `${names.get(g.re) ?? g.eenheid} (${g.re})`;
  res.landsdeel = `${names.get(g.ld) ?? g.landsdeel} (${g.ld})`;
  res.veiligheidsregio = `${g.veiligheidsregio} (${g.vr})`;
}

/** Address / postcode / plaats / code / lat,lon → coordinates, gemeente/wijk/buurt codes and the gemeente's regions. */
export const address = Effect.fn("politie.address")(function* (location: string): PolFn<Record<string, unknown>> {
  const loc = yield* locate(location);
  const out: Record<string, unknown> = { ...loc };
  if (loc.gemeente) {
    const [names, h] = yield* Effect.all([regioNames(), hierarchy()], { concurrency: "unbounded" });
    addressRegions(out, loc.gemeente, names, h);
  }
  out.bron = LOC;
  return out;
});

function addressRegions(out: Record<string, unknown>, gemeente: string, names: ReadonlyMap<string, string>, h: Hierarchy): void {
  out.gemeenteNaam = names.get(gemeente) ?? h.byGm.get(gemeente)?.naam ?? null;
  const g = h.byGm.get(gemeente);
  if (g) {
    out.provincie = `${g.provincie} (${g.pv})`;
    out.eenheid = `${names.get(g.re) ?? g.eenheid} (${g.re})`;
    out.veiligheidsregio = `${g.veiligheidsregio} (${g.vr})`;
  }
}

function parseParams(params: Readonly<Record<string, string | number>> | string | undefined): Params {
  const p: Params = {};
  if (!params) return p;
  if (typeof params === "string") {
    for (const part of params.replace(/^\?/, "").split("&")) {
      if (!part) continue;
      const i = part.indexOf("=");
      const k = decodeURIComponent(i < 0 ? part : part.slice(0, i));
      const v = i < 0 ? "" : decodeURIComponent(part.slice(i + 1).replace(/\+/g, " "));
      p[k] = v;
    }
  } else for (const k in params) p[k] = params[k];
  const out: Params = {};
  for (const k in p) {
    if (!k.startsWith("$")) throw inputError(`unknown query option ${k}`, "Only OData options: $filter, $select, $top, $skip (with feed); $orderby is ignored by the server.");
    if (k !== "$format") out[k] = p[k]; // always JSON
  }
  return out;
}

/** How long a raw GET stays stored: the source tools cache the same host, and a raw URL has no table stamp, so only briefly. */
const RAW_TTL_S = 3_600;

/** Raw OData GET on a Politie table (dataderden.cbs.nl only), rows trimmed and capped. */
export const raw = Effect.fn("politie.raw")(function* (table: string, entity: string, params: Readonly<Record<string, string | number>> | string | undefined, limit: number, feed: boolean): PolFn<Record<string, unknown>> {
  const t = yield* politieTable(table);
  const e = entity.trim() || "TypedDataSet";
  const p = yield* fromPure(() => rawParams(e, entity, params, { limit, feed }));
  // the key holds the final URL with every param, the feed flag and the row limit; only a success is stored
  const got = yield* rows<RawRow>(t, e, p, { feed, max: limit + 1, ttl: RAW_TTL_S });
  return rawResult({ t, e, feed, limit, skip: Number(p.$skip) || 0 }, got);
});

/** The OData options of a raw call, refused when the entity or an option is not allowed. */
function rawParams(e: string, entity: string, params: Readonly<Record<string, string | number>> | string | undefined, o: { limit: number; feed: boolean }): Params {
  if (!ENTITY.test(e)) throw inputError(`bad entity "${entity}"`, "Entities: TypedDataSet, UntypedDataSet, TableInfos, DataProperties, CategoryGroups, or a dimension (Perioden, RegioS, SoortMisdrijf, WijkenEnBuurten, …).");
  const p = parseParams(params);
  // one row beyond the limit tells whether the answer was cut off
  if (p.$top === undefined && !o.feed && /DataSet$/.test(e)) p.$top = Math.min(o.limit + 1, CAP);
  if (p.$skip !== undefined && !o.feed) throw inputError("$skip only works on the ODataFeed", "Set feed: true.");
  return p;
}

function rawResult(x: { t: string; e: string; feed: boolean; limit: number; skip: number }, got: readonly RawRow[]): Record<string, unknown> {
  const { t, e, feed, limit, skip } = x;
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < got.length && i < limit; i++) {
    const x = got[i] as RawRow;
    const r: Record<string, unknown> = {};
    for (const k in x) {
      if (k === "__metadata") continue;
      const v = x[k];
      r[k] = typeof v === "string" ? v.trim() : v;
    }
    out.push(r);
  }
  const res: Record<string, unknown> = { tabel: t, bron: portal(t), entiteit: e, api: `${HOST}/${feed ? "ODataFeed" : "ODataApi"}/OData/${t}/${e}`, aantal: out.length };
  if (got.length > limit) {
    res.afgekapt = true;
    // dataderden ignores $inlinecount, so there is never a total: say how to go on instead (only the feed takes $skip)
    res.let = `first ${limit} rows, the host gives no count: narrow with $filter/$select, or page with feed: true and $skip=${skip + limit}`;
  }
  res.rijen = out;
  return res;
}
