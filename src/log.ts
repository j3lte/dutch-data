/**
 * stderr-only logger. stdout belongs to the stdio MCP transport: nothing else may write there.
 * The level is set once from config (setLogLevel); default `info`.
 * One line per event, `key=value` fields. Values with whitespace, quotes or control characters are JSON-quoted, and
 * control characters in the message are escaped, so client-supplied text (tool names, upstream errors) can't forge
 * or split log lines.
 */

export type LogLevel = "error" | "warn" | "info" | "debug";

const RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
let threshold = RANK.info;

export function isLogLevel(s: string): s is LogLevel {
  return Object.hasOwn(RANK, s);
}

export function setLogLevel(level: LogLevel): void {
  threshold = RANK[level];
}

export function logEnabled(level: LogLevel): boolean {
  return RANK[level] <= threshold;
}

// JSON.stringify escapes C0 controls, quotes and backslashes but not DEL, NEL or the Unicode line separators
const NEEDS_QUOTES = /[\s"'\\\x00-\x1f\x7f\u0085\u2028\u2029]/;
const CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/g;
const NOT_JSON_ESCAPED = /[\x7f\u0085\u2028\u2029]/g;

function unicodeEscape(c: string): string {
  return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function jsonText(v: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(v);
  } catch {
    // BigInt, cycles: quoted String(v) below
  }
  return (text ?? JSON.stringify(String(v))).replace(NOT_JSON_ESCAPED, unicodeEscape);
}

function fieldValue(v: unknown): string {
  if (typeof v !== "string") return jsonText(v);
  return v === "" || NEEDS_QUOTES.test(v) ? jsonText(v) : v;
}

function write(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  if (RANK[level] > threshold) return;
  let line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg.replace(CONTROL, (c) => jsonText(c).slice(1, -1))}`;
  if (fields) {
    for (const k in fields) {
      const v = fields[k];
      if (v !== undefined) line += ` ${k}=${fieldValue(v)}`;
    }
  }
  process.stderr.write(`${line}\n`);
}

export const log = {
  error(msg: string, fields?: Record<string, unknown>): void {
    write("error", msg, fields);
  },
  warn(msg: string, fields?: Record<string, unknown>): void {
    write("warn", msg, fields);
  },
  info(msg: string, fields?: Record<string, unknown>): void {
    write("info", msg, fields);
  },
  debug(msg: string, fields?: Record<string, unknown>): void {
    write("debug", msg, fields);
  },
};
