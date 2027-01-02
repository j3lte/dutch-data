/**
 * Downloads: temporary links through which the HTTP server streams one large upstream document with its own API key.
 * A handler describes the document (`Downloadable`) and gets an offer back; only `serve` with `PUBLIC_URL` can make a
 * link, so the default layer offers none. `wholeDocument` words each offer for the tool's answer; the other helpers make
 * what goes into the download's headers safe. A table that a tool makes itself is offered with `offerFile`.
 */
import { Context, Effect, Layer } from "effect";
import type { ToolInputError } from "./errors.ts";
import type { RequestSpec } from "./http/upstream.ts";
import type { ThrottleSpec } from "./http/throttle.ts";

/**
 * The GET a link stands for, key header included. No method and no body: a link can only read. `throttle` is required.
 * A key goes on with `withKey`/`withOptionalKey` (keys.ts), never by hand: they also set `secret`, which keeps the key
 * out of the errors and out of the streamed document (see `RequestSpec.secret` for what that cannot find).
 * Any other field of a `RequestSpec` makes `offer` die: dropped, it would give a link to another request.
 */
export interface DownloadRequest
  extends Pick<
    RequestSpec,
    "source" | "url" | "headers" | "secret" | "timeoutMs" | "retries" | "intermediates" | "publicOnly" | "allowRedirect" | "breakerKey" | "maxBytes"
  > {
  throttle: ThrottleSpec;
}

/** The fields a link keeps. The type makes this every field of `DownloadRequest` and no other. */
const REQUEST_FIELDS: Record<keyof DownloadRequest, true> = {
  source: true,
  url: true,
  headers: true,
  secret: true,
  timeoutMs: true,
  retries: true,
  intermediates: true,
  publicOnly: true,
  allowRedirect: true,
  breakerKey: true,
  maxBytes: true,
  throttle: true,
};

/** A copy of the named fields, undefined ones left out; what the caller changes later does not reach it. */
export function copyRequest(r: DownloadRequest): DownloadRequest {
  const kept = (Object.keys(REQUEST_FIELDS) as (keyof DownloadRequest)[]).filter((field) => r[field] !== undefined);
  const copy = Object.fromEntries(kept.map((field) => [field, r[field]])) as unknown as DownloadRequest;
  if (copy.headers) copy.headers = { ...copy.headers };
  const { window } = copy.throttle;
  copy.throttle = { ...copy.throttle, ...(window === undefined ? {} : { window: { ...window } }) };
  return copy;
}

/** Dies on a field `copyRequest` would drop; the message names it and never its value. */
export function checkRequest(r: DownloadRequest): Effect.Effect<void> {
  const extra = Object.entries(r).find(([field, value]) => value !== undefined && !Object.hasOwn(REQUEST_FIELDS, field));
  if (!extra) return Effect.void;
  return Effect.die(new Error(`DownloadRequest has no field "${extra[0]}": a link cannot keep it (a bug in the source)`));
}

export interface Downloadable {
  request: DownloadRequest;
  /** With extension: it decides the Content-Type (`contentTypeFor`). */
  filename: string;
  /** Attribution and licence in one line, e.g. "Bron: DSO-LV, CC-BY 4.0". Only for a source whose licence allows passing the document on. */
  licence: string;
}

export type DownloadOffer =
  /** `downloads`: how often the link may be used. */
  | { readonly _tag: "link"; readonly url: string; readonly expiresAt: number; readonly downloads: number }
  /** `serve` without PUBLIC_URL. */
  | { readonly _tag: "off" }
  /** stdio and CLI: no HTTP server. */
  | { readonly _tag: "local" };

/**
 * The largest file that a tool writes. A spreadsheet opens it at once, a slow connection fetches it within the time of
 * one download, and many of them fit on the disk of a small server.
 */
export const FILE_BYTES = 12 * 1024 * 1024;

/**
 * A table that a tool writes itself: nothing of it is asked again when the link is used. It holds strings only: a server
 * keeps what it says as long as the link, and a function here would keep whatever it closes over just as long.
 */
export interface DownloadFile {
  source: string;
  /** With extension, as in `Downloadable`. */
  filename: string;
  /** As in `Downloadable`. */
  licence: string;
}

/** What to ask instead when the file gets larger than a file may be; `bytes` were written by then. */
export type TooLargeHint = (bytes: number) => string;

