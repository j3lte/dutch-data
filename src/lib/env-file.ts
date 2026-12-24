/**
 * The `--env-file` format: `NAME=value` lines, as a shell or Docker reads them, without escapes or expansion. A parse
 * failure carries the line number only: the line itself may be a key.
 */
export type EnvFile = { values: Record<string, string> } | { line: number };

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
/** A quoted value, then nothing or a comment. */
const QUOTED = /^(?:"([^"]*)"|'([^']*)')(?:\s+#.*)?$/;

/** The value part of an assignment; undefined when its quotes do not match. */
function valueOf(raw: string): string | undefined {
  const text = raw.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = QUOTED.exec(text);
    return quoted ? (quoted[1] ?? quoted[2]) : undefined;
  }
  // on `raw`, so that `A= # text` is an empty value while `A=#x` keeps its `#`
  return (raw.split(/\s#/, 1)[0] as string).trim();
}

export function parseEnvFile(text: string): EnvFile {
  const values = new Map<string, string>();
  // trim() also takes a BOM and the CR of a CRLF
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = ASSIGNMENT.exec(line);
    const value = match ? valueOf(match[2] as string) : undefined;
    // no process can be started with a NUL in its environment, and Node's error for that quotes the value
    if (value === undefined || value.includes("\0")) return { line: i + 1 };
    values.set((match as RegExpExecArray)[1] as string, value);
  }
  return { values: Object.fromEntries(values) };
}
