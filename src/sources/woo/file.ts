/**
 * The text of a document's file, exactly as published. Aanleverloket and harvested records are served by
 * /documenten/<id>, also when the record lists no file or one on another host; for officielebekendmakingen (`oep-…`) records that route answers an HTML page, so the file's own
 * url (repository.overheid.nl) is used when the record has one. A file there is no text for is an answer (`reden`),
 * not an error: the metadata and the link still help.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { ToolInputError, UpstreamError, isTooLarge } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { NoPdfTextError, PdfText } from "../../core/pdf-text.ts";
import { ORIGIN, SOURCE, STALE_S, THROTTLE, TTL, type WooError } from "./client.ts";
import type { FileInfo, Record_ } from "./detail.ts";

/** As for Kamer documents: a Woo dossier of 45 MB and 359 pages exists (2026-12), larger is refused. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

export type FileText = { tekst: string } | { reden: string; blijvend?: boolean };

/** No text for a reason that will not change: worth remembering. */
function never(reden: string): FileText {
  return { reden, blijvend: true };
}

const TOO_LARGE = "the file is too large to read here (over 64 MB)";

function official(u: URL): boolean {
  return u.protocol === "https:" && (u.hostname === "overheid.nl" || u.hostname.endsWith(".overheid.nl"));
}

export interface Address {
  url: string;
  /** Set when the download route is a try the record does not promise: without a PDF there, this is the reason. */
  otherwise?: string;
}

/**
 * Where to get the file: the record's own url when it is https on overheid.nl, else the download route, which serves
 * the first file only. Records without a file (speeches, press releases) get a 404 or 500 there, harvested ones a PDF.
 */
export function fileUrl(id: string, file: FileInfo, unlisted: boolean): Address | { reden: string } {
  const own = file.url === null ? undefined : URL.parse(file.url);
  if (own && official(own)) return { url: own.href };
  const outside = file.url === null ? undefined : `the record points at an address outside overheid.nl, which is not followed (${file.url})`;
  if (file.nr !== 1) return { reden: outside ?? "the record gives no address for this file" };
  const url = `${ORIGIN}/documenten/${id}`;
  if (outside !== undefined) return { url, otherwise: `${outside}, and the download address has no PDF` };
  return unlisted ? { url, otherwise: "the record lists no file, and the download address has no PDF" } : { url };
}

/** What the record already says, without a download. */
function listedProblem(file: FileInfo): FileText | undefined {
  if (file.type !== null && !file.type.includes("pdf")) return never(`the file is not a PDF (${file.type})`);
  return (file.bytes ?? 0) > MAX_FILE_BYTES ? never(TOO_LARGE) : undefined;
}

const PDF_MAGIC = "%PDF-";
const HTML_START = /^\s*<(?:!doctype html|html|head|body|!--)/i;

/** Why these bytes are no PDF, or undefined. A web page is not remembered: it may be a passing error page. */
function bytesProblem(bytes: Uint8Array): FileText | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  if (head.includes(PDF_MAGIC)) return undefined;
  return HTML_START.test(head) ? { reden: "the address answers with a web page, not the file" } : never("the file is not a PDF");
}

function gone(e: unknown): boolean {
  return e instanceof UpstreamError && e.reason === "status" && (e.status === 404 || e.status === 410);
}

function refused(e: unknown): e is UpstreamError {
  return e instanceof UpstreamError && e.reason === "refused";
}

/** What the download route answers for a record it has no file of. Handed back: no retry, not counted by the breaker. 502 to 504 are an outage, not an answer. */
const NO_FILE_STATUSES = [404, 410, 500] as const;

const download = Effect.fn("woo.download")(function* (at: Address): Effect.fn.Return<Uint8Array | FileText, WooError, Upstream> {
  const up = yield* Upstream;
  const spec = {
    source: SOURCE,
    url: at.url,
    timeoutMs: 60_000,
    maxBytes: MAX_FILE_BYTES,
    throttle: THROTTLE,
    // downloads have their own cutoff: their trouble must not stop searches
    breakerKey: `${SOURCE}-file-${new URL(at.url).hostname}`,
    allowRedirect: official,
    ...(at.otherwise === undefined ? {} : { allowStatus: NO_FILE_STATUSES }),
  };
  return yield* up.bytes(spec).pipe(
    Effect.catchIf(isTooLarge, () => Effect.succeed(never(TOO_LARGE))),
    Effect.catchIf(gone, () => Effect.succeed<FileText>({ reden: "there is no file at the download address" })),
    Effect.catchIf(refused, (e) => Effect.succeed<FileText>({ reden: e.message })),
  );
});

/** A PDF the reader can't turn into text, as a reason. */
function readProblem(e: ToolInputError): FileText {
  if (!(e instanceof NoPdfTextError)) return { reden: e.message };
  return e.reason === "no-text" ? never("the PDF has no text layer (probably a scan)") : { reden: e.message };
}

const readPdf = Effect.fn("woo.readPdf")(function* (at: Address): Effect.fn.Return<FileText, WooError, Upstream | PdfText> {
  const { url, otherwise } = at;
  const pdf = yield* PdfText;
  // check before downloading: without a reader the bytes are useless
  if (!(yield* pdf.hasPdftotext) && !(yield* pdf.hasPdfJs)) return readProblem(new NoPdfTextError(url));
  const got = yield* download(at);
  if (!(got instanceof Uint8Array)) return got;
  const problem = bytesProblem(got);
  // an error body behind a status handed back, or no file at all: remembered for as long as a text is
  if (problem && otherwise !== undefined) return never(otherwise);
  return (
    problem ??
    (yield* pdf.text(got, url).pipe(
      // NFC: the same text, and what passage positions are counted in
      Effect.map((r): FileText => ({ tekst: r.text.normalize("NFC") })),
      Effect.catchTag("ToolInputError", (e) => Effect.succeed(readProblem(e))),
    ))
  );
});

function remember(v: FileText): boolean {
  return "tekst" in v || v.blijvend === true;
}

/** The text of one file, fetched and read once for every window and search of it. */
export const fileText = Effect.fn("woo.fileText")(function* (record: Record_, file: FileInfo): Effect.fn.Return<FileText, WooError, Upstream | Cache | PdfText> {
  const listed = listedProblem(file);
  if (listed) return listed;
  const at = fileUrl(record.id, file, record.bestanden.length === 0);
  if ("reden" in at) return at;
  const cache = yield* Cache;
  const route = { source: SOURCE, key: `t:${record.id}:${file.nr}:${record.versie}`, ttlSeconds: TTL.document, staleSeconds: STALE_S, valid: remember };
  return yield* cache.cached(route, readPdf(at));
});
