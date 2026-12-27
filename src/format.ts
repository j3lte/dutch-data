/**
 * Result encoding for tool output. TOON (https://toonformat.dev) cuts tokens for the uniform row arrays these
 * sources return (one header line per table instead of repeated keys); JSON stays available for clients and
 * scripts that parse the text.
 */
import { encode } from "@toon-format/toon";
import { inputError } from "./core/errors.ts";
import { depthError, MAX_DEPTH } from "./lib/depth.ts";
import { setKey } from "./lib/keys.ts";

export type Format = "toon" | "json" | "pretty" | "ndjson";

/**
 * TOON and pretty JSON indent, so their text can grow far beyond the data. A layout up to `MAX_LAYOUT` characters, or
 * up to `MAX_GROWTH` times what the data holds, is allowed. The highest of 43 real results was 4.2; six-decimal GeoJSON
 * inside a search reply takes 4.9, in a GeometryCollection 5.7, and shorter numbers take more (2026-12-27).
 */
const MAX_LAYOUT = 4_000_000;
const MAX_GROWTH = 8;

/** Estimated characters, counted while the value is copied. */
interface Weight {
  /** the data itself */
  held: number;
  /** what the layout adds: an upper bound of the indentation, and the paths of long texts */
  layout: number;
}

function assertLayout(w: Weight): void {
  if (w.layout > Math.max(MAX_LAYOUT, MAX_GROWTH * w.held))
    throw inputError(
      "the result is too large to show: laid out, its nesting takes far more text than the data itself",
      "Ask for a smaller part of the data, or open the source's own URL (on the command line, --json writes it without layout).",
    );
}

/**
 * Plain JSON data model: drops undefined object keys (TOON would print them as null), applies toJSON (Date),
 * turns non-finite numbers into null. One pass, O(n) in the size of the value. Throws `depthError` past `MAX_DEPTH`.
 */
export function toPlain(value: unknown): unknown {
  return plainAt(value, 1, { held: 0, layout: 0 });
}

/** `level` is what `value` has if it is an array or object. */
function plainAt(value: unknown, level: number, w: Weight): unknown {
  if (value === null || typeof value !== "object") {
    w.held += scalarSize(value);
    return plainScalar(value);
  }
  const withJson = value as { toJSON?: () => unknown };
  // the replacement stands where the value stood: same level
  if (typeof withJson.toJSON === "function") return plainAt(withJson.toJSON(), level, w);
  if (level > MAX_DEPTH) throw depthError();
  return Array.isArray(value) ? plainArray(value, level, w) : plainObject(value, level, w);
}

/** About what a scalar takes as text; long numbers (coordinates) count in full. */
function scalarSize(value: unknown): number {
  if (typeof value === "string") return value.length + 2;
  return typeof value === "number" ? Math.max(4, String(value).length) : 4;
}

function plainScalar(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  return value;
}

/** Array slots keep their position: undefined and functions become null, as in JSON.stringify. */
function plainArray(value: readonly unknown[], level: number, w: Weight): unknown[] {
  w.held += value.length;
  // one line per entry and one to close, each indented for this level
  w.layout += 2 * level * (value.length + 1);
  const out = new Array<unknown>(value.length);
  for (let i = 0; i < value.length; i++) {
    const v = value[i];
    out[i] = plainAt(v === undefined || typeof v === "function" ? null : v, level + 1, w);
  }
  return out;
}

/** Own enumerable keys only; undefined, function and symbol values drop out, as in JSON.stringify. */
function plainObject(value: object, level: number, w: Weight): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let entries = 0;
  for (const k in value) {
    if (!Object.hasOwn(value, k)) continue;
    const v = (value as Record<string, unknown>)[k];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    entries++;
    w.held += k.length + 4;
    setKey(out, k, plainAt(v, level + 1, w));
  }
  w.layout += 2 * level * (entries + 1);
  return out;
}

/** Multi-line strings at least this long leave the TOON block (escaped \n is unreadable for long prose). */
const LONG_TEXT = 200;

interface Extracted {
  path: string;
  text: string;
}

interface Extraction {
  texts: Extracted[];
  weight: Weight;
}

/**
 * Replace long multi-line strings by a marker and collect them, and repair unpaired surrogates (half an emoji, which
 * TOON refuses) in strings and keys. In place (the value is a fresh toPlain copy), except for an object with a broken
 * key, which is rebuilt. One pass, O(n).
 */
function extractTexts(value: unknown, path: string, out: Extraction): unknown {
  if (typeof value === "string") {
    const text = value.toWellFormed();
    if (text.length >= LONG_TEXT && text.includes("\n")) {
      // the path is written twice: in the header and, escaped, in the marker
      out.weight.layout += path.length + JSON.stringify(path).length;
      assertLayout(out.weight);
      out.texts.push({ path, text });
      return `<text below: ${path}>`;
    }
    return text;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = extractTexts(value[i], `${path}[${i}]`, out);
    return value;
  }
  const obj = wellFormedKeys(value as Record<string, unknown>);
  for (const k in obj) obj[k] = extractTexts(obj[k], path ? `${path}.${k}` : k, out);
  return obj;
}

/**
 * The same object when all its keys are well-formed, else a copy with repaired keys in the same order. A repaired key
 * that is taken gets a number, from ` (2)` up, so no value is lost. Numbers count per object, not per name.
 */
function wellFormedKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(obj);
  if (keys.every((k) => k.isWellFormed())) return obj;
  const out: Record<string, unknown> = {};
  // one counter for the whole object: it only goes up, so many clashing keys stay linear
  let n = 1;
  for (const k of keys) {
    let name = k.toWellFormed();
    if (name !== k) {
      const base = name;
      // obj holds the well-formed keys still to come, out the ones already placed
      while (Object.hasOwn(obj, name) || Object.hasOwn(out, name)) name = `${base} (${++n})`;
    }
    setKey(out, name, obj[k]);
  }
  return out;
}

/** TOON for the structure, then each long text verbatim under a `--- path ---` header. */
function encodeToon(plain: unknown, weight: Weight): string {
  assertLayout(weight);
  const texts: Extracted[] = [];
  const head = encode(extractTexts(plain, "", { texts, weight }));
  if (texts.length === 0) return head;
  const parts = [head];
  for (const t of texts) parts.push(`\n--- ${t.path || "text"} ---\n${t.text}`);
  return parts.join("\n");
}

/** Encode a tool result. `ndjson` writes one line per array element (or one line for a non-array). */
export function formatResult(data: unknown, format: Format): string {
  const weight = { held: 0, layout: 0 };
  const plain = plainAt(data, 1, weight);
  switch (format) {
    case "toon":
      return encodeToon(plain, weight);
    case "json":
      return JSON.stringify(plain);
    case "pretty":
      assertLayout(weight);
      return JSON.stringify(plain, null, 2);
    case "ndjson": {
      if (!Array.isArray(plain)) return JSON.stringify(plain);
      const lines = new Array<string>(plain.length);
      for (let i = 0; i < plain.length; i++) lines[i] = JSON.stringify(plain[i]);
      return lines.join("\n");
    }
  }
}
