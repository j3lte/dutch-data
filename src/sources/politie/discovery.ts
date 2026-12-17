/** Discovery: tables, table info, methodology text, region and category lookups, hierarchy, address → codes, raw OData. */
import { ToolInputError } from "../../errors.ts";
import { CAP, DATA_TTL, HOST, portal, rows, type Params, type RawRow } from "./client.ts";
import { dim, politieTable, politieTables, props, tableInfo } from "./meta.ts";
import { LOC, locate } from "./pdok.ts";
import { population } from "./population.ts";
import {
  DATASETS,
  hierarchy,
  isWijkBuurt,
  levelName,
  levelPrefix,
  membersOf,
  regioNames,
  resolveGeo,
  searchWijkBuurt,
  type DatasetName,
  type Geo,
  type Level,
} from "./regions.ts";
import { resolveCategories } from "./selection.ts";
import { norm } from "../../lib/text.ts";

const NEXT_UPDATE = /Wanneer komen er nieuwe cijfers\?\s*\n([^\n]+)/;
const TAGS = /<[^>]+>/g;
const CR = /\r/g;
const SECTION_HEAD = /^\d\.\s+[A-Z][A-Z ]+$/;
const SECTION_SPLIT = /\n\s*(?=\d\.\s+[A-Z][A-Z ]+\n)/;
const SOORT_CODE = /^\d+(\.\d+)*\s+/;
const ENTITY = /^[A-Za-z]\w*$/;

export async function tables(): Promise<unknown> {
  return politieTables();
}

