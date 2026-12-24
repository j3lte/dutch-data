/**
 * Downloads: temporary links through which the HTTP server streams one large upstream document with its own API key.
 * A handler describes the document (`Downloadable`) and gets an offer back; only `serve` with `PUBLIC_URL` can make a
 * link, so the default layer offers none. `wholeDocument` words each offer for the tool's answer; the other helpers make
 * what goes into the download's headers safe.
 */
import { Context, Effect, Layer } from "effect";
import type { RequestSpec } from "./http/upstream.ts";
import type { ThrottleSpec } from "./http/throttle.ts";

/** The GET a link stands for, key header included. No method and no body: a link can only read. `throttle` is required. */
export interface DownloadRequest
  extends Pick<RequestSpec, "source" | "url" | "headers" | "timeoutMs" | "retries" | "intermediates" | "allowRedirect" | "breakerKey" | "maxBytes"> {
  throttle: ThrottleSpec;
}

export interface Downloadable {
  request: DownloadRequest;
  /** With extension: it decides the Content-Type (`contentTypeFor`). */
  filename: string;
  /** Attribution and licence in one line, e.g. "Bron: DSO-LV, CC-BY 4.0". Only for a source whose licence allows passing the document on. */
  licence: string;
}

export type DownloadOffer =
  | { readonly _tag: "link"; readonly url: string; readonly expiresAt: number }
  /** `serve` without PUBLIC_URL. */
  | { readonly _tag: "off" }
  /** stdio and CLI: no HTTP server. */
  | { readonly _tag: "local" };

export class Downloads extends Context.Service<
  Downloads,
  {
    offer(d: Downloadable): Effect.Effect<DownloadOffer>;
  }
>()("dutch-data/Downloads") {}

/** The default: no HTTP server, so no links. */
export const downloadsLayer: Layer.Layer<Downloads> = Layer.succeed(Downloads, Downloads.of({ offer: () => Effect.succeed({ _tag: "local" }) }));

/** What the tool tells its caller about the whole document; put it in the answer under one field. */
export function wholeDocument(offer: DownloadOffer, d: Pick<Downloadable, "licence">, hints: { parts: string; cli: string }): Record<string, string> {
  if (offer._tag === "link")
    return {
      url: offer.url,
      geldigTot: new Date(offer.expiresAt).toISOString(),
      licentie: d.licence,
      let_op: "Temporary link: give it to the user as it is. Anyone who has it can download the document until it expires, at most 5 times.",
    };
  if (offer._tag === "off") return { let_op: `The whole document is not available on this server (its owner has not turned on download links). ${hints.parts}` };
  return { let_op: `${hints.cli} ${hints.parts}` };
}

/** NFKD with the combining marks dropped: "â" becomes "a". */
function unaccented(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "");
}

const MAX_NAME = 100;
/** A longer "extension" is no extension: it is cut like the rest of the name. */
const MAX_EXTENSION = 20;

/** The lookbehinds keep a long run of dots or dashes from being scanned once per character. */
function trimmed(s: string): string {
  return s.replace(/^[.-]+|(?<![.-])[.-]+$/g, "");
}

/** At most MAX_NAME characters, the extension kept. */
function shortened(name: string): string {
  if (name.length <= MAX_NAME) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= MAX_EXTENSION ? name.slice(dot) : "";
  return trimmed(name.slice(0, MAX_NAME - extension.length)) + extension;
}

export function safeFilename(name: string): string {
  return shortened(trimmed(unaccented(name).replace(/[^A-Za-z0-9._-]+/g, "-"))) || "document";
}

// only types a browser does not run as a page of our origin: html and svg are served as bytes
const CONTENT_TYPES = new Map<string, string>([
  ["json", "application/json"],
  ["geojson", "application/geo+json"],
  ["xml", "application/xml"],
  ["gml", "application/xml"],
  ["txt", "text/plain; charset=utf-8"],
  ["csv", "text/csv; charset=utf-8"],
  ["pdf", "application/pdf"],
  ["zip", "application/zip"],
]);

export function contentTypeFor(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const type = dot < 0 ? undefined : CONTENT_TYPES.get(filename.slice(dot + 1).toLowerCase());
  return type ?? "application/octet-stream";
}

/** Printable ASCII, for a header value. */
export function headerText(s: string): string {
  return unaccented(s)
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim();
}
