/**
 * Levels of arrays and objects a result may have (the outer one is 1). Real results stay far below this limit: at most
 * 8 levels in the tools' own results, 17 in an OpenAPI document (2026-12-27). One nested deeper cannot be shown readably.
 */
import { inputError, type ToolInputError } from "../core/errors.ts";

export const MAX_DEPTH = 64;

export function depthError(): ToolInputError {
  return inputError(
    `the result is very deeply nested (over ${MAX_DEPTH} levels) and cannot be shown`,
    "Ask for a smaller part of the data, or open the source's own URL.",
  );
}

/** Whether `value` is nested more than `MAX_DEPTH` levels. Stops at the limit. */
export function tooDeep(value: unknown, level = 1): boolean {
  if (value === null || typeof value !== "object") return false;
  if (level > MAX_DEPTH) return true;
  for (const child of Object.values(value)) if (tooDeep(child, level + 1)) return true;
  return false;
}
