/**
 * Built-in PDF text extraction (unpdf: the serverless build of Mozilla pdf.js), used when `pdftotext` is not
 * installed. Bundled separately as dist/pdf.js (~1.4 MB) and imported only when a PDF is read, so the main bundle
 * and server start-up stay small. Runs in-process: ~1 s for a 500-page document.
 */
import { extractText, getResolvedPDFJS, type getDocumentProxy } from "unpdf";

const TRAILING_SPACE = /[ \t]+\n/g;
const BLANK_LINES = /\n{3,}/g;

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

/** The part of pdf.js' loading task used here: the document once parsed, and destroy() to stop parsing. */
export interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}

/** pdf.js' getDocument, narrowed to the parameters used here (a seam for tests). */
export type OpenPdf = (params: { data: Uint8Array; verbosity: number; useSystemFonts: boolean }) => PdfLoadingTask;

function abortError(): Error {
  return new Error("PDF reading aborted (time limit)");
}

/**
 * Text of all pages through `open` (pdf.js' getDocument). `signal` covers parsing as well as text extraction: on
 * abort the loading task is destroyed at once, so pdf.js stops instead of parsing on in the background, and this
 * call rejects. unpdf's getDocumentProxy hides the loading task until parsing is done, hence getDocument directly.
 */
export async function readPdf(open: OpenPdf, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw abortError();
  // a view, not a copy: pdf.js refuses a Buffer (Node's readFileSync and friends) but takes a plain Uint8Array.
  // verbosity 0 = errors only: pdf.js otherwise warns about font quirks on stderr for many Kamer PDFs
  const task = open({ data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), verbosity: 0, useSystemFonts: true });
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      void task.destroy().catch(() => undefined);
      reject(abortError());
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => undefined); // settled only by an abort, and then also raced below
  try {
    const pdf = await Promise.race([task.promise, aborted]);
    const { text } = await Promise.race([extractText(pdf, { mergePages: true }), aborted]);
    return text.replace(TRAILING_SPACE, "\n").replace(BLANK_LINES, "\n\n").trim();
  } finally {
    if (stop) signal?.removeEventListener("abort", stop);
    // after an abort stop() has destroyed the task already: don't wait on a teardown the time limit is meant to cut
    if (!signal?.aborted) await task.destroy().catch(() => undefined);
  }
}

/**
 * Text of all pages, normalised like the pdftotext path (no trailing spaces, at most one blank line). `signal` is the
 * caller's time limit (files.ts races this call against it). Errors stay plain Errors: this module is bundled
 * separately (dist/pdf.js), so error classes from src/core/errors.ts would not be the caller's classes.
 */
export async function pdfTextJs(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const { getDocument } = await getResolvedPDFJS();
  return readPdf(getDocument as OpenPdf, bytes, signal);
}
