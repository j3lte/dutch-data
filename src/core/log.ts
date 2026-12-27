/**
 * stderr-only Effect logger. stdout belongs to the stdio MCP transport: nothing else may write there.
 * One line per event, `key=value` fields taken from log annotations (`Effect.annotateLogs`). Values with whitespace,
 * quotes or control characters are JSON-quoted, and control characters in the message are escaped, so client-supplied
 * text (tool names, upstream errors) can't forge or split log lines.
 */
import { Layer, Logger, References } from "effect";
import type { LogLevel as EffectLogLevel } from "effect/LogLevel";

export type LogLevel = "error" | "warn" | "info" | "debug";

const EFFECT_LEVEL: Record<LogLevel, EffectLogLevel> = { error: "Error", warn: "Warn", info: "Info", debug: "Debug" };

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

export function formatLogLine(level: LogLevel, message: string, fields: Record<string, unknown>, now: Date): string {
  let line = `${now.toISOString()} ${level.toUpperCase()} ${message.replace(CONTROL, (c) => jsonText(c).slice(1, -1))}`;
  for (const k in fields) {
    const v = fields[k];
    if (v !== undefined) line += ` ${k}=${fieldValue(v)}`;
  }
  // repaired once, on the whole line: any part may hold half an emoji
  return line.toWellFormed();
}

function lineLevel(l: EffectLogLevel): LogLevel {
  switch (l) {
    case "Fatal":
    case "Error":
      return "error";
    case "Warn":
      return "warn";
    case "Info":
      return "info";
    default:
      return "debug";
  }
}

function messageText(parts: ReadonlyArray<unknown>): string {
  return parts.map((p) => (typeof p === "string" ? p : jsonText(p))).join(" ");
}

function stderrWrite(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** Replaces Effect's default logger with one writing today's line format; events below `level` are dropped. */
export function loggerLayer(level: LogLevel, write: (line: string) => void = stderrWrite): Layer.Layer<never> {
  const logger = Logger.make<unknown, void>(({ message, logLevel, date, fiber }) => {
    const parts = Array.isArray(message) ? message : [message];
    write(formatLogLine(lineLevel(logLevel), messageText(parts), fiber.getRef(References.CurrentLogAnnotations), date));
  });
  return Layer.merge(Logger.layer([logger]), Layer.succeed(References.MinimumLogLevel)(EFFECT_LEVEL[level]));
}

export function isLogLevel(s: string): s is LogLevel {
  return Object.hasOwn(EFFECT_LEVEL, s);
}
