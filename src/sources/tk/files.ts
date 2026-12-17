/**
 * Text from a document's own file (not yet officially published documents: ~89% PDF, ~11% DOCX in 2026).
 * DOCX: word/document.xml through the in-memory zip reader, no external tool. PDF: `pdftotext` (poppler) when it is
 * on the PATH (probed once per PdfText layer, on first use; faster, and out of process), otherwise the built-in pdf.js
 * reader (./pdf-js.ts, shipped as dist/pdf.js and loaded on first use). When pdftotext fails on a file, the built-in
 * reader gets one try. Files go to a private dir in os.tmpdir() only for pdftotext; a finalizer removes it, also when
 * the call is interrupted (which kills the child). Every extraction failure is a ToolInputError whose hint is the
 * file's URL, so the user can still open it.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Result } from "effect";
import { fromPure, inputError, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { SOURCE_ID, type TkError } from "./odata.ts";
import { xmlToText } from "./xml.ts";
import { readZipEntry, ZipError } from "./zip.ts";

/** Kamer documents are a few MB at most; refuse anything absurd. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const TRAILING_SPACE = /[ \t]+\n/g;
const BLANK_LINES = /\n{3,}/g;

export type FileKind = "pdf" | "docx" | "doc" | null;

export function fileKind(contentType: string): FileKind {
  if (contentType.includes("pdf")) return "pdf";
  if (contentType.includes("wordprocessingml")) return "docx";
  if (contentType.includes("msword")) return "doc";
  return null;
}

/**
 * No text from a PDF: no reader could run, or the PDF is a scan without a text layer. The message carries the URL
 * so the user can open the file; tk_text answers with it instead of failing.
 */
export class NoPdfTextError extends ToolInputError {
  readonly url: string;
  constructor(url: string, reason: "no-reader" | "no-text" = "no-reader") {
    const [message, hint] = noPdfTextMessage(url, reason);
    super({ message, hint });
    this.url = url;
  }
}

function noPdfTextMessage(url: string, reason: "no-reader" | "no-text"): [string, string] {
  if (reason === "no-text") return ["This PDF has no text layer (probably a scan), so there is no text to read.", `Open the PDF: ${url}`];
  return [
    "Reading PDF text failed: `pdftotext` (poppler) is not installed and the built-in PDF reader (dist/pdf.js) is missing.",
    `Reinstall dutch-data, or install poppler (macOS: brew install poppler; Debian/Ubuntu: apt install poppler-utils; Windows: scoop install poppler), or open the PDF: ${url}`,
  ];
}

export interface PdfResult {
  text: string;
  bron: string;
}

function pdfResult(text: string, url: string): Effect.Effect<PdfResult, ToolInputError> {
  if (!text.trim()) return Effect.fail(new NoPdfTextError(url, "no-text"));
  return Effect.succeed({ text, bron: "pdf" });
}

/** A file that could not be read: the reason, and the URL to open it instead. */
function unreadable(what: string, url: string, err: unknown): ToolInputError {
  const why = err instanceof Error ? err.message : String(err);
  return inputError(`could not read the ${what}'s text: ${why}`.slice(0, 300), `Open the file: ${url}`);
}

function normalise(text: string): string {
  return text.replace(TRAILING_SPACE, "\n").replace(BLANK_LINES, "\n\n").trim();
}

// Build-time constant: the bundle sets it to "./pdf.js" (dist/pdf.js, next to dist/dutch-data.js)
declare const __PDF_MODULE__: string | undefined;

