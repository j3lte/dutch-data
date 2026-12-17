/** Shared offline helpers for the tk tests: tool calls, URL helpers, fixtures and an in-memory zip (DOCX) builder. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { source } from "../../../src/sources/tk/index.ts";
import type { ToolDef } from "../../../src/sources/types.ts";

const API = "/OData/v4/2.0/";

export function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Run a tool's handler with schema-parsed input (same path as the CLI). */
export async function call(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  const t = tool(name);
  return t.handler(t.inputSchema.parse(input));
}

/** Entity set (path after the API root) of an OData URL. */
export function entity(url: URL): string {
  return url.pathname.startsWith(API) ? url.pathname.slice(API.length) : "";
}

export function param(url: URL, name: string): string {
  return url.searchParams.get(name) ?? "";
}

export function fixture(name: string): string {
  return readFileSync(join(import.meta.dirname, "../../fixtures/tk", name), "utf8");
}

/** A zip archive built in memory (stored or deflated entries); CRCs are left 0, the reader does not check them. */
export function makeZip(files: Record<string, string>, deflate = true): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const raw = enc.encode(content);
    const data = deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, deflate ? 8 : 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, deflate ? 8 : 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);
    parts.push(local, data);
    central.push(cen);
    offset += local.length + data.length;
  }
  let cdSize = 0;
  for (const c of central) cdSize += c.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const a of all) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}

export const DOCUMENT_XML =
  '<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:p><w:r><w:t>Beslisnota</w:t></w:r></w:p>' +
  "<w:p><w:r><w:t>Bedrag:</w:t><w:tab/><w:t>&#8364; 10 &amp; meer</w:t></w:r></w:p><w:p><w:r><w:t>Regel</w:t><w:br/><w:t>twee</w:t></w:r></w:p></w:body></w:document>";
