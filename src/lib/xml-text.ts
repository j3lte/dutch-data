/**
 * Generic XML → readable text, without an XML parser (regex passes, each O(n)): block elements (official-publication
 * schema, WordprocessingML paragraphs) become lines, table cells " | ".
 */
import { decode, replaceClosed } from "./xml.ts";

const METADATA = /<metadata>[\s\S]*?<\/metadata>/g;
const XML_DECL = /<\?xml[^>]*>/g;
const WS = /\s+/g;
const BLOCK =
  /<\/(al|titel|kop|tussenkop|li|tekstregel|alinea|alineaitem|regel|row|p|h\d|stuknr|datumtekst|dossiernummer|ondertekening|naam|functie|w:p)>/g;
const BR = /<(br|w:br)\s*\/?>/g;
const TAB = /<w:tab\/>/g;
const CELL = /<\/entry>/g;
const HSPACE = /[ \t\u00a0]+/g;
const LINE_EDGES = / *\n */g;
const BLANK_LINES = /\n{3,}/g;
const TAG = /<[^>]+>/g;

/** Generic XML → readable text: block elements become lines, table cells " | ". */
export function xmlToText(xml: string): string {
  const body = replaceClosed(replaceClosed(xml, "</metadata>", METADATA, ""), ">", XML_DECL, "");
  const lines = body
    .replace(WS, " ") // layout whitespace in XML is insignificant
    .replace(BLOCK, "\n")
    .replace(BR, "\n")
    .replace(TAB, "\t")
    .replace(CELL, " | ");
  return decode(replaceClosed(lines, ">", TAG, ""))
    .replace(HSPACE, " ")
    .replace(LINE_EDGES, "\n")
    .replace(BLANK_LINES, "\n\n")
    .trim();
}
