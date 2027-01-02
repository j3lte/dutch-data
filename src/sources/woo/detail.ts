/** One record of open.overheid.nl: the id forms people paste, and the record shaped to what woo_document shows. */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type UpstreamError } from "../../core/errors.ts";
import { lacking, rowsIn } from "../../core/http/count.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { API, ORIGIN, SOURCE, STALE_S, TTL, bareId, spec, type WooError } from "./client.ts";

const DOCUMENT_URL = /^https?:\/\/open\.overheid\.nl\/documenten\/([^/?#]+)(?:\/(?:pdf|file))?\/?(?:[?#].*)?$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The record id from an id, an id with a version ("_1") or an open.overheid.nl/documenten/… URL. */
export function parseId(input: string): string {
  const t = input.trim();
  const id = bareId(DOCUMENT_URL.exec(t)?.[1] ?? t);
  if (!ID.test(id)) throw inputError(`"${input}" is not a document id`, "Use an id or link from woo_search.");
  return id;
}

export interface FileInfo {
  nr: number;
  naam: string | null;
  type: string | null;
  bytes: number | null;
  paginas: number | null;
  /** Where the record says the file is; null: only the download route knows. */
  url: string | null;
}

export interface Record_ {
  id: string;
  titel: string | null;
  organisatie: string | null;
  datum: string | null;
  aanbieder: string | null;
  categorie: string[];
  soort: string[];
  themas: string[];
  omschrijving: string | null;
  kenmerken: string[];
  link: string;
  bronUrl: string | null;
  /** Changes with every new version: the text cache is keyed on it. */
  versie: string | null;
  bestanden: FileInfo[];
}

interface Labelled {
  label?: string;
}

interface RawFile {
  bestandsnaam?: string;
  grootte?: number;
  "mime-type"?: string;
  paginas?: number;
  url?: string;
  id?: string;
}

interface RawVersion {
  bestanden?: RawFile[];
  openbaarmakingsdatum?: string;
  mutatiedatumtijd?: string;
  nummer?: number;
}

interface RawRecord {
  document: {
    publisher?: Labelled;
    verantwoordelijke?: Labelled;
    titelcollectie?: { officieleTitel?: string };
    omschrijvingen?: string[];
    identifiers?: string[];
    classificatiecollectie?: { documentsoorten?: Labelled[]; themas?: Labelled[]; informatiecategorieen?: Labelled[] };
    pid?: string;
    weblocatie?: string;
  };
  plooiIntern?: { aanbieder?: string };
  versies?: RawVersion[];
}

/** Trimmed, without blanks and repeats (themas repeat, identifiers carry trailing spaces). */
function unique(values: readonly (string | undefined)[] | undefined): string[] {
  return [...new Set((values ?? []).map((v) => v?.trim() ?? ""))].filter((v) => v !== "" && v !== "Onbekend");
}

function labels(list: readonly Labelled[] | undefined): string[] {
  return unique(list?.map((l) => l.label));
}

function fileInfo(f: RawFile, index: number): FileInfo {
  return { nr: index + 1, naam: f.bestandsnaam ?? null, type: f["mime-type"] ?? null, bytes: f.grootte ?? null, paginas: f.paginas ?? null, url: f.url ?? f.id ?? null };
}

function latest(versions: readonly RawVersion[]): RawVersion {
  return versions.reduce<RawVersion>((best, v) => ((v.nummer ?? 0) >= (best.nummer ?? 0) ? v : best), versions[0] ?? {});
}

function classification(d: RawRecord["document"]): Pick<Record_, "categorie" | "soort" | "themas"> {
  const c = d.classificatiecollectie;
  return { categorie: labels(c?.informatiecategorieen), soort: labels(c?.documentsoorten), themas: labels(c?.themas) };
}

export function shapeRecord(id: string, raw: RawRecord): Record_ {
  const d = raw.document;
  const v = latest(raw.versies ?? []);
  return {
    id,
    titel: d.titelcollectie?.officieleTitel?.trim() || null,
    // the responsible body is what the organisatie filter and counts use; the publisher can be the ministry above it
    organisatie: labels([d.verantwoordelijke ?? {}])[0] ?? labels([d.publisher ?? {}])[0] ?? null,
    datum: v.openbaarmakingsdatum ?? null,
    aanbieder: raw.plooiIntern?.aanbieder ?? null,
    ...classification(d),
    omschrijving: unique(d.omschrijvingen).join("\n") || null,
    kenmerken: unique(d.identifiers),
    link: d.pid ?? `${ORIGIN}/documenten/${id}`,
    bronUrl: d.weblocatie ?? null,
    versie: v.mutatiedatumtijd ?? null,
    bestanden: (v.bestanden ?? []).map(fileInfo),
  };
}

/**
 * A record lists its versions, and a version its files: an empty list when there are none (seen with four
 * aanbieders, 2027-01-02). One without them is damaged, not a document without files.
 */
const whole = Effect.fn("woo.whole")(function* (raw: RawRecord | null, url: string): Effect.fn.Return<RawRecord, UpstreamError> {
  if (!raw?.document) return yield* lacking("no document", url, SOURCE);
  const versions = yield* rowsIn(raw.versies, url, SOURCE);
  if (versions.length) yield* rowsIn(latest(versions).bestanden, url, SOURCE);
  return raw;
});

/** An unknown (or withdrawn) id is input to fix; the refusal happens inside the fetch, so it is never cached. */
export const fetchRecord = Effect.fn("woo.record")(function* (id: string): Effect.fn.Return<Record_, WooError, Upstream | Cache> {
  const cache = yield* Cache;
  const request = { ...spec(`${API}/zoek/${id}`), allowStatus: [404] };
  const missing = () => inputError(`no document ${id} on open.overheid.nl (unknown or withdrawn)`, "Find ids with woo_search.");
  const fetch = requestParsed<RawRecord>(request, (status) => (status === 404 ? missing() : undefined)).pipe(
    Effect.flatMap((raw) => whole(raw, request.url)),
    Effect.map((raw) => shapeRecord(id, raw)),
  );
  return yield* cache.cached({ source: SOURCE, key: `d:${id}`, ttlSeconds: TTL.document, staleSeconds: STALE_S }, fetch);
});