export interface PdfJsModule {
  /** `signal` aborts on the time limit (or an interrupted call), so pdf.js stops working on the file. */
  pdfTextJs(bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
}

/**
 * The built-in reader. The specifier is computed, so the bundler leaves it out of dist/dutch-data.js; undefined when
 * the file is missing (e.g. a copied single file). The runtime's module cache keeps it after the first import.
 */
export function loadPdfJs(): Promise<PdfJsModule | undefined> {
  const file = typeof __PDF_MODULE__ === "string" ? __PDF_MODULE__ : "./pdf-js.ts";
  return (import(new URL(file, import.meta.url).href) as Promise<PdfJsModule>).catch(() => undefined);
}

/** Whether `command` (default `pdftotext`) can be started. */
export function probePdftotext(command = "pdftotext"): Promise<boolean> {
  return new Promise((resolve) => {
    // -v exits 0 (99 on old poppler); only "not found" means unavailable
    execFile(command, ["-v"], { timeout: 10_000 }, (err) => resolve(!(err && (err as NodeJS.ErrnoException).code === "ENOENT")));
  });
}

/** pdf.js runs in-process: a pathological PDF must not hold a tool call (or the server) for minutes. */
const PDF_JS_TIMEOUT_MS = 30_000;

export interface PdfTextOptions {
  /** The pdftotext command; default `pdftotext` on the PATH. */
  command?: string;
  /** Skip the probe: pdftotext is (not) there. */
  pdftotext?: boolean;
  /** The built-in reader: a module, or null for a missing dist/pdf.js. Default: loadPdfJs() on first use. */
  pdfJs?: PdfJsModule | null;
  /** The built-in reader's time limit, ms. Default 30 s. */
  pdfJsTimeoutMs?: number;
}

export class PdfText extends Context.Service<
  PdfText,
  {
    /** Whether pdftotext can be started; probed once per layer, on first use. */
    hasPdftotext: Effect.Effect<boolean>;
    /** Whether the built-in reader loads; loaded once per layer, on first use. */
    hasPdfJs: Effect.Effect<boolean>;
    /** Text of a PDF: pdftotext, then the built-in reader once if that fails; or the built-in reader alone. */
    text(bytes: Uint8Array, url: string): Effect.Effect<PdfResult, ToolInputError>;
  }
>()("dutch-data/PdfText") {}

/**
 * pdftotext on a file, as a child process killed when the effect is interrupted. Its output is UTF-8 text; a failure
 * (exit code, timeout, too much output) is an Error with its stderr.
 */
function runPdftotext(command: string, path: string): Effect.Effect<string, Error> {
  return Effect.callback<string, Error>((resume) => {
    const child = execFile(
      command,
      ["-enc", "UTF-8", "-nopgbrk", path, "-"],
      { encoding: "utf8", maxBuffer: MAX_FILE_BYTES, timeout: 60_000 },
      (err, stdout, stderr) => {
        resume(err ? Effect.fail(new Error(`pdftotext failed: ${(stderr || err.message).slice(0, 200)}`)) : Effect.succeed(stdout));
      },
    );
    return Effect.sync(() => void child.kill());
  });
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/** PDF text through pdftotext, the file in a private temp dir that a finalizer removes. */
function pdftotextText(command: string, bytes: Uint8Array): Effect.Effect<string, Error> {
  return Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "dutch-data-tk-")), catch: asError }), (d) =>
        Effect.promise(() => rm(d, { recursive: true, force: true }).catch(() => undefined)),
      );
      const path = join(dir, "document.pdf");
      yield* Effect.tryPromise({ try: () => writeFile(path, bytes), catch: asError });
      return normalise(yield* runPdftotext(command, path));
    }),
  );
}

/** The built-in reader within its time limit; the fiber's AbortSignal stops pdf.js; failures carry the URL. */
function pdfJsText(reader: PdfJsModule, bytes: Uint8Array, url: string, limitMs: number): Effect.Effect<PdfResult, ToolInputError> {
  return Effect.tryPromise({ try: (signal) => reader.pdfTextJs(bytes, signal), catch: (e) => unreadable("PDF", url, e) }).pipe(
    Effect.timeoutOrElse({
      duration: limitMs,
      orElse: () => Effect.fail(inputError(`reading the PDF took too long (over ${Math.round(limitMs / 1000)} s)`, `Open the file: ${url}`)),
    }),
    Effect.flatMap((text) => pdfResult(text, url)),
  );
}

