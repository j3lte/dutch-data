/** woo_document: a record's metadata with a window of its file's text, or with zoek the passages that hold the words. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { PdfText } from "../../core/pdf-text.ts";
import { textWindow } from "../../lib/output.ts";
import { findPassages, queryWords } from "../../lib/passages.ts";
import type { WooError } from "./client.ts";
import { fetchRecord, parseId, type FileInfo, type Record_ } from "./detail.ts";
import { fileText } from "./file.ts";

type Obj = Record<string, unknown>;

export interface DocumentInput {
  id: string;
  max: number;
  offset?: number | undefined;
  zoek?: string | undefined;
  bestand?: number | undefined;
}

interface Part {
  fields: Obj;
  notes: string[];
}

export const MAX_TREFFERS = 10;
/** A download route without a listed file (harvested records). */
const UNLISTED: FileInfo = { nr: 1, naam: null, type: null, bytes: null, paginas: null, url: null };

function pick(record: Record_, nr: number): FileInfo {
  const count = Math.max(record.bestanden.length, 1);
  if (nr > count) throw inputError(`bestand ${nr} does not exist: this document has ${count} file(s)`, `Use bestand 1 to ${count}.`);
  return record.bestanden[nr - 1] ?? UNLISTED;
}

/** The record's fields that are filled. */
function head(r: Record_): Obj {
  const { versie: _v, bestanden, ...rest } = r;
  const filled = Object.entries(rest).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0));
  const files = bestanden.map(({ url: _u, ...f }) => f);
  return { ...Object.fromEntries(filled), ...(files.length ? { bestanden: files } : {}) };
}

function windowPart(text: string, i: DocumentInput): Part {
  const offset = i.offset ?? 0;
  const notes = offset >= text.length ? [`offset ${offset} is past the end of the text (${text.length} characters).`] : [];
  if (i.zoek) notes.push(i.offset === undefined ? "zoek holds no letters or digits: nothing was searched." : "zoek is not used together with offset: this is the text from offset on.");
  return { fields: textWindow(text, i.max, i.offset), notes };
}

/** A window of the text, or with zoek (and no offset) the passages that hold every word. */
function textPart(text: string, i: DocumentInput): Part {
  const words = i.zoek && i.offset === undefined ? queryWords(i.zoek) : [];
  if (words.length === 0) return windowPart(text, i);
  const found = findPassages(text, words, MAX_TREFFERS);
  const notes: string[] = [];
  if (found.more) notes.push(`More than ${MAX_TREFFERS} passages match: showing the first ${MAX_TREFFERS}. Narrow zoek, or read on with offset.`);
  if (found.scattered) notes.push("All words occur, but never close together in one passage: search with fewer words.");
  if (found.passages.length === 0 && !found.scattered) notes.push("No passage contains all words; case and accents are ignored.");
  return { fields: { tekens: text.length, treffers: found.passages }, notes };
}

const contentPart = Effect.fn("woo.content")(function* (record: Record_, file: FileInfo, i: DocumentInput): Effect.fn.Return<Part, WooError, Upstream | Cache | PdfText> {
  const got = yield* fileText(record, file);
  if ("tekst" in got) return textPart(got.tekst, i);
  return { fields: {}, notes: [`No text: ${got.reden}. Open ${record.link}${record.bronUrl ? ` or ${record.bronUrl}` : ""}`] };
});

export const documentRun = Effect.fn("woo.document")(function* (i: DocumentInput): Effect.fn.Return<Obj, WooError, Upstream | Cache | PdfText> {
  const id = yield* fromPure(() => parseId(i.id));
  const record = yield* fetchRecord(id);
  const file = yield* fromPure(() => pick(record, i.bestand ?? 1));
  const part = yield* contentPart(record, file, i);
  const count = record.bestanden.length;
  const notes = count > 1 ? [`This document has ${count} files: bestand picks one.`, ...part.notes] : part.notes;
  return { ...head(record), bestand: file.nr, ...part.fields, ...(notes.length ? { notes } : {}) };
});
