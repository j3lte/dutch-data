/**
 * PdfText: text from a PDF's bytes, for tools that read documents' own files. The tag lives in core so `ToolServices`
 * can name it; the implementation (pdftotext as a child process, the built-in pdf.js reader) is the tk source's
 * (src/sources/tk/files.ts: makePdfTextLayer / pdfTextLayer).
 */
import { Context, type Effect } from "effect";
import { ToolInputError } from "./errors.ts";

export interface PdfResult {
  text: string;
  bron: string;
}

/**
 * No text from a PDF: no reader could run, or the PDF is a scan without a text layer. The message carries the URL
 * so the user can open the file; tk_text answers with it instead of failing.
 */
export class NoPdfTextError extends ToolInputError {
  readonly url: string;
  /** "no-text": the file itself has no text layer (stable, may be remembered); "no-reader": this install cannot read PDFs. */
  readonly reason: "no-reader" | "no-text";
  constructor(url: string, reason: "no-reader" | "no-text" = "no-reader") {
    const [message, hint] = noPdfTextMessage(url, reason);
    super({ message, hint });
    this.url = url;
    this.reason = reason;
  }
}

function noPdfTextMessage(url: string, reason: "no-reader" | "no-text"): [string, string] {
  if (reason === "no-text") return ["This PDF has no text layer (probably a scan), so there is no text to read.", `Open the PDF: ${url}`];
  return [
    "Reading PDF text failed: `pdftotext` (poppler) is not installed and the built-in PDF reader (dist/pdf.js) is missing.",
    `Reinstall dutch-data, or install poppler (macOS: brew install poppler; Debian/Ubuntu: apt install poppler-utils; Windows: scoop install poppler), or open the PDF: ${url}`,
  ];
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
