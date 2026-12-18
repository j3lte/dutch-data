/** `--name value` flags for the ndw CLI commands (Source.commands get raw arguments). */
import { inputError, type ToolInputError } from "../../core/errors.ts";

export type FlagKind = "string" | "number";

/** Flags by name (without --); `--help`/`-h` set `help`. A missing value, a bad number or an unknown flag is an error. */
export function parseFlags(args: readonly string[], spec: Record<string, FlagKind>, usage: string): Record<string, string | number | true> | ToolInputError {
  const out: Record<string, string | number | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--help" || a === "-h") {
      out.help = true;
      continue;
    }
    const name = a.startsWith("--") ? a.slice(2) : "";
    const kind = spec[name];
    if (!kind) return inputError(`unknown option ${a}\n\n${usage}`);
    const value = args[++i];
    if (value === undefined) return inputError(`${a} needs a value\n\n${usage}`);
    if (kind === "number" && !Number.isFinite(Number(value))) return inputError(`${a} must be a number, not '${value}'\n\n${usage}`);
    out[name] = kind === "number" ? Number(value) : value;
  }
  return out;
}
