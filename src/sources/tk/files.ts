/**
 * Text from a document's own file (not yet officially published documents: ~89% PDF, ~11% DOCX in 2026).
 * DOCX: word/document.xml through the in-memory zip reader, no external tool. PDF: `pdftotext` (poppler) when it is
 * on the PATH (probed once; faster, and out of process), otherwise the built-in pdf.js reader (./pdf-js.ts, shipped as
 * dist/pdf.js and loaded on first use). When pdftotext fails on a file, the built-in reader gets one try. Files go to a
 * private dir in os.tmpdir() only for pdftotext, and are removed right after. Every extraction failure is a
 * ToolInputError whose hint is the file's URL, so the user can still open it.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolInputError } from "../../errors.ts";
import { isTooLarge, readBytes, request } from "../../http-client.ts";
import { log } from "../../log.ts";
import { SOURCE_ID } from "./odata.ts";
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
 * so the user can open the file.
 */
export class NoPdfTextError extends ToolInputError {
  override name = "NoPdfTextError";
  constructor(
    readonly url: string,
    reason: "no-reader" | "no-text" = "no-reader",
  ) {
    // one super() call: a parameter property is assigned right after it
    super(...noPdfTextMessage(url, reason));
  }
}

function noPdfTextMessage(url: string, reason: "no-reader" | "no-text"): [string, string] {
  if (reason === "no-text") return ["This PDF has no text layer (probably a scan), so there is no text to read.", `Open the PDF: ${url}`];
  return [
    "Reading PDF text failed: `pdftotext` (poppler) is not installed and the built-in PDF reader (dist/pdf.js) is missing.",
    `Reinstall dutch-data, or install poppler (macOS: brew install poppler; Debian/Ubuntu: apt install poppler-utils; Windows: scoop install poppler), or open the PDF: ${url}`,
  ];
}

function pdfResult(text: string, url: string): { text: string; bron: string } {
  if (!text.trim()) throw new NoPdfTextError(url, "no-text");
  return { text, bron: "pdf" };
}

/** A file that could not be read: the reason, and the URL to open it instead. */
function unreadable(what: string, url: string, err: unknown): ToolInputError {
  const why = err instanceof Error ? err.message : String(err);
  return new ToolInputError(`could not read the ${what}'s text: ${why}`.slice(0, 300), `Open the file: ${url}`);
}

// Build-time constant: the bundle sets it to "./pdf.js" (dist/pdf.js, next to dist/dutch-data.js)
declare const __PDF_MODULE__: string | undefined;

