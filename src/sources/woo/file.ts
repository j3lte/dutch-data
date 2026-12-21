/**
 * The text of a document's file, exactly as published. Aanleverloket and harvested records are served by
 * /documenten/<id>; for officielebekendmakingen (`oep-…`) records that route answers an HTML page, so the file's own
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

/** Where to get the file: only https on overheid.nl; the record's own url, else the download route (first file only). */
export function fileUrl(id: string, file: FileInfo): { url: string } | { reden: string } {
  if (file.url === null) return file.nr === 1 ? { url: `${ORIGIN}/documenten/${id}` } : { reden: "the record gives no address for this file" };
  const u = URL.parse(file.url);
  const official = u?.protocol === "https:" && (u.hostname === "overheid.nl" || u.hostname.endsWith(".overheid.nl"));
  return official ? { url: file.url } : { reden: `the record points at an address outside overheid.nl, which is not followed (${file.url})` };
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

const download = Effect.fn("woo.download")(function* (url: string): Effect.fn.Return<Uint8Array | FileText, WooError, Upstream> {
  const up = yield* Upstream;
  const host = new URL(url).hostname;
  // the file host has its own cutoff: its trouble must not stop searches
  const spec = { source: SOURCE, url, timeoutMs: 60_000, maxBytes: MAX_FILE_BYTES, throttle: THROTTLE, ...(host === new URL(ORIGIN).hostname ? {} : { breakerKey: `${SOURCE}-${host}` }) };
  return yield* up.bytes(spec).pipe(
    Effect.catchIf(isTooLarge, () => Effect.succeed(never(TOO_LARGE))),
    Effect.catchIf(gone, () => Effect.succeed<FileText>({ reden: "there is no file at the download address" })),
  );
});

/** A PDF the reader can't turn into text, as a reason. */
function readProblem(e: ToolInputError): FileText {
  if (!(e instanceof NoPdfTextError)) return { reden: e.message };
  return e.reason === "no-text" ? never("the PDF has no text layer (probably a scan)") : { reden: e.message };
}

const readPdf = Effect.fn("woo.readPdf")(function* (url: string): Effect.fn.Return<FileText, WooError, Upstream | PdfText> {
  const pdf = yield* PdfText;
  // check before downloading: without a reader the bytes are useless
  if (!(yield* pdf.hasPdftotext) && !(yield* pdf.hasPdfJs)) return readProblem(new NoPdfTextError(url));
  const got = yield* download(url);
  if (!(got instanceof Uint8Array)) return got;
  return (
    bytesProblem(got) ??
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
  const at = fileUrl(record.id, file);
  if ("reden" in at) return at;
  const cache = yield* Cache;
  const route = { source: SOURCE, key: `t:${record.id}:${file.nr}:${record.versie}`, ttlSeconds: TTL.document, staleSeconds: STALE_S, valid: remember };
  return yield* cache.cached(route, readPdf(at.url));
});
