/** `--name value` flags for the ndw CLI commands (Source.commands get raw arguments). */
import { inputError, type ToolInputError } from "../../core/errors.ts";

export type FlagKind = "string" | "number";

type Flags = Record<string, string | number | true>;

/** `--limit`, 1 to 10 000 (default 100). */
export function limitFlag(f: Flags, usage: string): number | ToolInputError {
  const limit = Number(f.limit ?? 100);
  return Number.isInteger(limit) && limit >= 1 && limit <= 10_000 ? limit : inputError(`--limit is 1 to 10 000\n\n${usage}`);
}

/** `--km`, the radius for `--bij` (default 10); without `--bij` it would silently do nothing. */
export function kmFlag(f: Flags, usage: string): number | ToolInputError {
  if (f.km === undefined) return 10;
  if (f.bij === undefined) return inputError(`--km only works with --bij\n\n${usage}`);
  return Number(f.km) > 0 ? Number(f.km) : inputError(`--km is more than 0\n\n${usage}`);
}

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
    // `--zoek --limit 5`: the next flag is not the value (a negative number is, for a number flag)
    if (value === undefined || (kind === "string" && value.startsWith("--"))) return inputError(`${a} needs a value\n\n${usage}`);
    if (kind === "number" && !Number.isFinite(Number(value))) return inputError(`${a} must be a number, not '${value}'\n\n${usage}`);
    out[name] = kind === "number" ? Number(value) : value;
  }
  return out;
}