interface PdfJsModule {
  /** `signal` aborts on the time limit, so pdf.js stops working on the file. */
  pdfTextJs(bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
}

let pdfJs: Promise<PdfJsModule | undefined> | undefined;

/** Tests: force the built-in reader (null: missing; undefined: load it again). */
export function setPdfJsModule(m: PdfJsModule | null | undefined): void {
  pdfJs = m === undefined ? undefined : Promise.resolve(m ?? undefined);
}

/** pdf.js runs in-process: a pathological PDF must not hold a tool call (or the server) for minutes. */
const PDF_JS_TIMEOUT_MS = 30_000;
let pdfJsTimeoutMs = PDF_JS_TIMEOUT_MS;

/** Tests: shorten the built-in reader's time limit (undefined: back to the default). */
export function setPdfJsTimeoutMs(ms: number | undefined): void {
  pdfJsTimeoutMs = ms ?? PDF_JS_TIMEOUT_MS;
}

/**
 * The built-in reader, imported once on first use. The specifier is computed, so the bundler leaves it out of
 * dist/dutch-data.js; undefined when the file is missing (e.g. a copied single file).
 */
function loadPdfJs(): Promise<PdfJsModule | undefined> {
  const file = typeof __PDF_MODULE__ === "string" ? __PDF_MODULE__ : "./pdf-js.ts";
  pdfJs ??= (import(new URL(file, import.meta.url).href) as Promise<PdfJsModule>).catch(() => undefined);
  return pdfJs;
}

let pdftotextProbe: Promise<boolean> | undefined;

/** Whether `pdftotext` can be started; probed once per process. */
export function hasPdftotext(): Promise<boolean> {
  pdftotextProbe ??= new Promise((resolve) => {
    // -v exits 0 (99 on old poppler); only "not found" means unavailable
    execFile("pdftotext", ["-v"], { timeout: 10_000 }, (err) => resolve(!(err && (err as NodeJS.ErrnoException).code === "ENOENT")));
  });
  return pdftotextProbe;
}

/** Tests: force the probe result (undefined: probe again). */
export function setPdftotextAvailable(available: boolean | undefined): void {
  pdftotextProbe = available === undefined ? undefined : Promise.resolve(available);
}

function tooLarge(url: string, bytes: number): ToolInputError {
  return new ToolInputError(`file is too large to read here (${Math.round(bytes / 1048576)} MB or more)`, `Open it directly: ${url}`);
}

/** Binary body, streamed (shared size cap + stats) so a file without a content-length can't exceed MAX_FILE_BYTES. */
async function download(url: string): Promise<Uint8Array> {
  const res = await request(url, { source: SOURCE_ID, timeoutMs: 60_000 });
  try {
    return await readBytes(res, { source: SOURCE_ID, maxBytes: MAX_FILE_BYTES });
  } catch (err) {
    if (isTooLarge(err)) throw tooLarge(url, MAX_FILE_BYTES);
    throw err;
  }
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${(stderr || err.message).slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

/** PDF text through pdftotext (poppler). */
export async function pdfToText(bytes: Uint8Array): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dutch-data-tk-"));
  try {
    const path = join(dir, "document.pdf");
    await writeFile(path, bytes);
    const out = await run("pdftotext", ["-enc", "UTF-8", "-nopgbrk", path, "-"]);
    return out.replace(TRAILING_SPACE, "\n").replace(BLANK_LINES, "\n\n").trim();
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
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
  if (!xml) throw new ToolInputError("the DOCX has no word/document.xml", `Open the file: ${url}`);
  return xmlToText(new TextDecoder().decode(xml));
}

/** The built-in reader within its time limit; failures become a ToolInputError with the URL. */
async function pdfJsText(reader: PdfJsModule, bytes: Uint8Array, url: string): Promise<{ text: string; bron: string }> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new ToolInputError(`reading the PDF took too long (over ${Math.round(pdfJsTimeoutMs / 1000)} s)`, `Open the file: ${url}`));
    }, pdfJsTimeoutMs);
  });
  try {
    return pdfResult(await Promise.race([reader.pdfTextJs(bytes, ac.signal), limit]), url);
  } catch (err) {
    if (err instanceof ToolInputError) throw err;
    throw unreadable("PDF", url, err);
  } finally {
    clearTimeout(timer);
  }
}

/** Text of a PDF or DOCX file at `url`. */
export async function fileToText(url: string, contentType: string): Promise<{ text: string; bron: string }> {
  const kind = fileKind(contentType);
  if (!kind || kind === "doc")
    throw new ToolInputError(`no text extractor for ${contentType || "this file type"}`, `Open the file directly: ${url}`);
  if (kind === "pdf") {
    const poppler = await hasPdftotext();
    // check before downloading: without a reader the bytes are useless
    const reader = poppler ? undefined : await loadPdfJs();
    if (!poppler && !reader) throw new NoPdfTextError(url);
    const bytes = await download(url);
    if (reader) return pdfJsText(reader, bytes, url);
    try {
      return pdfResult(await pdfToText(bytes), url);
    } catch (err) {
      // no text layer (a scan): pdf.js would find none either
      if (err instanceof ToolInputError) throw err;
      log.warn("pdftotext failed, trying the built-in PDF reader", { url, error: (err as Error).message });
      const fallback = await loadPdfJs();
      if (!fallback) throw unreadable("PDF", url, err);
      return pdfJsText(fallback, bytes, url);
    }
  }
  return { text: docxToText(await download(url), url), bron: "docx" };
}