/** Dimensions (with counts and examples), topics, latest period, next update. */
export async function info(table: string): Promise<Record<string, unknown>> {
  const t = await politieTable(table);
  const [ti, ps] = await Promise.all([tableInfo(t), props(t)]);
  const dimProps = ps.filter((p) => p.Type.includes("Dimension"));
  const dims = await Promise.all(
    dimProps.map(async (p) => {
      const d = await dim(t, p.Key);
      return { key: p.Key, titel: p.Title, aantal: d.length, voorbeeld: d.slice(0, 5).map((x) => `${x.Key}=${x.Title}`) };
    }),
  );
  const geoDetail = ps
    .filter((p) => p.Type === "GeoDetail")
    .map((p) => ({ key: p.Key, titel: p.Title, aantal: null, voorbeeld: ["codes GM…/WK…/BU… (10 tekens); zoek met politie_find_region (level wijk|buurt)"] }));
  const desc = ti.Description.replace(CR, "");
  const next = desc.match(NEXT_UPDATE)?.[1]?.trim();
  let lastMonth = "";
  let lastAny = "";
  const perDim = dims.find((d) => d.key === "Perioden");
  if (perDim) {
    for (const x of await dim(t, "Perioden")) {
      if (x.Key > lastAny) lastAny = x.Key;
      if (x.Key.includes("MM") && x.Key > lastMonth) lastMonth = x.Key;
    }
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
export async function methodology(table: string, section?: number): Promise<Record<string, unknown>> {
  const t = await politieTable(table);
  let d = (await tableInfo(t)).Description.replace(CR, "").replace(TAGS, "");
  if (section !== undefined) {
    const parts = d.split(SECTION_SPLIT);
    const hit = parts.find((p) => p.trim().startsWith(`${section}.`) && SECTION_HEAD.test((p.trim().split("\n")[0] ?? "").trim()));
    if (!hit) throw new ToolInputError(`${t} has no section ${section}`, "Sections are numbered 1–5; leave section empty for the whole text.");
    d = hit;
  }
  return { tabel: t, bron: portal(t), ...(section !== undefined ? { sectie: section } : {}), tekst: d.replace(/\n{3,}/g, "\n\n").trim() };
}

/** Region codes by name: gemeenten, provincies, eenheden, landsdelen (47013), woonplaatsen (47015), wijken/buurten (47022). */
export async function findRegion(q: string, level: Level | undefined, gemeente: string | undefined, top: number): Promise<unknown[]> {
  const want = levelPrefix(level);
  const res: Geo[] = [];
  const wantWb = !want || isWijkBuurt(want);
  const wantRegio = !want || !isWijkBuurt(want);
  const nq = norm(q);
  // resolved up front: an unknown gemeente is an input error, not an empty answer
  const gm = gemeente?.trim() ? (await resolveGeo(gemeente, "misdrijven", "GM")).code : undefined;
  const [wb, ...lists] = await Promise.all([
    // no wijk/buurt match is an empty answer here, not an error
    wantWb ? searchWijkBuurt(q, want, "misdrijven", gm).catch(() => [] as Geo[]) : Promise.resolve([] as Geo[]),
    ...(wantRegio ? [dim("47013NED", "RegioS"), dim("47015NED", "Plaatsen")] : []),
  ]);
  for (const g of wb) res.push(g);
  for (const list of lists)
    for (const x of list) {
      const kind = x.Key.slice(0, 2);
      if ((!want || kind === want) && norm(x.Title).includes(nq)) res.push({ code: x.Key, naam: x.Title, kind });
    }
  return res.slice(0, top).map((g) => ({ code: g.code, naam: g.naam, kind: levelName(g.kind) }));
}

/** Category codes of a dataset (crime types, overlast types), optionally filtered. */
export async function crimeTypes(q: string | undefined, ds: DatasetName): Promise<{ tabel: string; bron: string; soorten: { code: string; titel: string }[] }> {
  const t = DATASETS[ds === "reactietijd" ? "misdrijven" : ds].regio;
  const r = await resolveCategories(t, q?.trim() ? q : "alle");
  return { tabel: t, bron: portal(t), soorten: (r ?? []).map((x) => ({ code: x.Key, titel: x.Title.replace(SOORT_CODE, "") })) };
}

/** Hierarchy (provincie, eenheid, landsdeel, veiligheidsregio or member gemeenten) + inwoners of a region. */
export async function area(input: string, level: Level | undefined): Promise<Record<string, unknown>> {
  if (!input.trim()) throw new ToolInputError("region is empty", "Give a name or code, e.g. Utrecht, 'Amsterdam (RE)', PV26, WK0363AB.");
  const geo = await resolveGeo(input, "misdrijven", levelPrefix(level));
  const [names, h] = await Promise.all([regioNames(), hierarchy()]);
  const res: Record<string, unknown> = { code: geo.code, naam: geo.naam, kind: geo.kind };
  if (geo.kind === "GM") {
    const g = h.byGm.get(geo.code);
    if (g) {
      res.provincie = `${g.provincie} (${g.pv})`;
      res.eenheid = `${names.get(g.re) ?? g.eenheid} (${g.re})`;
      res.landsdeel = `${names.get(g.ld) ?? g.landsdeel} (${g.ld})`;
      res.veiligheidsregio = `${g.veiligheidsregio} (${g.vr})`;
    }
  } else if (geo.kind === "PV" || geo.kind === "RE" || geo.kind === "LD") {
    const ms = await membersOf(geo.code);
    res.gemeenten = ms.map((m) => `${names.get(m) ?? h.byGm.get(m)?.naam ?? m} (${m})`);
  } else if (isWijkBuurt(geo.kind)) {
    const gm = `GM${geo.code.slice(2, 6)}`;
    res.gemeente = `${names.get(gm) ?? gm} (${gm})`;
  }
  if (geo.kind !== "WP") {
    const year = new Date().getFullYear();
    const pop = await population([geo.code], [year]);
    res.inwoners = pop.get(geo.code, year);
    res.bevolking = pop.bron;
  }
  return res;
}

/** Address / postcode / plaats / code / lat,lon → coordinates, gemeente/wijk/buurt codes and the gemeente's regions. */
export async function address(location: string): Promise<Record<string, unknown>> {
  const loc = await locate(location);
  const out: Record<string, unknown> = { ...loc };
  if (loc.gemeente) {
    const [names, h] = await Promise.all([regioNames(), hierarchy()]);
    out.gemeenteNaam = names.get(loc.gemeente) ?? h.byGm.get(loc.gemeente)?.naam ?? null;
    const g = h.byGm.get(loc.gemeente);
    if (g) {
      out.provincie = `${g.provincie} (${g.pv})`;
      out.eenheid = `${names.get(g.re) ?? g.eenheid} (${g.re})`;
      out.veiligheidsregio = `${g.veiligheidsregio} (${g.vr})`;
    }
  }
  out.bron = LOC;
  return out;
}

function parseParams(params: Record<string, string | number> | string | undefined): Params {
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
    if (!k.startsWith("$")) throw new ToolInputError(`unknown query option ${k}`, "Only OData options: $filter, $select, $top, $skip (with feed); $orderby is ignored by the server.");
    if (k !== "$format") out[k] = p[k]; // always JSON
  }
  return out;
}

/** Raw OData GET on a Politie table (dataderden.cbs.nl only), rows trimmed and capped. */
export async function raw(table: string, entity: string, params: Record<string, string | number> | string | undefined, limit: number, feed: boolean): Promise<Record<string, unknown>> {
  const t = await politieTable(table);
  const e = entity.trim() || "TypedDataSet";
  if (!ENTITY.test(e)) throw new ToolInputError(`bad entity "${entity}"`, "Entities: TypedDataSet, UntypedDataSet, TableInfos, DataProperties, CategoryGroups, or a dimension (Perioden, RegioS, SoortMisdrijf, WijkenEnBuurten, …).");
  const p = parseParams(params);
  // one row beyond the limit tells whether the answer was cut off
  if (p.$top === undefined && !feed && /DataSet$/.test(e)) p.$top = Math.min(limit + 1, CAP);
  if (p.$skip !== undefined && !feed) throw new ToolInputError("$skip only works on the ODataFeed", "Set feed: true.");
  const got = await rows<RawRow>(t, e, p, { ttl: DATA_TTL, feed, max: limit + 1 });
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
  if (got.length > limit) res.afgekapt = true;
  res.rijen = out;
  return res;
}