export type FileOffer = Extract<DownloadOffer, { _tag: "link" }> & { readonly bytes: number };

/** Writes the whole file, part by part, through `add`. */
export type FileWriter<E, R> = (add: (text: string) => Effect.Effect<void, ToolInputError>) => Effect.Effect<void, E, R>;

/**
 * Whether the tool call under way may offer a file. The runner sets it from `ToolDef.exportsTable`; a source never
 * does, so that a tool cannot give itself the permission.
 */
export const ExportsTable = Context.Reference<boolean>("dutch-data/ExportsTable", { defaultValue: () => false });

export class Downloads extends Context.Service<
  Downloads,
  {
    /** So that a handler can refuse before it asks the source anything. */
    readonly mode: "link" | "off" | "local";
    offer(d: Downloadable): Effect.Effect<DownloadOffer>;
    /**
     * Dies with `off` and `local`, and in a tool without `exportsTable`; `write` then never runs. `write` and
     * `tooLargeHint` are used while the file is written and not kept after it.
     */
    offerFile<E, R>(file: DownloadFile, write: FileWriter<E, R>, tooLargeHint?: TooLargeHint): Effect.Effect<FileOffer, E | ToolInputError, R>;
  }
>()("dutch-data/Downloads") {}

/** Dies in a tool call whose tool does not have `exportsTable`. */
export const checkExports: Effect.Effect<void> = Effect.flatMap(ExportsTable, (exports) =>
  exports ? Effect.void : Effect.die(new Error("offerFile in a tool without exportsTable (a bug in the source)")),
);

/** A `Downloads` that makes no links. It checks the request all the same, so that a source's own tests find a mistake. */
function withoutLinks(mode: "off" | "local"): Context.Service.Shape<typeof Downloads> {
  return Downloads.of({
    mode,
    offer: (d) => Effect.as(checkRequest(d.request), { _tag: mode }),
    offerFile: () => Effect.die(new Error(`offerFile on a server without links (a bug in the source: check mode, it is "${mode}")`)),
  });
}

/** `serve` without PUBLIC_URL. */
export const noLinks = withoutLinks("off");

/** The default: no HTTP server, so no links. */
export const downloadsLayer: Layer.Layer<Downloads> = Layer.succeed(Downloads, withoutLinks("local"));

/** What the tool tells its caller about the whole document; put it in the answer under one field. */
export function wholeDocument(offer: DownloadOffer | FileOffer, d: Pick<Downloadable, "licence">, hints: { parts: string; cli: string }): Record<string, string | number> {
  if (offer._tag === "link")
    return {
      url: offer.url,
      geldigTot: new Date(offer.expiresAt).toISOString(),
      licentie: d.licence,
      ...("bytes" in offer ? { bytes: offer.bytes } : {}),
      let_op: `Temporary link: give it to the user as it is. Anyone who has it can download the document until it expires, at most ${offer.downloads} times.`,
    };
  if (offer._tag === "off") return { let_op: `The whole document is not available on this server (its owner has not turned on download links). ${hints.parts}` };
  return { let_op: `${hints.cli} ${hints.parts}` };
}

/** NFKD with the combining marks dropped: "â" becomes "a". */
function unaccented(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "");
}

const MAX_NAME = 100;

/** The lookbehinds keep a long run of dots or dashes from being scanned once per character. */
function trimmed(s: string): string {
  return s.replace(/^[.-]+|(?<![.-])[.-]+$/g, "");
}

/** An extension is a dot and 1 to 19 letters, digits or underscores; a longer ending is cut like the rest of the name. */
const EXTENSION = /\.[A-Za-z0-9_]{1,19}$/;

/**
 * At most 100 characters of `[A-Za-z0-9._-]`, the extension kept. A name with nothing before its extension (all of it
 * non-Latin, or a dot file) is `document.<extension>`.
 */
export function safeFilename(name: string): string {
  const clean = unaccented(name)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/(?<![.-])[.-]+$/, "");
  const extension = EXTENSION.exec(clean)?.[0] ?? "";
  // trimmed again after the cut, which may end on a dot or dash
  const stem = trimmed(trimmed(clean.slice(0, clean.length - extension.length)).slice(0, MAX_NAME - extension.length));
  return `${stem || "document"}${extension}`;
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
