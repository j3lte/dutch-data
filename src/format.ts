/**
 * Result encoding for tool output. TOON (https://toonformat.dev) cuts tokens for the uniform row arrays these
 * sources return (one header line per table instead of repeated keys); JSON stays available for clients and
 * scripts that parse the text.
 */
import { encode } from "@toon-format/toon";
import { setKey } from "./lib/keys.ts";

export type Format = "toon" | "json" | "pretty" | "ndjson";

/**
 * Plain JSON data model: drops undefined object keys (TOON would print them as null), applies toJSON (Date),
 * turns non-finite numbers into null. One pass, O(n) in the size of the value.
 */
export function toPlain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return plainScalar(value);
  const withJson = value as { toJSON?: () => unknown };
  if (typeof withJson.toJSON === "function") return toPlain(withJson.toJSON());
  return Array.isArray(value) ? plainArray(value) : plainObject(value);
}

function plainScalar(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  return value;
}

/** Array slots keep their position: undefined and functions become null, as in JSON.stringify. */
function plainArray(value: readonly unknown[]): unknown[] {
  const out = new Array<unknown>(value.length);
  for (let i = 0; i < value.length; i++) {
    const v = value[i];
    out[i] = v === undefined || typeof v === "function" ? null : toPlain(v);
  }
  return out;
}

/** Own enumerable keys only; undefined, function and symbol values drop out, as in JSON.stringify. */
function plainObject(value: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in value) {
    if (!Object.hasOwn(value, k)) continue;
    const v = (value as Record<string, unknown>)[k];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    setKey(out, k, toPlain(v));
  }
  return out;
}

/** Multi-line strings at least this long leave the TOON block (escaped \n is unreadable for long prose). */
const LONG_TEXT = 200;

interface Extracted {
  path: string;
  text: string;
}

/**
 * Replace long multi-line strings by a marker and collect them, and repair unpaired surrogates (half an emoji, which
 * TOON refuses) in strings and keys. In place (the value is a fresh toPlain copy), except for an object with a broken
 * key, which is rebuilt. One pass, O(n).
 */
function extractTexts(value: unknown, path: string, out: Extracted[]): unknown {
  if (typeof value === "string") {
    const text = value.toWellFormed();
    if (text.length >= LONG_TEXT && text.includes("\n")) {
      out.push({ path, text });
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
function encodeToon(plain: unknown): string {
  const texts: Extracted[] = [];
  const head = encode(extractTexts(plain, "", texts));
  if (texts.length === 0) return head;
  const parts = [head];
  for (const t of texts) parts.push(`\n--- ${t.path || "text"} ---\n${t.text}`);
  return parts.join("\n");
}

/** Encode a tool result. `ndjson` writes one line per array element (or one line for a non-array). */
export function formatResult(data: unknown, format: Format): string {
  const plain = toPlain(data);
  switch (format) {
    case "toon":
      return encodeToon(plain);
    case "json":
      return JSON.stringify(plain);
    case "pretty":
      return JSON.stringify(plain, null, 2);
    case "ndjson": {
      if (!Array.isArray(plain)) return JSON.stringify(plain);
      const lines = new Array<string>(plain.length);
      for (let i = 0; i < plain.length; i++) lines[i] = JSON.stringify(plain[i]);
      return lines.join("\n");
    }
  }
}