function makePdfText(o: PdfTextOptions): Effect.Effect<Context.Service.Shape<typeof PdfText>> {
  return Effect.gen(function* () {
    const command = o.command ?? "pdftotext";
    const limitMs = o.pdfJsTimeoutMs ?? PDF_JS_TIMEOUT_MS;
    // a probe cut short by an interrupted call must not leave the cached answer unset: run it to its end
    const hasPdftotext = yield* Effect.cached(
      o.pdftotext === undefined ? Effect.uninterruptible(Effect.promise(() => probePdftotext(command))) : Effect.succeed(o.pdftotext),
    );
    const pdfJs = yield* Effect.cached(o.pdfJs === undefined ? Effect.uninterruptible(Effect.promise(loadPdfJs)) : Effect.succeed(o.pdfJs ?? undefined));
    function viaPdfJs(bytes: Uint8Array, url: string): Effect.Effect<PdfResult, ToolInputError> {
      return Effect.flatMap(pdfJs, (reader) => (reader ? pdfJsText(reader, bytes, url, limitMs) : Effect.fail(new NoPdfTextError(url))));
    }
    function fallback(bytes: Uint8Array, url: string, err: Error): Effect.Effect<PdfResult, ToolInputError> {
      return Effect.gen(function* () {
        yield* Effect.logWarning("pdftotext failed, trying the built-in PDF reader").pipe(Effect.annotateLogs({ url, error: err.message }));
        const reader = yield* pdfJs;
        if (!reader) return yield* unreadable("PDF", url, err);
        return yield* pdfJsText(reader, bytes, url, limitMs);
      });
    }
    return {
      hasPdftotext,
      hasPdfJs: Effect.map(pdfJs, (m) => m !== undefined),
      text(bytes, url) {
        return Effect.gen(function* () {
          if (!(yield* hasPdftotext)) return yield* viaPdfJs(bytes, url);
          const r = yield* Effect.result(pdftotextText(command, bytes));
          // no text layer (a scan): pdf.js would find none either, so pdfResult's error is not a reason to fall back
          if (Result.isSuccess(r)) return yield* pdfResult(r.success, url);
          return yield* fallback(bytes, url, r.failure);
        });
      },
    };
  });
}

/** PdfText with `o`'s overrides (tests): forced probe, a fake reader, a shorter time limit. */
export function makePdfTextLayer(o: PdfTextOptions = {}): Layer.Layer<PdfText> {
  return Layer.effect(PdfText, makePdfText(o));
}

export const pdfTextLayer: Layer.Layer<PdfText> = makePdfTextLayer();

function tooLarge(url: string, bytes: number): ToolInputError {
  return inputError(`file is too large to read here (${Math.round(bytes / 1048576)} MB or more)`, `Open it directly: ${url}`);
}

function isTooLarge(e: unknown): boolean {
  return e instanceof UpstreamError && e.reason === "refused" && e.message.startsWith("response too large");
}

/** Binary body, streamed (shared size cap + stats) so a file without a content-length can't exceed MAX_FILE_BYTES. */
function download(url: string): Effect.Effect<Uint8Array, TkError, Upstream> {
  return Effect.gen(function* () {
    const up = yield* Upstream;
    return yield* up.bytes({ source: SOURCE_ID, url, timeoutMs: 60_000, maxBytes: MAX_FILE_BYTES });
  }).pipe(Effect.catchIf(isTooLarge, () => Effect.fail(tooLarge(url, MAX_FILE_BYTES))));
}

/** Text of a DOCX (word/document.xml). A broken or hostile archive is a ToolInputError pointing at `url`. */
export function docxToText(bytes: Uint8Array, url = "the file's resource URL (tk_document)"): string {
  let xml: Uint8Array | undefined;
  try {
    xml = readZipEntry(bytes, "word/document.xml");
  } catch (err) {
    if (err instanceof ZipError) throw unreadable("DOCX", url, err);
    throw err;
  }
  if (!xml) throw inputError("the DOCX has no word/document.xml", `Open the file: ${url}`);
  return xmlToText(new TextDecoder().decode(xml));
}

/** Text of a PDF or DOCX file at `url`. */
export function fileToText(url: string, contentType: string): Effect.Effect<PdfResult, TkError, Upstream | PdfText> {
  return Effect.gen(function* () {
    const kind = fileKind(contentType);
    if (!kind || kind === "doc") return yield* inputError(`no text extractor for ${contentType || "this file type"}`, `Open the file directly: ${url}`);
    if (kind === "docx") {
      const bytes = yield* download(url);
      return { text: yield* fromPure(() => docxToText(bytes, url)), bron: "docx" };
    }
    const pdf = yield* PdfText;
    // check before downloading: without a reader the bytes are useless
    if (!(yield* pdf.hasPdftotext) && !(yield* pdf.hasPdfJs)) return yield* new NoPdfTextError(url);
    return yield* pdf.text(yield* download(url), url);
  });
}
