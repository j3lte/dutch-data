/**
 * PdfText: text from a PDF's bytes, for tools that read documents' own files. The tag lives in core so `ToolServices`
 * can name it; the implementation (pdftotext as a child process, the built-in pdf.js reader) is the tk source's
 * (src/sources/tk/files.ts: makePdfTextLayer / pdfTextLayer).
 */
import { Context, type Effect } from "effect";
import type { ToolInputError } from "./errors.ts";

export interface PdfResult {
  text: string;
  bron: string;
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
